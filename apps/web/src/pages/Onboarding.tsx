import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { CheckCircle, GitPullRequest, Users, DollarSign, Zap } from 'lucide-react'
import { api } from '../lib/api.js'
import { useInstallPopup } from '../lib/install-popup.js'
import { Button, Card, CardContent, CardHeader, CardTitle, Spinner } from '../components/ui.js'
import { cn } from '../lib/utils.js'

const STEPS = [
  { n: 1, label: 'Install the GitHub App', icon: GitPullRequest },
  { n: 2, label: 'Tell us about your team', icon: Users },
  { n: 3, label: 'Enable repositories', icon: Zap },
  { n: 4, label: 'Set AI spend for ROI tracking', icon: DollarSign },
]

export function OnboardingPage() {
  const navigate = useNavigate()
  const me = useQuery({ queryKey: ['me'], queryFn: api.me })
  const repos = useQuery({ queryKey: ['repos'], queryFn: api.repos.list })
  const qc = useQueryClient()
  const { open: openInstall, syncing: installSyncing } = useInstallPopup()
  const update = useMutation({
    mutationFn: api.team.update,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['team'] })
      qc.invalidateQueries({ queryKey: ['me'] })
    },
  })

  const [step, setStep] = useState(1)
  const [spend, setSpend] = useState(0)
  const [rate, setRate] = useState(75)
  const [selectedSize, setSelectedSize] = useState<string | null>(null)

  if (me.isLoading) return <Spinner />

  // Also treat as installed if repos already exist — covers the race where the
  // webhook fires before /auth/me refreshes githubInstallationId.
  const installed = !!me.data?.team.githubInstallationId || (repos.data?.length ?? 0) > 0
  const repoCount = repos.data?.length ?? 0

  return (
    <div className="mx-auto max-w-xl space-y-6">
      {/* Header */}
      <div>
        <h1 className="text-2xl font-semibold text-white">Welcome to Grassion</h1>
        <p className="text-sm text-[#888] mt-1">
          4 quick steps to your first AI accountability report. Takes about 5 minutes.
        </p>
      </div>

      {/* Progress indicator */}
      <div className="flex items-center gap-2">
        {STEPS.map(({ n, label }) => (
          <div key={n} className="flex items-center gap-2 flex-1">
            <div className={cn(
              'flex h-6 w-6 items-center justify-center rounded-full text-xs font-bold flex-shrink-0',
              step > n ? 'bg-green-500 text-white' : step === n ? 'bg-white text-black' : 'bg-[#1a1a1a] text-[#555]',
            )}>
              {step > n ? '✓' : n}
            </div>
            {n < STEPS.length && <div className={cn('h-px flex-1', step > n ? 'bg-green-500/50' : 'bg-[#222]')} />}
          </div>
        ))}
      </div>

      {/* Step 1 — Install */}
      <StepCard n={1} active={step === 1} done={step > 1} title="Install the GitHub App">
        <p className="text-sm text-[#888] mb-4">
          Grassion connects to your GitHub organisation to read PR history and post check runs. It only reads — it never writes code or force-pushes anything.
        </p>
        {installed ? (
          <div className="flex items-center gap-2 text-sm text-green-500">
            <CheckCircle className="h-4 w-4" />
            GitHub App installed
          </div>
        ) : (
          <Button onClick={openInstall} disabled={installSyncing}>
            {installSyncing ? 'Connecting…' : 'Install on GitHub'}
          </Button>
        )}
        {installSyncing && (
          <p className="mt-2 text-xs text-[#555]">Syncing your repositories — this takes a moment…</p>
        )}
        <div className="mt-4">
          <Button variant="secondary" size="sm" disabled={!installed && !installSyncing} onClick={() => setStep(2)}>
            Continue
          </Button>
        </div>
      </StepCard>

      {/* Step 2 — Team info */}
      <StepCard n={2} active={step === 2} done={step > 2} title="Tell us about your team">
        <p className="text-sm text-[#888] mb-4">
          How many developers use AI coding tools (Copilot, Cursor, etc.) on your team?
        </p>
        <div className="grid grid-cols-2 gap-2 mb-4">
          {[
            { label: '1 to 15', value: '1-15' },
            { label: '16 to 50', value: '16-50' },
            { label: '51 to 150', value: '51-150' },
            { label: '151+', value: '151-500' },
          ].map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={async () => {
                setSelectedSize(opt.value)
                await update.mutateAsync({ teamSizeRange: opt.value } as never).catch(() => null)
              }}
              className={cn(
                'rounded-lg border px-3 py-3 text-left text-sm transition-colors focus:outline-none',
                selectedSize === opt.value
                  ? 'bg-[#4f8ef7]/20 border-[#4f8ef7]/60 text-[#4f8ef7]'
                  : 'border-[#333] text-white hover:border-[#555] hover:bg-white/5',
              )}
            >
              {opt.label} devs
            </button>
          ))}
        </div>
        <Button variant="secondary" size="sm" onClick={() => setStep(3)}>
          Continue
        </Button>
      </StepCard>

      {/* Step 3 — Repos */}
      <StepCard n={3} active={step === 3} done={step > 3} title="Repositories connected">
        {repoCount === 0 ? (
          <p className="text-sm text-yellow-400 mb-4">
            No repositories found yet. Go back and make sure the GitHub App was installed on at least one repo.
          </p>
        ) : (
          <div className="mb-4">
            <p className="text-sm text-[#888]">
              <span className="text-white font-medium">{repoCount} repo{repoCount === 1 ? '' : 's'}</span> connected.
              Grassion has automatically enabled {repoCount === 1 ? 'it' : 'them'} and will backfill the last 12 months of PR history in the background.
            </p>
            <p className="text-xs text-[#555] mt-2">No action needed here. You can add or remove repos later from Settings.</p>
          </div>
        )}
        <Button variant="secondary" size="sm" onClick={() => setStep(4)}>
          Continue
        </Button>
      </StepCard>

      {/* Step 4 — AI spend */}
      <StepCard n={4} active={step === 4} done={false} title="Set your AI tool spend">
        <p className="text-sm text-[#888] mb-4">
          Grassion uses this to calculate your weekly ROI verdict: hours saved minus rework cost. A rough estimate is fine.
        </p>
        <div className="grid grid-cols-2 gap-3 text-sm mb-4">
          <label className="block">
            <span className="text-xs text-[#555] uppercase tracking-wider">Monthly AI tool spend (USD)</span>
            <input
              type="number"
              min={0}
              value={spend}
              onChange={(e) => setSpend(Number(e.target.value))}
              className="mt-1 block w-full rounded-lg border border-[#333] bg-[#1a1a1a] px-3 py-2 text-white focus:border-[#555] focus:outline-none"
              placeholder="e.g. 200"
            />
          </label>
          <label className="block">
            <span className="text-xs text-[#555] uppercase tracking-wider">Avg dev hourly rate (USD)</span>
            <input
              type="number"
              min={0}
              value={rate}
              onChange={(e) => setRate(Number(e.target.value))}
              className="mt-1 block w-full rounded-lg border border-[#333] bg-[#1a1a1a] px-3 py-2 text-white focus:border-[#555] focus:outline-none"
              placeholder="e.g. 75"
            />
          </label>
        </div>
        <div className="flex gap-2">
          <Button
            disabled={update.isPending}
            onClick={() => {
              void update.mutateAsync({
                monthlyAiSpendUsd: spend,
                avgDevHourlyRateUsd: rate,
              } as never)
                .catch(() => null)
                .finally(() => {
                  try { localStorage.setItem('grassion_onboarded', '1') } catch { /* private mode */ }
                  navigate('/')
                })
            }}
          >
            {update.isPending ? 'Saving…' : 'Finish setup'}
          </Button>
          <Button variant="ghost" onClick={() => { try { localStorage.setItem('grassion_onboarded', '1') } catch { /* */ }; navigate('/') }}>
            Skip
          </Button>
        </div>
      </StepCard>
    </div>
  )
}

function StepCard({
  n, active, done, title, children,
}: {
  n: number
  active: boolean
  done: boolean
  title: string
  children: React.ReactNode
}) {
  return (
    <Card className={cn(!active && 'opacity-60')}>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <span className={cn(
            'flex h-5 w-5 items-center justify-center rounded-full text-xs font-bold flex-shrink-0',
            done ? 'bg-green-500 text-white' : active ? 'bg-white text-black' : 'bg-[#222] text-[#555]',
          )}>
            {done ? '✓' : n}
          </span>
          {title}
        </CardTitle>
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  )
}
