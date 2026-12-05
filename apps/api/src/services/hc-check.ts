/**
 * GitHub Checks API integration for Human Coverage.
 *
 * Creates a "Grassion Human Coverage" check run on every PR open/synchronize
 * for Pro teams that have hcCheckRunEnabled=true.
 *
 * Privacy rule: only filename is read from PR files — patch is never accessed.
 */

import { eq, and, inArray, sql, desc } from 'drizzle-orm'
import {
  teams,
  repos,
  hcPeople,
  hcCodeAreas,
  hcEvidenceEvents,
  hcFailures,
  hcCheckRuns,
  pullRequests,
} from '@grassion/db'
import { db } from '../db.js'
import { getInstallationOctokit } from '../github.js'
import { extractAreaPath } from '../jobs/backfillCoverage.js'
import { logger } from '../logger.js'
import { isProOrAbove } from '../auth.js'
import { appendAttestation } from './attestation.js'

// Re-export for webhook handler which imported it from here.
export { isProOrAbove as isProPlan }

export const CHECK_NAME = 'Grassion Merge Receipt'

// GitHub hard limits: label ≤20 chars, description ≤40 chars, identifier ≤20 chars.
const ATTEST_ACTIONS = [
  { label: 'Reviewed fully', identifier: 'understand', description: 'I fully reviewed all changes' },
  { label: 'Reviewed partly', identifier: 'partly', description: 'Reviewed most; some gaps remain' },
  { label: 'Relying on tests', identifier: 'ai_wrote_it', description: 'Relying on tests, not review' },
]

type OctokitInstance = Awaited<ReturnType<typeof getInstallationOctokit>>

// ── Coverage lookup ────────────────────────────────────────────────────────────

interface AreaInfo {
  activePeople: Array<{ login: string; weight: number }>
  isCritical: boolean
  hasPastFailure: boolean
  failurePrLinks: Array<{ prNumber: number; testNames: string[] }>
}

async function getAreaInfoForPaths(
  orgId: string,
  repoId: string,
  areaPaths: string[],
): Promise<Map<string, AreaInfo>> {
  const result = new Map<string, AreaInfo>()
  if (areaPaths.length === 0) return result

  const areas = await db
    .select()
    .from(hcCodeAreas)
    .where(and(eq(hcCodeAreas.orgId, orgId), eq(hcCodeAreas.repoId, repoId), inArray(hcCodeAreas.path, areaPaths)))

  const areaIds = areas.map((a) => a.id)
  const areaByPath = new Map(areas.map((a) => [a.path, a]))

  const [events, people, failures] = await Promise.all([
    areaIds.length > 0
      ? db.select().from(hcEvidenceEvents).where(and(eq(hcEvidenceEvents.orgId, orgId), inArray(hcEvidenceEvents.areaId, areaIds)))
      : Promise.resolve([]),
    db.select().from(hcPeople).where(and(eq(hcPeople.orgId, orgId), eq(hcPeople.isActive, true))),
    db.select().from(hcFailures).where(and(eq(hcFailures.orgId, orgId), eq(hcFailures.repoId, repoId))),
  ])

  const peopleMap = new Map(people.map((p) => [p.id, p]))

  // Net weight per area per person
  const netWeights = new Map<string, Map<string, number>>()
  for (const ev of events) {
    let areaMap = netWeights.get(ev.areaId)
    if (!areaMap) { areaMap = new Map(); netWeights.set(ev.areaId, areaMap) }
    areaMap.set(ev.personId, (areaMap.get(ev.personId) ?? 0) + ev.weight)
  }

  for (const path of areaPaths) {
    const area = areaByPath.get(path)
    const activePeople: Array<{ login: string; weight: number }> = []

    if (area) {
      const weights = netWeights.get(area.id)
      if (weights) {
        for (const [personId, weight] of weights) {
          if (weight <= 0) continue
          const person = peopleMap.get(personId)
          if (person) activePeople.push({ login: person.githubLogin, weight })
        }
        activePeople.sort((a, b) => b.weight - a.weight)
      }
    }

    const failurePrLinks: Array<{ prNumber: number; testNames: string[] }> = []
    if (area) {
      for (const f of failures) {
        if (f.state === 'obsolete') continue
        const fAreas = f.areaIds as string[]
        if (fAreas.includes(area.id) && f.originalPr) {
          failurePrLinks.push({ prNumber: f.originalPr, testNames: f.testNames as string[] })
        }
      }
    }

    result.set(path, {
      activePeople,
      isCritical: area?.isCritical ?? false,
      hasPastFailure: failurePrLinks.length > 0,
      failurePrLinks,
    })
  }

  return result
}

// ── Main check run flow ────────────────────────────────────────────────────────

export interface HcCheckInput {
  octokit: OctokitInstance
  owner: string
  repoName: string
  headSha: string
  prNumber: number
  authorLogin: string
  orgId: string
  repoId: string
  maxReviewRequests: number
  blockOnCritical: boolean
  repoUrl: string
}

export async function runHcCheckForPr(input: HcCheckInput): Promise<void> {
  const { octokit, owner, repoName, headSha, prNumber, authorLogin, orgId, repoId, maxReviewRequests, blockOnCritical, repoUrl } = input

  let checkRunId: number
  try {
    const { data } = await octokit.checks.create({
      owner,
      repo: repoName,
      name: 'Grassion Merge Receipt',
      head_sha: headSha,
      status: 'in_progress' as const,
      started_at: new Date().toISOString(),
    })
    checkRunId = data.id
  } catch (err) {
    logger.error({ err, prNumber }, 'hc-check: failed to create check run')
    return
  }

  // Upsert (synchronize may replace an earlier check run for the same PR)
  await db
    .insert(hcCheckRuns)
    .values({ orgId, repoId, prNumber, headSha, checkRunId: String(checkRunId) })
    .onConflictDoUpdate({
      target: [hcCheckRuns.orgId, hcCheckRuns.repoId, hcCheckRuns.prNumber],
      set: { checkRunId: String(checkRunId), headSha, conclusion: null },
    })

  // Safety net: always complete the check even if the detail work fails.
  try {
    // Get PR files — PRIVACY: filename only, patch never accessed. Paginate up to 300 files.
    let filenames: string[]
    try {
      const collected: string[] = []
      for (let filePage = 1; filePage <= 3; filePage++) {
        const { data: files } = await octokit.pulls.listFiles({
          owner,
          repo: repoName,
          pull_number: prNumber,
          per_page: 100,
          page: filePage,
        })
        for (const f of files) collected.push(f.filename) // filename only — patch field intentionally ignored
        if (files.length < 100) break
      }
      filenames = collected
    } catch (err) {
      logger.error({ err, prNumber }, 'hc-check: failed to list PR files')
      await finishCheckRun(octokit, owner, repoName, checkRunId, 'action_required', 'Grassion Merge Receipt', '⚠️ Could not fetch PR files. Please attest manually.', ATTEST_ACTIONS)
      return
    }

    const areaPaths = [...new Set(filenames.map((f) => extractAreaPath(f)))]
    const coverage = await getAreaInfoForPaths(orgId, repoId, areaPaths)

    // ── Build summary ───────────────────────────────────────────────────────

    let darkCount = 0
    let criticalDarkCount = 0
    const tableRows: string[] = []
    const reviewerCandidates = new Map<string, number>()

    tableRows.push('| Area | Covered by | Status |')
    tableRows.push('|---|---|---|')

    for (const [path, info] of coverage) {
      const isDark = info.activePeople.length === 0
      if (isDark) { darkCount++; if (info.isCritical) criticalDarkCount++ }

      let badge: string
      if (isDark) badge = info.isCritical ? '🔴 Dark · critical' : '⚫ Dark'
      else if (info.hasPastFailure) badge = '⚠️ Covered · fragile'
      else badge = '✅ Covered'

      const peopleStr = info.activePeople.length > 0
        ? info.activePeople.map((p) => `@${p.login}`).join(', ')
        : '_none_'

      let failureNote = ''
      if (info.failurePrLinks.length > 0) {
        const links = info.failurePrLinks.slice(0, 2).map(
          (f) => `[#${f.prNumber}](${repoUrl}/pull/${f.prNumber})`,
        )
        failureNote = ` · past failures: ${links.join(', ')}`
      }

      tableRows.push(`| \`${path}\` | ${peopleStr} | ${badge}${failureNote} |`)

      for (const p of info.activePeople) {
        if (p.login.toLowerCase() !== authorLogin.toLowerCase()) {
          reviewerCandidates.set(p.login, (reviewerCandidates.get(p.login) ?? 0) + p.weight)
        }
      }
    }

    const headline =
      darkCount === 0
        ? `✅ All ${areaPaths.length} touched areas have human coverage`
        : `⚠️ ${darkCount}/${areaPaths.length} areas lack human coverage${criticalDarkCount > 0 ? ` (${criticalDarkCount} critical)` : ''}`

    const body = [
      headline,
      '',
      '### Coverage breakdown',
      ...tableRows,
      '',
      darkCount > 0
        ? '_These areas have no active human coverage. Consider pairing or reviewing before merging._'
        : '_All touched areas are covered. Attest below to record your review._',
      '',
      '_Click an attestation button below to confirm your review._',
    ].join('\n')

    // ── Request reviewers ───────────────────────────────────────────────────

    const reviewers = [...reviewerCandidates.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, maxReviewRequests)
      .map(([login]) => login)

    if (reviewers.length > 0) {
      await octokit.pulls.requestReviewers({ owner, repo: repoName, pull_number: prNumber, reviewers })
        .catch((err) => logger.warn({ err, prNumber, reviewers }, 'hc-check: requestReviewers failed (non-fatal)'))
    }

    // ── Finish check run ────────────────────────────────────────────────────
    // Look up AI detection: action_required (with attestation buttons) for AI PRs,
    // neutral (informational only, no blocking) for definitively human PRs.
    const [prDetection] = await db
      .select({ aiSource: pullRequests.aiSource })
      .from(pullRequests)
      .where(and(eq(pullRequests.repoId, repoId), eq(pullRequests.githubPrNumber, prNumber)))
      .limit(1)
    const isAiPr = prDetection ? !!prDetection.aiSource : true // default to action_required when unknown
    const conclusion = isAiPr
      ? 'action_required'
      : (blockOnCritical && criticalDarkCount > 0 ? 'action_required' : 'neutral')
    const actions = isAiPr ? ATTEST_ACTIONS : []

    await finishCheckRun(octokit, owner, repoName, checkRunId, conclusion, headline, body, actions)

    await db
      .update(hcCheckRuns)
      .set({ conclusion })
      .where(and(eq(hcCheckRuns.orgId, orgId), eq(hcCheckRuns.repoId, repoId), eq(hcCheckRuns.prNumber, prNumber)))
  } catch (err) {
    logger.error({ err, prNumber }, 'hc-check: unexpected error building check; completing with fallback')
    await finishCheckRun(octokit, owner, repoName, checkRunId, 'action_required', 'Grassion Merge Receipt', '⚠️ Could not compute coverage. Please attest manually.', ATTEST_ACTIONS)
      .catch((e) => logger.error({ e, checkRunId }, 'hc-check: fallback finishCheckRun also failed'))
  }
}

async function finishCheckRun(
  octokit: OctokitInstance,
  owner: string,
  repoName: string,
  checkRunId: number,
  conclusion: string,
  title: string,
  summary: string,
  actions: Array<{ label: string; identifier: string; description: string }>,
): Promise<void> {
  await octokit.checks.update({
    owner,
    repo: repoName,
    check_run_id: checkRunId,
    status: 'completed' as const,
    conclusion: conclusion as 'success' | 'neutral' | 'action_required',
    completed_at: new Date().toISOString(),
    output: { title: title.slice(0, 255), summary },
    ...(actions.length > 0 ? { actions } : {}),
  }).catch((err) => logger.error({ err, checkRunId }, 'hc-check: finishCheckRun failed'))
}

// ── Understanding answer handler ──────────────────────────────────────────────

export async function handleUnderstandingAction(params: {
  orgId: string
  repoId: string
  installationId: number
  prNumber: number
  senderLogin: string
  actionIdentifier: string
}): Promise<void> {
  const { orgId, repoId, installationId, prNumber, senderLogin, actionIdentifier } = params

  // Authors may not attest their own PR — it defeats the review signal.
  const prAuthorRow = await db
    .select({ authorLogin: pullRequests.authorLogin, repoOwner: repos.owner, repoName: repos.name })
    .from(pullRequests)
    .innerJoin(repos, eq(repos.id, pullRequests.repoId))
    .where(and(eq(pullRequests.repoId, repoId), eq(pullRequests.teamId, orgId), eq(pullRequests.githubPrNumber, prNumber)))
    .limit(1)

  if (prAuthorRow[0]?.authorLogin?.toLowerCase() === senderLogin.toLowerCase()) {
    logger.info({ prNumber, senderLogin }, 'hc-check: author tried to attest own PR; blocked')
    // Update check to inform author they cannot self-attest
    const checkRow = await db.select().from(hcCheckRuns)
      .where(and(eq(hcCheckRuns.orgId, orgId), eq(hcCheckRuns.repoId, repoId), eq(hcCheckRuns.prNumber, prNumber)))
      .limit(1)
    if (checkRow[0]) {
      const octokit = await getInstallationOctokit(installationId)
      const owner = prAuthorRow[0].repoOwner
      const repoName = prAuthorRow[0].repoName
      await finishCheckRun(octokit, owner, repoName, Number(checkRow[0].checkRunId), 'action_required',
        'Grassion Merge Receipt', '⚠️ Authors cannot attest their own PR. A reviewer must click one of the buttons below.',
        ATTEST_ACTIONS)
        .catch((err) => logger.warn({ err }, 'hc-check: self-attest refusal update failed'))
    }
    return
  }

  const answer = actionIdentifier === 'understand' ? 'understand'
    : actionIdentifier === 'partly' ? 'partly'
    : 'ai_wrote_it'

  const personRows = await db
    .select({ id: hcPeople.id })
    .from(hcPeople)
    .where(and(eq(hcPeople.orgId, orgId), eq(hcPeople.githubLogin, senderLogin)))
    .limit(1)

  if (!personRows[0]) return // person not in HC data

  const personId = personRows[0].id

  // Every click appends a new row to the hash-chained attestation log.
  // Multiple clicks from the same person are allowed and all stored (full history).
  await appendAttestation({ orgId, repoId, prNumber, personId, answer })
    .catch((err) => logger.error({ err, prNumber, senderLogin }, 'appendAttestation failed'))

  // Update check run to success now that someone has attested.
  const checkRow = await db.select().from(hcCheckRuns)
    .where(and(eq(hcCheckRuns.orgId, orgId), eq(hcCheckRuns.repoId, repoId), eq(hcCheckRuns.prNumber, prNumber)))
    .limit(1)
  if (checkRow[0] && prAuthorRow[0]) {
    try {
      const octokit = await getInstallationOctokit(installationId)
      const attestLabel = answer === 'understand' ? 'Reviewed fully'
        : answer === 'partly' ? 'Reviewed partly'
        : 'Relying on tests'
      await finishCheckRun(
        octokit,
        prAuthorRow[0].repoOwner,
        prAuthorRow[0].repoName,
        Number(checkRow[0].checkRunId),
        'success',
        `Grassion Merge Receipt — attested by @${senderLogin}`,
        `✅ **@${senderLogin}** attested: **${attestLabel}**\n\nThis PR has been reviewed and recorded in the merge receipt chain.`,
        [],
      )
      await db.update(hcCheckRuns).set({ conclusion: 'success' })
        .where(and(eq(hcCheckRuns.orgId, orgId), eq(hcCheckRuns.repoId, repoId), eq(hcCheckRuns.prNumber, prNumber)))
    } catch (err) {
      logger.warn({ err, prNumber }, 'hc-check: attestation check update failed (non-fatal)')
    }
  }

  if (answer !== 'ai_wrote_it') return

  // Request the highest-coverage active person who isn't the author.
  const repoRow = await db.select().from(repos).where(eq(repos.id, repoId)).limit(1)
  const repo = repoRow[0]
  if (!repo) return

  // Rank by total coverage weight in this org so we pick someone who actually knows the codebase.
  const candidates = await db
    .select({
      githubLogin: hcPeople.githubLogin,
      totalWeight: sql<number>`sum(${hcEvidenceEvents.weight})`,
    })
    .from(hcPeople)
    .innerJoin(hcEvidenceEvents, eq(hcEvidenceEvents.personId, hcPeople.id))
    .where(and(eq(hcPeople.orgId, orgId), eq(hcPeople.isActive, true)))
    .groupBy(hcPeople.id, hcPeople.githubLogin)
    .orderBy(desc(sql<number>`sum(${hcEvidenceEvents.weight})`))
    .limit(20)

  const extra = candidates
    .map((p) => p.githubLogin)
    .filter((l) => l.toLowerCase() !== senderLogin.toLowerCase())
    .slice(0, 1)

  if (extra.length === 0) return

  try {
    const octokit = await getInstallationOctokit(installationId)
    await octokit.pulls.requestReviewers({
      owner: repo.owner,
      repo: repo.name,
      pull_number: prNumber,
      reviewers: extra,
    })
  } catch (err) {
    logger.warn({ err, prNumber }, 'hc-check: extra reviewer for ai_wrote_it failed (non-fatal)')
  }
}
