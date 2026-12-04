import { Router, type Request, type Response } from 'express'
import { z } from 'zod'
import { eq, and, sql } from 'drizzle-orm'
import { repos, pullRequests, teams, hcBackfillRuns } from '@grassion/db'
import { db } from '../db.js'
import { requireAuth, requireRole } from '../auth.js'
import { repoToggleSchema } from '@grassion/shared'
import { logger } from '../logger.js'
import { getInstallationOctokit } from '../github.js'
import { validateBody } from '../middleware/validate.js'
import { logAuditEvent, getIp } from '../services/audit.js'
import { decryptToken } from '../lib/crypto.js'
import { env } from '../env.js'
import { createTeamFromInstallation } from '../services/teams.js'
import { connectRepo } from '../services/repos.js'
import { backfillTeamRepos } from '../services/backfill.js'
import { backfillCoverageForRepo } from '../jobs/backfillCoverage.js'
import { recomputeAIForPR } from '../services/prs.js'

const connectRepoSchema = z.object({
  repoUrl: z.string().min(1),
})

export const reposRouter = Router()

type AvailableGhRepo = {
  full_name: string
  name: string
  owner: { login: string } | null
  private: boolean
  description?: string | null
}

/**
 * List GitHub repos for the picker UI. Prefers the team's App installation;
 * falls back to the owner's OAuth token when the installation webhook hasn't
 * arrived yet (or the App isn't installed), so the picker is never empty for
 * a freshly signed-in user.
 */
reposRouter.get('/api/repos/available', requireAuth, async (req: Request, res: Response) => {
  const sess = req.session!
  try {
    const [teamRow] = await db
      .select({
        githubInstallationId: teams.githubInstallationId,
        githubOauthToken: teams.githubOauthToken,
      })
      .from(teams)
      .where(eq(teams.id, sess.teamId))
      .limit(1)

    let repositories: AvailableGhRepo[] = []

    const installationId = teamRow?.githubInstallationId ?? null
    if (installationId) {
      try {
        const octokit = await getInstallationOctokit(installationId)
        const { data } = await (octokit as unknown as {
          request: (path: string, opts: { per_page: number }) => Promise<{ data: { repositories: AvailableGhRepo[] } }>
        }).request('GET /installation/repositories', { per_page: 100 })
        repositories = data.repositories
      } catch (err) {
        logger.error({ err, installationId }, 'repos/available installation API failed, trying OAuth fallback')
      }
    }

    if (repositories.length === 0 && teamRow?.githubOauthToken) {
      try {
        const ghRes = await fetch(
          'https://api.github.com/user/repos?type=all&per_page=100&sort=updated',
          {
            headers: {
              Authorization: `Bearer ${decryptToken(teamRow.githubOauthToken)}`,
              Accept: 'application/vnd.github+json',
              'User-Agent': 'grassion-app',
              'X-GitHub-Api-Version': '2022-11-28',
            },
          },
        )
        if (ghRes.ok) {
          repositories = (await ghRes.json()) as AvailableGhRepo[]
        } else {
          logger.warn({ status: ghRes.status }, 'repos/available oauth-token repo listing failed')
        }
      } catch (err) {
        logger.error({ err }, 'repos/available oauth-token repo listing threw')
      }
    }

    const connected = await db
      .select({ owner: repos.owner, name: repos.name })
      .from(repos)
      .where(eq(repos.teamId, sess.teamId))
    const connectedSet = new Set(connected.map((r) => `${r.owner}/${r.name}`))

    res.json(
      repositories.map((r) => ({
        fullName: r.full_name,
        name: r.name,
        owner: r.owner?.login ?? '',
        private: r.private,
        description: r.description ?? null,
        alreadyConnected: connectedSet.has(r.full_name),
      })),
    )
  } catch (err) {
    logger.error({ err }, 'repos/available failed')
    res.status(500).json({ error: 'internal_error' })
  }
})

reposRouter.get('/api/repos', requireAuth, async (req: Request, res: Response) => {
  const sess = req.session!
  try {
    const list = await db
      .select({
        id: repos.id,
        owner: repos.owner,
        name: repos.name,
        defaultBranch: repos.defaultBranch,
        isActive: repos.isActive,
        connectedAt: repos.connectedAt,
        lastSyncedAt: repos.lastSyncedAt,
        lastSyncError: repos.lastSyncError,
        prCount: sql<number>`(SELECT COUNT(*)::int FROM pull_requests WHERE pull_requests.repo_id = repos.id)`,
      })
      .from(repos)
      .where(eq(repos.teamId, sess.teamId))
    res.json(
      list.map((r) => ({
        id: r.id,
        owner: r.owner,
        name: r.name,
        defaultBranch: r.defaultBranch,
        isActive: r.isActive,
        connectedAt: r.connectedAt.toISOString(),
        lastSyncedAt: r.lastSyncedAt?.toISOString() ?? null,
        lastSyncError: r.lastSyncError ?? null,
        prCount: r.prCount ?? 0,
      })),
    )
  } catch (err) {
    logger.error({ err }, 'repos list failed')
    res.status(500).json({ error: 'internal_error' })
  }
})

/**
 * POST /api/repos/connect
 * Manually connect a public GitHub repo by URL without needing the GitHub App installed.
 * Fetches repo metadata from the public GitHub API and inserts into the repos table,
 * then back-fills the last 100 merged PRs so the dashboard has historical data.
 */
reposRouter.post(
  '/api/repos/connect',
  requireAuth,
  requireRole('owner', 'admin'),
  validateBody(connectRepoSchema),
  async (req: Request, res: Response) => {
    const sess = req.session!
    const { repoUrl } = req.body as { repoUrl: string }

    // Parse owner/repo from GitHub URL
    const match = repoUrl.trim().match(/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/.*)?$/)
    if (!match) {
      res.status(400).json({ error: 'invalid_github_url', hint: 'Must be a github.com URL like https://github.com/owner/repo' })
      return
    }
    const [, owner, repoName] = match as [string, string, string]

    // Fetch repo metadata with the team's best available auth so private
    // repos the user's token can read are connectable too.
    type GhRepoData = { id: number; name: string; full_name: string; default_branch: string; private: boolean }
    let ghData: GhRepoData | null = null
    try {
      const ghHeaders = await teamGhHeaders(sess.teamId)
      const ghRes = await fetch(`https://api.github.com/repos/${owner}/${repoName}`, {
        headers: ghHeaders,
      })
      if (!ghRes.ok) {
        const status = ghRes.status
        if (status === 404) {
          res.status(404).json({ error: 'repo_not_found', hint: 'Check the URL — for private repos, install the GitHub App or sign in again so Grassion can use your GitHub access.' })
          return
        }
        res.status(502).json({ error: 'github_api_error', status })
        return
      }
      ghData = (await ghRes.json()) as GhRepoData
    } catch (err) {
      logger.error({ err }, 'github api fetch failed in connect')
      res.status(502).json({ error: 'github_api_unreachable' })
      return
    }

    if (!ghData) {
      res.status(502).json({ error: 'github_api_empty' })
      return
    }

    // Upsert — if already connected, just return success
    const existing = await db
      .select({ id: repos.id })
      .from(repos)
      .where(eq(repos.githubRepoId, ghData.id))
      .limit(1)

    if (existing[0]) {
      res.json({ ok: true, repoName: ghData.full_name, prsSynced: 0, alreadyConnected: true })
      return
    }

    const [newRepo] = await db
      .insert(repos)
      .values({
        teamId: sess.teamId,
        githubRepoId: ghData.id,
        owner,
        name: ghData.name,
        defaultBranch: ghData.default_branch,
        isActive: true,
      })
      .returning({ id: repos.id })

    if (!newRepo) {
      res.status(500).json({ error: 'insert_failed' })
      return
    }

    logger.info({ teamId: sess.teamId, repo: ghData.full_name }, 'repo manually connected')

    logAuditEvent({
      teamId: sess.teamId,
      userId: sess.userId,
      action: 'repo.connected',
      resourceType: 'repo',
      resourceId: newRepo.id,
      ipAddress: getIp(req),
      userAgent: req.headers['user-agent'] ?? null,
      metadata: { repoName: ghData.full_name },
    })

    // Back-fill last 100 merged PRs
    const { synced: prsSynced } = await syncHistoricalPrs(sess.teamId, newRepo.id, owner, ghData.name)

    res.json({ ok: true, repoName: ghData.full_name, prsSynced })
  },
)

/**
 * Best-available GitHub auth headers for a team: App installation token first,
 * then the owner's stored OAuth token, else unauthenticated (60 req/hr).
 */
async function teamGhHeaders(teamId: string): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'grassion-app',
    'X-GitHub-Api-Version': '2022-11-28',
  }

  const teamRow = (
    await db
      .select({
        githubInstallationId: teams.githubInstallationId,
        githubOauthToken: teams.githubOauthToken,
      })
      .from(teams)
      .where(eq(teams.id, teamId))
      .limit(1)
  )[0]

  if (teamRow?.githubInstallationId) {
    try {
      const octokit = await getInstallationOctokit(teamRow.githubInstallationId)
      const auth = await (octokit as unknown as { auth: (o: { type: string }) => Promise<{ token: string }> })
        .auth({ type: 'installation' })
      headers['Authorization'] = `Bearer ${auth.token}`
      return headers
    } catch (err) {
      logger.warn({ err }, 'installation token unavailable, falling back to oauth token')
    }
  }

  if (teamRow?.githubOauthToken) {
    headers['Authorization'] = `Bearer ${decryptToken(teamRow.githubOauthToken)}`
  }
  return headers
}

async function syncHistoricalPrs(
  teamId: string,
  repoId: string,
  owner: string,
  repoName: string,
): Promise<{ synced: number; apiError?: string }> {
  const ghHeaders = await teamGhHeaders(teamId)
  const cutoff = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000) // 12 months ago

  // Paginate by creation date (newest first). Sort by 'created' so the cutoff
  // check on created_at is reliable — sort by 'updated' caused false early exits
  // when a stale PR received a recent comment.
  const merged: GhPr[] = []
  let page = 1
  let apiError: string | undefined
  while (true) {
    let page_prs: GhPr[] = []
    try {
      const res = await fetch(
        `https://api.github.com/repos/${owner}/${repoName}/pulls?state=closed&per_page=100&sort=created&direction=desc&page=${page}`,
        { headers: ghHeaders },
      )
      if (!res.ok) {
        logger.warn({ status: res.status, owner, repoName, page }, 'github pulls fetch failed during sync')
        // Only surface first-page failure as a sync error — that's the auth/access case.
        // Later-page failures (rate limit etc.) are partial but we keep what we got.
        if (page === 1) {
          apiError =
            res.status === 401
              ? 'GitHub authentication failed — sign in again'
              : res.status === 403
                ? 'GitHub access denied — ensure the GitHub App is installed on this repo'
                : res.status === 404
                  ? 'Repo not found on GitHub — check it still exists and is accessible'
                  : `GitHub API error ${res.status}`
        }
        break
      }
      page_prs = (await res.json()) as GhPr[]
    } catch (err) {
      logger.error({ err, page }, 'github pulls fetch threw during sync')
      if (page === 1) apiError = 'Could not reach GitHub API'
      break
    }
    if (page_prs.length === 0) break
    let hitCutoff = false
    for (const pr of page_prs) {
      if (new Date(pr.created_at) < cutoff) { hitCutoff = true; break }
      if (!pr.merged_at) continue
      merged.push(pr)
    }
    if (hitCutoff || page_prs.length < 100) break
    page++
  }

  if (merged.length === 0) return { synced: 0, apiError }

  // Deep detection for each PR (commits + files + reviews in parallel per PR)
  const rows: Array<{
    teamId: string
    repoId: string
    githubPrId: number
    githubPrNumber: number
    title: string
    state: 'merged'
    authorLogin: string | null
    authorGithubId: number | null
    openedAt: Date
    mergedAt: Date
    closedAt: Date | null
    additions: number
    deletions: number
    changedFiles: number
    aiSource: string | null
    aiDetectionMethod: string | null
    aiConfidence: number
    reviewCount: number
    changesRequestedCount: number
    wasReverted: boolean
    triggeredHotfix: boolean
  }> = []

  for (const pr of merged) {
    const [d, rv] = await Promise.all([
      detectAiSourceDeep(owner, repoName, pr, ghHeaders),
      fetchReviewStats(owner, repoName, pr.number, ghHeaders),
    ])
    rows.push({
      teamId,
      repoId,
      githubPrId: pr.id,
      githubPrNumber: pr.number,
      title: pr.title,
      state: 'merged',
      authorLogin: pr.user?.login ?? null,
      authorGithubId: pr.user?.id ?? null,
      openedAt: new Date(pr.created_at),
      mergedAt: new Date(pr.merged_at!),
      closedAt: pr.closed_at ? new Date(pr.closed_at) : null,
      additions: d.additions,
      deletions: d.deletions,
      changedFiles: d.changedFiles,
      aiSource: d.aiSource,
      aiDetectionMethod: d.aiDetectionMethod,
      aiConfidence: d.aiConfidence,
      reviewCount: rv.reviewCount,
      changesRequestedCount: rv.changesRequestedCount,
      wasReverted: false,
      triggeredHotfix: false,
    })
  }

  detectReverts(rows)
  detectHotfixes(rows)

  try {
    await db
      .insert(pullRequests)
      .values(rows)
      .onConflictDoUpdate({
        target: pullRequests.githubPrId,
        set: {
          reviewCount: sql`excluded.review_count`,
          changesRequestedCount: sql`excluded.changes_requested_count`,
          wasReverted: sql`excluded.was_reverted`,
          triggeredHotfix: sql`excluded.triggered_hotfix`,
        },
      })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    logger.error({ err, msg }, 'pr bulk insert failed during sync')
    return { synced: 0, apiError: `DB insert failed: ${msg.slice(0, 200)}` }
  }

  logger.info(
    { teamId, repoName, total: rows.length, aiDetected: rows.filter((r) => r.aiSource).length },
    'historical PR sync complete',
  )
  return { synced: rows.length }
}

/* ── GitHub API types ─────────────────────────────────── */

interface GhPr {
  id: number
  number: number
  title: string
  body: string | null
  state: string
  merged_at: string | null
  closed_at: string | null
  created_at: string
  commits?: number
  user: { login: string; id: number } | null
  labels: { name: string }[]
}

interface GhCommit {
  commit: { message: string }
}

interface GhFile {
  filename: string
  additions: number
  deletions: number
  changes: number
}

interface GhReview {
  state: 'APPROVED' | 'CHANGES_REQUESTED' | 'DISMISSED' | 'COMMENTED' | 'PENDING'
}

interface DetectionResult {
  aiSource: string | null
  aiDetectionMethod: string | null
  aiConfidence: number
  additions: number
  deletions: number
  changedFiles: number
}

/* ── Fetch helper ─────────────────────────────────────── */

async function fetchGhJson<T>(url: string, headers: Record<string, string>): Promise<T | null> {
  try {
    const res = await fetch(url, { headers })
    if (!res.ok) return null
    return (await res.json()) as T
  } catch {
    return null
  }
}

/* ── Review stats ────────────────────────────────────── */

async function fetchReviewStats(
  owner: string,
  repoName: string,
  prNumber: number,
  headers: Record<string, string>,
): Promise<{ reviewCount: number; changesRequestedCount: number }> {
  const reviews = await fetchGhJson<GhReview[]>(
    `https://api.github.com/repos/${owner}/${repoName}/pulls/${prNumber}/reviews?per_page=100`,
    headers,
  )
  if (!reviews) return { reviewCount: 0, changesRequestedCount: 0 }
  return {
    reviewCount: reviews.length,
    changesRequestedCount: reviews.filter((r) => r.state === 'CHANGES_REQUESTED').length,
  }
}

/* ── Cross-batch outcome signals ─────────────────────── */

type OutcomeRow = { githubPrNumber: number; title: string; mergedAt: Date; wasReverted: boolean; triggeredHotfix: boolean }

function detectReverts(rows: OutcomeRow[]): void {
  for (const revertPr of rows) {
    if (!revertPr.title.toLowerCase().startsWith('revert')) continue
    // Match: Revert #123  or  Revert "Some title"
    const numMatch = revertPr.title.match(/revert\s+#(\d+)/i)
    const titleMatch = revertPr.title.match(/revert\s+["'](.+)["']/i)
    for (const original of rows) {
      if (original === revertPr) continue
      if (numMatch && original.githubPrNumber === Number(numMatch[1] ?? NaN)) {
        original.wasReverted = true
      }
      if (titleMatch && original.title.toLowerCase() === (titleMatch[1] ?? '').toLowerCase()) {
        original.wasReverted = true
      }
    }
  }
}

function detectHotfixes(rows: OutcomeRow[]): void {
  const keywords = ['hotfix', 'bugfix', 'fix', 'patch']
  const fortyEightHours = 48 * 60 * 60 * 1000
  for (const hotfixPr of rows) {
    if (!keywords.some((k) => hotfixPr.title.toLowerCase().includes(k))) continue
    for (const earlier of rows) {
      if (earlier === hotfixPr) continue
      const diff = hotfixPr.mergedAt.getTime() - earlier.mergedAt.getTime()
      if (diff > 0 && diff <= fortyEightHours) {
        earlier.triggeredHotfix = true
      }
    }
  }
}

/* ── Main detection orchestrator ──────────────────────── */

async function detectAiSourceDeep(
  owner: string,
  repoName: string,
  pr: GhPr,
  ghHeaders: Record<string, string>,
): Promise<DetectionResult> {
  // 1. Labels — explicit signal, no extra API call needed
  const labelResult = detectFromLabels(pr.labels ?? [])
  if (labelResult) {
    return { ...labelResult, additions: 0, deletions: 0, changedFiles: 0 }
  }

  // 2 + 3. Fetch commits and files in parallel
  const [commitsData, filesData] = await Promise.allSettled([
    fetchGhJson<GhCommit[]>(
      `https://api.github.com/repos/${owner}/${repoName}/pulls/${pr.number}/commits?per_page=100`,
      ghHeaders,
    ),
    fetchGhJson<GhFile[]>(
      `https://api.github.com/repos/${owner}/${repoName}/pulls/${pr.number}/files?per_page=100`,
      ghHeaders,
    ),
  ])

  let additions = 0
  let deletions = 0
  let changedFiles = 0

  // 2. Commit message analysis (strongest after labels)
  if (commitsData.status === 'fulfilled' && commitsData.value) {
    const commitResult = analyzeCommits(commitsData.value)
    if (commitResult) {
      // Still collect file stats even if we already have a commit signal
      if (filesData.status === 'fulfilled' && filesData.value) {
        const files = filesData.value
        additions = files.reduce((s, f) => s + (f.additions ?? 0), 0)
        deletions = files.reduce((s, f) => s + (f.deletions ?? 0), 0)
        changedFiles = files.length
      }
      return { ...commitResult, additions, deletions, changedFiles }
    }
  }

  // 3a. File change pattern analysis + collect actual file stats
  if (filesData.status === 'fulfilled' && filesData.value) {
    const files = filesData.value
    additions = files.reduce((s, f) => s + (f.additions ?? 0), 0)
    deletions = files.reduce((s, f) => s + (f.deletions ?? 0), 0)
    changedFiles = files.length
    const fileResult = analyzeFiles(files)
    if (fileResult) return { ...fileResult, additions, deletions, changedFiles }
  }

  // 3b. PR metadata signals (uses commit count from PR list response)
  const metaResult = analyzeMetadata(pr, additions)
  if (metaResult) return { ...metaResult, additions, deletions, changedFiles }

  // 4. Body / title keyword fallback
  const bodyResult = detectFromBody(pr.title, pr.body)
  if (bodyResult) return { ...bodyResult, additions, deletions, changedFiles }

  return { aiSource: null, aiDetectionMethod: null, aiConfidence: 0, additions, deletions, changedFiles }
}

/* ── Signal detectors (in priority order) ────────────── */

type PartialResult = { aiSource: string; aiDetectionMethod: string; aiConfidence: number }

function detectFromLabels(labels: { name: string }[]): PartialResult | null {
  const lower = labels.map((l) => l.name.toLowerCase())
  if (lower.some((l) => l.includes('copilot')))  return { aiSource: 'copilot',     aiDetectionMethod: 'label', aiConfidence: 0.95 }
  if (lower.some((l) => l.includes('cursor')))   return { aiSource: 'cursor',      aiDetectionMethod: 'label', aiConfidence: 0.95 }
  if (lower.some((l) => l.includes('claude')))   return { aiSource: 'claude-code', aiDetectionMethod: 'label', aiConfidence: 0.95 }
  if (lower.some((l) => l.includes('codeium')))  return { aiSource: 'codeium',     aiDetectionMethod: 'label', aiConfidence: 0.95 }
  if (lower.some((l) => l.includes('windsurf'))) return { aiSource: 'windsurf',    aiDetectionMethod: 'label', aiConfidence: 0.95 }
  if (lower.some((l) => l.includes('tabnine')))  return { aiSource: 'tabnine',     aiDetectionMethod: 'label', aiConfidence: 0.95 }
  return null
}

function analyzeCommits(commits: GhCommit[]): PartialResult | null {
  for (const c of commits) {
    const lower = c.commit.message.toLowerCase()
    // Co-authored-by trailer is the strongest commit signal — the tool signed it explicitly
    if (lower.includes('co-authored-by: github copilot')) return { aiSource: 'copilot',     aiDetectionMethod: 'commit_coauthor', aiConfidence: 1.0 }
    if (lower.includes('co-authored-by: cursor'))         return { aiSource: 'cursor',      aiDetectionMethod: 'commit_coauthor', aiConfidence: 1.0 }
    if (lower.includes('co-authored-by: claude'))         return { aiSource: 'claude-code', aiDetectionMethod: 'commit_coauthor', aiConfidence: 1.0 }
    if (lower.includes('co-authored-by: codeium'))        return { aiSource: 'codeium',     aiDetectionMethod: 'commit_coauthor', aiConfidence: 1.0 }
    // Robot emoji is a common AI-generation marker
    if (c.commit.message.includes('🤖'))                  return { aiSource: 'ai-assisted', aiDetectionMethod: 'commit_emoji',    aiConfidence: 0.80 }
    // Keyword matches — weaker but reliable
    if (lower.includes('claude'))   return { aiSource: 'claude-code', aiDetectionMethod: 'commit_keyword', aiConfidence: 0.85 }
    if (lower.includes('codeium'))  return { aiSource: 'codeium',     aiDetectionMethod: 'commit_keyword', aiConfidence: 0.85 }
    if (lower.includes('copilot'))  return { aiSource: 'copilot',     aiDetectionMethod: 'commit_keyword', aiConfidence: 0.85 }
    if (lower.includes('cursor'))   return { aiSource: 'cursor',      aiDetectionMethod: 'commit_keyword', aiConfidence: 0.85 }
    if (lower.includes('tabnine'))  return { aiSource: 'tabnine',     aiDetectionMethod: 'commit_keyword', aiConfidence: 0.85 }
    if (lower.includes('windsurf')) return { aiSource: 'windsurf',    aiDetectionMethod: 'commit_keyword', aiConfidence: 0.85 }
  }
  return null
}

function analyzeFiles(files: GhFile[]): PartialResult | null {
  // Single file with 200+ pure additions and zero deletions → bulk generation
  if (files.some((f) => f.additions > 200 && f.deletions === 0)) {
    return { aiSource: 'ai-assisted', aiDetectionMethod: 'file_pattern', aiConfidence: 0.75 }
  }
  // Average changes per file > 50 across the whole PR → high-volume AI output
  const totalChanges = files.reduce((s, f) => s + f.changes, 0)
  if (files.length > 0 && totalChanges / files.length > 50) {
    return { aiSource: 'ai-assisted', aiDetectionMethod: 'file_ratio', aiConfidence: 0.65 }
  }
  return null
}

function analyzeMetadata(pr: GhPr, additions: number): PartialResult | null {
  if (pr.merged_at) {
    const minutesDelta =
      (new Date(pr.merged_at).getTime() - new Date(pr.created_at).getTime()) / 60_000
    // Merged within 30 min of opening — uncommon for human-written + reviewed code
    if (minutesDelta >= 0 && minutesDelta <= 30) {
      return { aiSource: 'ai-assisted', aiDetectionMethod: 'time_pattern', aiConfidence: 0.65 }
    }
  }
  // 500+ additions but only 1–2 commits → bulk generation in a single pass
  if (additions >= 500 && (pr.commits ?? 999) <= 2) {
    return { aiSource: 'ai-assisted', aiDetectionMethod: 'bulk_generation', aiConfidence: 0.70 }
  }
  return null
}

function detectFromBody(title: string, body: string | null): PartialResult | null {
  // Ordered: longer/more specific phrases first to avoid partial matches overriding them
  const matchers: Array<[string, string]> = [
    ['co-authored-by: github copilot', 'copilot'],
    ['co-authored-by: cursor',         'cursor'],
    ['co-authored-by: claude',         'claude-code'],
    ['co-authored-by: codeium',        'codeium'],
    ['github copilot',                 'copilot'],
    ['ai generated',                   'ai-assisted'],
    ['generated by ai',                'ai-assisted'],
    ['generated by',                   'ai-assisted'],
    ['copilot',                        'copilot'],
    ['claude code',                    'claude-code'],
    ['cursor ai',                      'cursor'],
    ['claude',                         'claude-code'],
    ['cursor',                         'cursor'],
    ['codeium',                        'codeium'],
    ['tabnine',                        'tabnine'],
    ['windsurf',                       'windsurf'],
  ]

  const lowerBody = (body ?? '').toLowerCase()
  for (const [pattern, source] of matchers) {
    if (lowerBody.includes(pattern)) {
      return { aiSource: source, aiDetectionMethod: 'body_keyword', aiConfidence: 0.60 }
    }
  }

  const lowerTitle = title.toLowerCase()
  for (const [pattern, source] of matchers) {
    if (lowerTitle.includes(pattern)) {
      return { aiSource: source, aiDetectionMethod: 'title_keyword', aiConfidence: 0.50 }
    }
  }

  return null
}

reposRouter.post(
  '/api/repos/:id/toggle',
  requireAuth,
  requireRole('owner', 'admin'),
  async (req: Request, res: Response) => {
    const sess = req.session!
    const parsed = repoToggleSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'invalid_input' })
      return
    }
    const id = req.params.id
    if (!id) {
      res.status(400).json({ error: 'missing_id' })
      return
    }
    try {
      await db
        .update(repos)
        .set({ isActive: parsed.data.isActive })
        .where(and(eq(repos.id, id), eq(repos.teamId, sess.teamId)))
      res.json({ ok: true })
    } catch (err) {
      logger.error({ err }, 'repo toggle failed')
      res.status(500).json({ error: 'internal_error' })
    }
  },
)

reposRouter.delete(
  '/api/repos/:id',
  requireAuth,
  requireRole('owner', 'admin'),
  async (req: Request, res: Response) => {
    const sess = req.session!
    const { id } = req.params
    if (!id) {
      res.status(400).json({ error: 'missing_id' })
      return
    }
    try {
      const deleted = await db
        .delete(repos)
        .where(and(eq(repos.id, id), eq(repos.teamId, sess.teamId)))
        .returning({ id: repos.id })
      if (!deleted.length) {
        res.status(404).json({ error: 'not_found' })
        return
      }
      logger.info({ teamId: sess.teamId, repoId: id }, 'repo disconnected')
      logAuditEvent({
        teamId: sess.teamId,
        userId: sess.userId,
        action: 'repo.disconnected',
        resourceType: 'repo',
        resourceId: id,
        ipAddress: getIp(req),
        userAgent: req.headers['user-agent'] ?? null,
      })
      res.json({ ok: true })
    } catch (err) {
      logger.error({ err }, 'repo delete failed')
      res.status(500).json({ error: 'internal_error' })
    }
  },
)

reposRouter.post(
  '/api/repos/sync/:id',
  requireAuth,
  requireRole('owner', 'admin'),
  async (req: Request, res: Response) => {
    const sess = req.session!
    const { id } = req.params
    if (!id) {
      res.status(400).json({ error: 'missing_id' })
      return
    }
    // Look up repo and team first (fast DB query) so we can 404 early.
    const existing = await db
      .select({ id: repos.id, owner: repos.owner, name: repos.name })
      .from(repos)
      .where(and(eq(repos.id, id), eq(repos.teamId, sess.teamId)))
      .limit(1)
    const repo = existing[0]
    if (!repo) {
      res.status(404).json({ error: 'not_found' })
      return
    }
    const [teamRow] = await db
      .select({
        githubInstallationId: teams.githubInstallationId,
        githubOauthToken: teams.githubOauthToken,
      })
      .from(teams)
      .where(eq(teams.id, sess.teamId))
      .limit(1)

    // Clear sync state so the UI shows the spinner while the background sync runs.
    await db.update(repos).set({ lastSyncedAt: null, lastSyncError: null }).where(eq(repos.id, id))

    // Respond immediately — the actual sync + backfill run in the background.
    // Waiting for the sync would exceed the client's 20-second abort timeout
    // for repos with many PRs.
    res.json({ ok: true, started: true })

    // Fire-and-forget: sync PRs then trigger HC backfill
    syncHistoricalPrs(sess.teamId, repo.id, repo.owner, repo.name)
      .then(async ({ synced: prsSynced, apiError }) => {
        await db.update(repos).set({
          lastSyncedAt: new Date(),
          lastSyncError: apiError ?? null,
        }).where(eq(repos.id, id))
        logger.info({ teamId: sess.teamId, repoId: id, prsSynced, apiError }, 'repo manually synced')

        let installationId = teamRow?.githubInstallationId ?? null

        // If no installation ID cached, try to discover it via the user's OAuth token —
        // the installation.created webhook may have been missed on first install.
        if (!installationId && teamRow?.githubOauthToken) {
          try {
            const oauthToken = decryptToken(teamRow.githubOauthToken)
            const appId = Number(env().GITHUB_APP_ID)
            const ghRes = await fetch('https://api.github.com/user/installations?per_page=100', {
              headers: {
                Authorization: `Bearer ${oauthToken}`,
                Accept: 'application/vnd.github+json',
                'User-Agent': 'grassion-app',
                'X-GitHub-Api-Version': '2022-11-28',
              },
            })
            if (ghRes.ok) {
              const data = await ghRes.json() as {
                installations: Array<{ id: number; app_id: number; account: { login: string; slug?: string; name?: string | null; type?: string; id: number } }>
              }
              const grassionInstall = data.installations.find((i) => i.app_id === appId)
              if (grassionInstall) {
                const linked = await createTeamFromInstallation({
                  id: grassionInstall.id,
                  account: grassionInstall.account,
                })
                if (linked) installationId = grassionInstall.id
                logger.info({ installationId: grassionInstall.id }, 'sync: discovered installation via OAuth token')
              }
            }
          } catch (err) {
            logger.warn({ err }, 'sync: failed to discover installation via OAuth token')
          }
        }

        if (installationId) {
          await backfillCoverageForRepo(repo.id, sess.teamId, installationId)
        } else {
          // Record a failed run so the UI surfaces a clear error instead of staying stuck on "none".
          await db.insert(hcBackfillRuns).values({
            orgId: sess.teamId,
            repoId: repo.id,
            status: 'failed',
            error: 'GitHub App not installed — install it to import coverage data',
            statusDetail: 'GitHub App not installed',
            sinceDate: new Date(),
            startedAt: new Date(),
          })
          logger.warn({ teamId: sess.teamId, repoId: id }, 'sync: no GitHub App installation found, cannot run backfill')
        }
      })
      .catch((err: unknown) => logger.error({ err, repoId: id }, 'repo sync/backfill failed'))
  },
)

/**
 * POST /api/repos/:id/recompute-ai
 * Re-runs AI detection for every stored PR in a repo using its stored rawMetadata.
 * Use when the detection algorithm changes or old PRs were stored before detection ran.
 */
reposRouter.post(
  '/api/repos/:id/recompute-ai',
  requireAuth,
  requireRole('owner', 'admin'),
  async (req: Request, res: Response) => {
    const sess = req.session!
    const { id } = req.params as { id: string }
    const repoRow = await db
      .select({ id: repos.id })
      .from(repos)
      .where(and(eq(repos.id, id), eq(repos.teamId, sess.teamId)))
      .limit(1)
    if (!repoRow[0]) { res.status(404).json({ error: 'not_found' }); return }

    const prs = await db
      .select({ githubPrId: pullRequests.githubPrId })
      .from(pullRequests)
      .where(eq(pullRequests.repoId, id))

    res.json({ ok: true, started: true, prCount: prs.length })

    // Re-detect in the background so the HTTP response isn't held open.
    ;(async () => {
      let updated = 0
      for (const pr of prs) {
        try {
          await recomputeAIForPR(pr.githubPrId)
          updated++
        } catch (err) {
          logger.warn({ err, githubPrId: pr.githubPrId }, 'recompute-ai: single PR failed, skipping')
        }
      }
      logger.info({ teamId: sess.teamId, repoId: id, updated }, 'recompute-ai: complete')
    })().catch((err: unknown) => logger.error({ err }, 'recompute-ai background task failed'))
  },
)

/**
 * POST /api/github/sync
 * Called from the frontend after the GitHub App install popup closes.
 * Uses the user's stored OAuth token to discover the Grassion installation,
 * links it to the team (bypassing the webhook), and connects all repos.
 * This is the reliable fallback when the installation.created webhook fails.
 */
reposRouter.post('/api/github/sync', requireAuth, async (req: Request, res: Response) => {
  const sess = req.session!
  try {
    const [teamRow] = await db
      .select({
        id: teams.id,
        githubOauthToken: teams.githubOauthToken,
        githubInstallationId: teams.githubInstallationId,
      })
      .from(teams)
      .where(eq(teams.id, sess.teamId))
      .limit(1)

    if (!teamRow) {
      res.status(404).json({ error: 'team_not_found' })
      return
    }

    const e = env()
    const appId = Number(e.GITHUB_APP_ID)
    let installationId = teamRow.githubInstallationId

    // If we don't know the installation yet, discover it via the user's OAuth token
    if (!installationId && teamRow.githubOauthToken) {
      try {
        const oauthToken = decryptToken(teamRow.githubOauthToken)
        const ghRes = await fetch('https://api.github.com/user/installations?per_page=100', {
          headers: {
            Authorization: `Bearer ${oauthToken}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'grassion-app',
            'X-GitHub-Api-Version': '2022-11-28',
          },
        })
        if (ghRes.ok) {
          const data = await ghRes.json() as {
            installations: Array<{ id: number; app_id: number; account: { login: string; slug?: string; name?: string | null; type?: string; id: number } }>
          }
          const grassionInstall = data.installations.find((i) => i.app_id === appId)
          if (grassionInstall) {
            const linked = await createTeamFromInstallation({
              id: grassionInstall.id,
              account: grassionInstall.account,
            })
            if (linked) installationId = grassionInstall.id
          }
        } else {
          logger.warn({ status: ghRes.status }, 'github/sync: user/installations returned non-200')
        }
      } catch (err) {
        logger.warn({ err }, 'github/sync: failed to list user installations via OAuth token')
      }
    }

    if (!installationId) {
      res.json({ ok: true, reposSynced: 0, message: 'GitHub App not yet installed — install it first' })
      return
    }

    // Fetch all repos for this installation using the App token
    let ghRepos: Array<{ id: number; name: string; full_name: string; default_branch: string; private: boolean }> = []
    try {
      const octokit = await getInstallationOctokit(installationId)
      const { data: installData } = await (octokit as unknown as {
        request: (path: string, opts: { per_page: number }) => Promise<{ data: { repositories: typeof ghRepos } }>
      }).request('GET /installation/repositories', { per_page: 100 })
      ghRepos = installData.repositories
    } catch (err) {
      logger.error({ err, installationId }, 'github/sync: installation repositories API failed')
      res.status(500).json({ error: 'installation_api_failed' })
      return
    }

    let reposSynced = 0
    for (const repo of ghRepos) {
      await connectRepo(teamRow.id, repo)
      reposSynced++
    }

    if (reposSynced > 0) {
      backfillTeamRepos(teamRow.id, installationId).catch((err: unknown) =>
        logger.error({ err, teamId: teamRow.id }, 'github/sync backfill error'),
      )
    }

    logger.info({ teamId: teamRow.id, reposSynced, installationId }, 'github/sync completed')
    res.json({ ok: true, reposSynced, installationId })
  } catch (err) {
    logger.error({ err }, 'github/sync failed')
    res.status(500).json({ error: 'sync_failed' })
  }
})
