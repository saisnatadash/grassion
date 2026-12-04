import type {
  DashboardSummary,
  WeeklyMetricDto,
  MeResponse,
  RepoDto,
  ProblemPRDto,
  MemberDto,
  SubscriptionDto,
  CreateSubscriptionResponse,
  CheckoutOrderResponse,
  ContactInput,
} from '@grassion/shared'

// All fetch requests use relative URLs so they go through the Vercel proxy at
// app.grassion.com (same-origin to the browser). Vercel forwards them to
// api.grassion.com server-side — no CORS preflight required.
// loginUrl() / installUrl() still reference api.grassion.com for browser navigation.
const API_URL = ''

function getStoredToken(): string | null {
  try { return localStorage.getItem('grassion_token') } catch { return null }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), 20_000)
  const token = getStoredToken()
  const res = await fetch(`${API_URL}${path}`, {
    credentials: 'include',
    signal: abort.signal,
    ...init,
    headers: {
      // Send the session token as a Bearer token (primary auth mechanism).
      // The API validates Bearer before cookies, so this works even when
      // the Vercel edge proxy cannot forward the session cookie cross-origin.
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      // Only set Content-Type when there is a body. A GET with no body and
      // Content-Type: application/json triggers a CORS preflight that can be
      // silently dropped by browser tracking-protection or ISP proxies.
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(init.headers ?? {}),
    },
  }).finally(() => clearTimeout(timer))
  if (res.status === 401) {
    throw new ApiError(401, 'unauthorized')
  }
  if (res.status === 402) {
    throw new ApiError(402, 'trial_expired')
  }
  if (!res.ok) {
    let body: unknown = null
    try {
      body = await res.json()
    } catch {
      // ignore
    }
    throw new ApiError(res.status, (body as { error?: string })?.error ?? `http_${res.status}`)
  }
  if (res.status === 204) return undefined as T
  return (await res.json()) as T
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

export interface SeatWasteUser {
  githubLogin: string
  avatarUrl: string | null
  lastActivity: string | null
}

export interface SeatWasteResponse {
  totalSeats: number
  activeUsers: Array<SeatWasteUser & { weeklyAiPrs: number }>
  inactiveUsers: Array<SeatWasteUser & { monthlyCost: number }>
  totalMonthlySavings: number
}

export interface SavingsHistoryResponse {
  totalWasteIdentified: number
  thisMonthWaste: number
  monthlyHistory: Array<{ month: string; wasteUsd: number }>
}

export interface McpTokenDto {
  id: string
  name: string
  createdBy: string
  createdAt: string
  lastUsedAt: string | null
}

export interface McpTokenCreated extends McpTokenDto {
  token: string
}

export interface OutcomesToolRow {
  tool: string
  prCount: number
  revertedCount: number
  revertRate: number
  hotfixCount: number
  hotfixRate: number
  avgChangesRequested: number
  qualityScore: number
  estimatedMonthlySpend: number
  verdict: 'high_quality' | 'average' | 'low_quality' | 'insufficient_data'
}

export interface OutcomesResponse {
  totalAiPrs: number
  revertedAiPrs: number
  revertRate: number
  hotfixRate: number
  avgReviewChangesRequested: number
  aiPrQualityScore: number
  verdict: 'high_quality' | 'average' | 'low_quality' | 'insufficient_data'
  toolBreakdown: OutcomesToolRow[]
}

export interface HealthDevRow {
  githubLogin: string
  avatarUrl: string | null
  weeklyAiPrs: number
  totalAiPrs: number
  qualityScore: number
  primaryTool: string | null
  trend: 'up' | 'stable' | 'down'
  status: 'power_user' | 'active' | 'needs_support'
}

export interface HealthResponse {
  healthScore: number
  riskLevel: 'low' | 'medium' | 'high'
  weekCount: number
  revertRate: number
  hotfixRate: number
  avgReviewCycles: number
  totalAiPrs: number
  trend: Array<{ weekStart: string; score: number; totalAiPrs: number }>
  developers: HealthDevRow[]
  riskSignals: Array<{ type: string; description: string }>
}

export interface JourneyResponse {
  daysConnected: number
  totalWasteIdentified: number
  bestWeekRoi: number
  firstAdoption: number
  latestAdoption: number
  milestones: Array<{ type: string; label: string; achievedAt: string }>
}

export interface PrDecayCheckpoint {
  checkpointDays: number
  reworkScore: number
  wasReverted: boolean
  ciFailureCount: number
  downstreamFixCount: number
  hadHotfix: boolean
  hotfixSignals: string[]
  dollarImpact: number
  computedAt: string
}

export interface PrOutcomeItem {
  prId: string
  prNumber: number
  prTitle: string
  authorLogin: string | null
  mergedAt: string | null
  aiSource: string | null
  aiDetectionMethod: string | null
  wasReverted: boolean | null
  revertedAt: string | null
  revertPrNumber: number | null
  ciFailureCount: number
  downstreamFixCount: number
  hadHotfixWithin7d: boolean | null
  reworkScore: number
  aiSummary: string | null
  computedAt: string
  decayTimeline: PrDecayCheckpoint[]
}

export interface NotificationItem {
  id: string
  teamId: string
  type: string
  title: string
  body: string
  link: string | null
  sourceId: string | null
  readAt: string | null
  createdAt: string
}

export interface SecurityOverview {
  userId: string
  role: string
  activeSessionCount: number
  connectedRepos: Array<{ name: string; connectedAt: string }>
  milestones: Array<{ type: string; achievedAt: string }>
  githubPermissions: Array<{ scope: string; description: string }>
  dataAccess: { reads: string[]; neverReads: string[] }
}

export interface DeveloperMetricsRow {
  githubLogin: string
  weeklyData: Array<{
    weekStart: string
    totalPrs: number | null
    aiPrs: number | null
    revertedPrs: number | null
    hotfixPrs: number | null
    qualityScore: number | null
    isActive: boolean | null
    primaryAiTool: string | null
  }>
  trend: 'improving' | 'stable' | 'declining'
  qualityScore: number
  isPowerUser: boolean
  primaryTool: string | null
  isActive: boolean | null
}

export interface ToolComparisonRow {
  toolName: string
  totalPrs: number
  qualityScore: number
  estimatedSpend: number
  revertRate: number
  activeUsers: number
  verdict: 'strong_roi' | 'medium_roi' | 'low_roi'
}

export interface CodebaseHealthResponse {
  current: {
    healthScore: number
    riskLevel: string
    trend: 'improving' | 'stable' | 'declining'
    aiAdoptionPct: number
    revertRatePct: number
  } | null
  history: Array<{ date: string; healthScore: number; riskLevel: string }>
}

export interface HistoryRow {
  weekStart: string
  totalSeats: number
  activeSeats: number
  inactiveSeats: number
  aiPrs: number
  totalPrs: number
  aiAdoptionPct: number
  monthlyWasteUsd: number
  netRoiUsd: number
  verdict: string
}

export interface MaReportResponse {
  generatedAt: string
  teamName: string
  overallHealth: {
    score: number
    darkPct: number
    singleCoveragePct: number
    wellCoveredPct: number
    busFactor: number
  }
  keyRisks: Array<{
    personLogin: string
    aloneCoversCount: number
    riskLevel: 'HIGH' | 'MEDIUM' | 'LOW'
    aloneCoversAreas: Array<{ path: string; repoName: string }>
  }>
  areaBreakdown: Array<{
    path: string
    repoName: string
    riskLevel: string
    isCritical: boolean
    activePeopleLogins: string[]
  }>
}

export interface AiGovernanceResponse {
  period: { from: string; to: string; months: number }
  summary: {
    totalAiPrs: number
    coveredCount: number
    coveredPct: number
    uncoveredCount: number
    avgReviewerWeight: number
  }
  entries: Array<{
    prNumber: number
    title: string
    authorLogin: string
    aiSource: string
    mergedAt: string | null
    repoName: string
    reviewers: string[]
    hasQualifiedReview: boolean
    avgReviewerWeight: number
  }>
}

export interface AttestationEntry {
  id: string
  personLogin: string
  answer: string
  note: string | null
  createdAt: string
  rowHash: string
}

export interface ReceiptResponse {
  pr: {
    number: number
    title: string
    authorLogin: string | null
    mergedAt: string | null
    additions: number
    deletions: number
    changedFiles: number
    reviewCount: number
    aiSource: string | null
    aiDetectionMethod: string | null
    aiConfidence: number
    repoOwner: string
    repoName: string
  }
  checkRun: { conclusion: string | null; headSha: string } | null
  attestations: AttestationEntry[]
  chainValid: boolean
  chainRowCount: number
  firstTamperedAt: string | null
}

export interface ReceiptListItem {
  prNumber: number
  title: string
  authorLogin: string | null
  mergedAt: string | null
  aiSource: string | null
  aiConfidence: number
  reviewCount: number
  attestationCount: number
  checkConclusion: string | null
  isAiHeavy: boolean
  hasAttestation: boolean
  noReview: boolean
}

export interface ReceiptsListResponse {
  items: ReceiptListItem[]
  total: number
  repo: { owner: string; name: string }
}

export interface TrendPoint {
  month: string
  totalPrs: number
  aiHeavyPrs: number
  aiHeavyPct: number
  attestedPrs: number
  attestedPct: number
  unreviewed: number
}

export interface AuditExportEntry {
  prNumber: number
  title: string
  authorLogin: string | null
  mergedAt: string | null
  additions: number
  deletions: number
  reviewCount: number
  aiSource: string | null
  aiConfidence: number
  aiDetectionMethod: string | null
  isAiHeavy: boolean
  checkConclusion: string | null
  attestations: Array<{ prNumber: number; personLogin: string; answer: string; createdAt: string }>
  hasAttestation: boolean
  noReview: boolean
}

export interface AuditExportResponse {
  generatedAt: string
  repo: { owner: string; name: string }
  period: { from: string; to: string }
  summary: {
    totalPrs: number
    aiHeavyPrs: number
    aiHeavyPct: number
    attestedPrs: number
    attestedPct: number
    exceptions: number
    complianceLabel: string
  }
  entries: AuditExportEntry[]
  sample: AuditExportEntry[]
}

export const api = {
  me: () => request<MeResponse>('/auth/me'),
  logout: async () => {
    // Capture the token BEFORE removing it so we can still revoke the
    // server-side session. getStoredToken() would return null otherwise.
    const token = getStoredToken()
    localStorage.removeItem('grassion_token')
    return request<{ ok: true }>('/auth/logout', {
      method: 'POST',
      ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
    })
  },

  team: {
    get: () => request<MeResponse['team']>('/api/team'),
    update: (body: Partial<MeResponse['team']>) =>
      request<{ ok: true }>('/api/team', { method: 'PATCH', body: JSON.stringify(body) }),
    inviteLink: () => request<{ url: string; expiresIn: string }>('/api/team/invite-link'),
    join: (token: string) =>
      request<{ ok: true; joined: boolean; reason?: string; teamName?: string }>('/api/team/join', {
        method: 'POST', body: JSON.stringify({ token }),
      }),
    members: () => request<MemberDto[]>('/api/team/members'),
    removeMember: (id: string) =>
      request<{ ok: true }>(`/api/team/members/${id}`, { method: 'DELETE' }),
    updateSettings: (body: { perSeatCostUsd: number; toolSeatCosts: Record<string, number> }) =>
      request<{ ok: true; perSeatCostUsd: number; toolSeatCosts: Record<string, number> }>(
        '/api/team/settings',
        { method: 'PATCH', body: JSON.stringify(body) },
      ),
    sendTestDigest: () =>
      request<{ ok: true; sentTo: string }>('/api/team/send-test-digest', { method: 'POST' }),
    switchPlan: (plan: string) =>
      request<{ ok: true; plan: string }>('/api/team/switch-plan', { method: 'PATCH', body: JSON.stringify({ plan }) }),
  },

  repos: {
    list: () => request<RepoDto[]>('/api/repos'),
    available: () => request<Array<{ fullName: string; name: string; owner: string; private: boolean; description: string | null; alreadyConnected: boolean }>>('/api/repos/available'),
    toggle: (id: string, isActive: boolean) =>
      request<{ ok: true }>(`/api/repos/${id}/toggle`, {
        method: 'POST',
        body: JSON.stringify({ isActive }),
      }),
    connect: (repoUrl: string) =>
      request<{ ok: true; repoName: string; prsSynced: number; alreadyConnected?: boolean }>('/api/repos/connect', {
        method: 'POST',
        body: JSON.stringify({ repoUrl }),
      }),
    disconnect: (id: string) =>
      request<{ ok: true }>(`/api/repos/${id}`, { method: 'DELETE' }),
    sync: (id: string) =>
      request<{ ok: true; prsSynced: number }>(`/api/repos/sync/${id}`, { method: 'POST' }),
    recomputeAI: (id: string) =>
      request<{ ok: true; started: true; prCount: number }>(`/api/repos/${id}/recompute-ai`, { method: 'POST' }),
  },

  admin: {
    triggerDigest: () =>
      request<{ ok: true; sent: number; failed: number }>('/api/admin/trigger-digest', { method: 'POST' }),
  },

  slack: {
    test: () => request<{ ok: true }>('/api/slack/test', { method: 'POST' }),
  },

  metrics: {
    summary: () => request<DashboardSummary>('/api/metrics/summary'),
    weekly: () => request<WeeklyMetricDto[]>('/api/metrics/weekly'),
    history: () => request<HistoryRow[]>('/api/metrics/history'),
  },

  analytics: {
    seatWaste: () => request<SeatWasteResponse>('/api/analytics/seat-waste'),
    savingsHistory: () => request<SavingsHistoryResponse>('/api/analytics/savings-history'),
    journey: () => request<JourneyResponse>('/api/analytics/journey'),
    outcomes: () => request<OutcomesResponse>('/api/analytics/outcomes'),
    health: () => request<HealthResponse>('/api/analytics/health'),
    prOutcomes: (filter?: string) =>
      request<PrOutcomeItem[]>(`/api/analytics/pr-outcomes${filter && filter !== 'all' ? `?filter=${filter}` : ''}`),
    prDecay: (prId: string) =>
      request<{ prId: string; checkpoints: PrDecayCheckpoint[] }>(`/api/analytics/pr-decay/${prId}`),
    developerMetrics: () => request<{ developers: DeveloperMetricsRow[] }>('/api/analytics/developer-metrics'),
    toolComparison: () => request<{ tools: ToolComparisonRow[] }>('/api/analytics/tool-comparison'),
    codbaseHealth: () => request<CodebaseHealthResponse>('/api/analytics/codebase-health'),
  },

  notifications: {
    list: () => request<NotificationItem[]>('/api/notifications'),
    markRead: (id: string) => request<{ ok: true }>(`/api/notifications/${id}/read`, { method: 'POST' }),
    markAllRead: () => request<{ ok: true }>('/api/notifications/read-all', { method: 'POST' }),
  },

  security: {
    overview: () => request<SecurityOverview>('/api/security/overview'),
  },

  demo: {
    seed: () => request<{ seeded: true; summary: { prs: number; weeks: number; totalSavings: number } }>('/api/demo/seed', { method: 'POST' }),
    reset: () => request<{ reset: true }>('/api/demo/reset', { method: 'DELETE' }),
  },

  prs: {
    problem: () => request<ProblemPRDto[]>('/api/prs/problem'),
  },

  billing: {
    /** Order-based checkout (primary flow). Creates a Razorpay Order for the selected plan + extra seats. */
    checkout: (plan: 'team' | 'growth', seatCount: number) =>
      request<CheckoutOrderResponse>('/api/billing/checkout', {
        method: 'POST',
        body: JSON.stringify({ plan, seatCount }),
      }),
    /** Legacy subscription-based checkout. Requires RAZORPAY_PLAN_ID_STARTER on the server. */
    subscribe: (seatCount: number) =>
      request<CreateSubscriptionResponse>('/api/billing/subscribe', {
        method: 'POST',
        body: JSON.stringify({ seatCount }),
      }),
    /** Verifies a completed payment. Accepts either order-based or subscription-based fields. */
    verify: (payload:
      | { razorpay_payment_id: string; razorpay_order_id: string; razorpay_signature: string; seatCount?: number; plan?: string }
      | { razorpay_payment_id: string; razorpay_subscription_id: string; razorpay_signature: string }
    ) =>
      request<{ ok: true; status: string; plan?: string }>('/api/billing/verify', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    cancel: () =>
      request<{ ok: true; status: string }>('/api/billing/cancel', { method: 'POST' }),
    subscription: () => request<SubscriptionDto>('/api/billing/subscription'),
  },

  hc: {
    deleteAllCoverage: () =>
      request<{ ok: true }>('/api/hc/coverage', { method: 'DELETE' }),
    maReport: () =>
      request<MaReportResponse>('/api/hc/ma-report'),
    aiGovernance: (months: number) =>
      request<AiGovernanceResponse>(`/api/hc/ai-governance?months=${months}`),
    receipt: (repoId: string, prNumber: number) =>
      request<ReceiptResponse>(`/api/hc/${repoId}/receipt/${prNumber}`),
    receipts: (repoId: string, params?: { aiHeavy?: boolean; noAttestation?: boolean; noReview?: boolean; limit?: number }) => {
      const qs = new URLSearchParams()
      if (params?.aiHeavy) qs.set('aiHeavy', 'true')
      if (params?.noAttestation) qs.set('noAttestation', 'true')
      if (params?.noReview) qs.set('noReview', 'true')
      if (params?.limit) qs.set('limit', String(params.limit))
      return request<ReceiptsListResponse>(`/api/hc/${repoId}/receipts?${qs}`)
    },
    verifyChain: (repoId: string, prNumber: number) =>
      request<{ valid: boolean; rowCount: number; firstTamperedAt?: string }>(`/api/hc/${repoId}/attestation/${prNumber}/verify`),
    auditVerify: (repoId: string, from: string, to: string) =>
      request<{ valid: boolean; checkedPrs: number; totalAttestations: number; checkedAt: string }>(
        `/api/hc/${repoId}/audit-verify?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
      ),
    trend: (repoId: string, months?: number) =>
      request<TrendPoint[]>(`/api/hc/${repoId}/trend${months ? `?months=${months}` : ''}`),
    auditExport: (repoId: string, params?: { from?: string; to?: string }) => {
      const qs = new URLSearchParams()
      if (params?.from) qs.set('from', params.from)
      if (params?.to) qs.set('to', params.to)
      return request<AuditExportResponse>(`/api/hc/${repoId}/audit-export?${qs}`)
    },
    backfillStatus: (repoId: string) =>
      request<{ status: string; statusDetail?: string | null; progressPct?: number; prsFetched?: number; error?: string | null }>(`/api/hc/${repoId}/backfill-status`),
    report: (repoId: string) =>
      request<import('../pages/DarkCodeReport.js').DarkCodeReportData>(`/api/hc/${repoId}/report`),
    triggerChecks: (repoId: string) =>
      request<{ ok: true; started?: boolean; triggered?: number; prCount?: number }>(`/api/hc/${repoId}/trigger-checks`, { method: 'POST' }),
  },

  mcpTokens: {
    list: () => request<McpTokenDto[]>('/api/mcp-tokens'),
    create: (name: string) =>
      request<McpTokenCreated>('/api/mcp-tokens', { method: 'POST', body: JSON.stringify({ name }) }),
    revoke: (id: string) =>
      request<{ ok: true }>(`/api/mcp-tokens/${id}`, { method: 'DELETE' }),
  },

  contact: (body: ContactInput) =>
    request<{ ok: true }>('/api/contact', { method: 'POST', body: JSON.stringify(body) }),

  // ── Admin (founder-only) ──────────────────────────────────────────────────
  adminMe: () => request<{ isSuperAdmin: boolean }>('/api/admin/me'),
  adminOverview: () => request<{
    totalTeams: number; teamsByPlan: Record<string, number>; newTeams7d: number;
    totalUsers: number; pageViews7d: number; contactNew: number; careersNew: number;
    llmSpendToday: number; llmSpendMtd: number;
  }>('/api/admin/overview'),
  adminFunnel: () => request<{ funnel: Array<{ label: string; count: number }> }>('/api/admin/funnel'),
  adminTeams: (params: { page?: number; search?: string; limit?: number }) => {
    const qs = new URLSearchParams()
    if (params.page) qs.set('page', String(params.page))
    if (params.search) qs.set('search', params.search)
    if (params.limit) qs.set('limit', String(params.limit))
    return request<{ teams: Array<Record<string, unknown>>; total: number; page: number; limit: number }>(`/api/admin/teams?${qs}`)
  },
  adminEngagement: (params: { from: string; to: string }) =>
    request<Record<string, unknown>>(`/api/admin/engagement?from=${params.from}&to=${params.to}`),
  adminRevenue: () => request<Record<string, unknown>>('/api/admin/revenue'),
  adminMarketing: (params: { from: string; to: string }) =>
    request<Record<string, unknown>>(`/api/admin/marketing?from=${params.from}&to=${params.to}`),
  adminFormsContact: (params: { status?: string; page?: number }) => {
    const qs = new URLSearchParams()
    if (params.status) qs.set('status', params.status)
    if (params.page) qs.set('page', String(params.page))
    return request<Record<string, unknown>>(`/api/admin/forms/contact?${qs}`)
  },
  adminPatchContact: (vars: { id: string; status?: string; notes?: string }) =>
    request<{ ok: true }>(`/api/admin/forms/contact/${vars.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ status: vars.status, notes: vars.notes }),
    }),
  adminFormsCareers: (params: { status?: string; page?: number }) => {
    const qs = new URLSearchParams()
    if (params.status) qs.set('status', params.status)
    if (params.page) qs.set('page', String(params.page))
    return request<Record<string, unknown>>(`/api/admin/forms/careers?${qs}`)
  },
  adminPatchCareer: (vars: { id: string; status?: string; notes?: string }) =>
    request<{ ok: true }>(`/api/admin/forms/careers/${vars.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ status: vars.status, notes: vars.notes }),
    }),
  adminCareerResumeUrl: (id: string) =>
    request<{ url: string }>(`/api/admin/forms/careers/${id}/resume-url`),
  adminSystem: (params: { from: string }) =>
    request<Record<string, unknown>>(`/api/admin/system?from=${params.from}`),
  adminEvents: (params: { from: string; to: string; source?: string; event_name?: string; page?: number }) => {
    const qs = new URLSearchParams({ from: params.from, to: params.to })
    if (params.source) qs.set('source', params.source)
    if (params.event_name) qs.set('event_name', params.event_name)
    if (params.page) qs.set('page', String(params.page))
    return request<Record<string, unknown>>(`/api/admin/events?${qs}`)
  },
}

export const github = {
  sync: () => request<{ ok: boolean; reposSynced: number; installationId?: number; message?: string }>('/api/github/sync', { method: 'POST' }),
}

export function loginUrl(): string {
  return 'https://api.grassion.com/auth/github'
}

export function installUrl(slug = 'grassion'): string {
  const redirect = encodeURIComponent(`${window.location.origin}/auth/installed`)
  return `https://github.com/apps/${slug}/installations/new?redirect_uri=${redirect}`
}
