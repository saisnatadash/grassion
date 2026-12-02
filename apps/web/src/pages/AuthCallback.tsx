import { useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'

export function AuthCallbackPage() {
  const navigate = useNavigate()
  const qc = useQueryClient()

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const error = params.get('error')

    if (error) {
      navigate('/login?error=' + error, { replace: true })
      return
    }

    // Session cookie is set server-side. Fetch /auth/me to decide where to send
    // the user: first-time users (no GitHub App installed) go to onboarding,
    // returning users go straight to the dashboard.
    fetch('/auth/me', { credentials: 'include' })
      .then((r) => {
        if (!r.ok) {
          // Session cookie missing or invalid — go back to login rather than
          // landing on a protected route that will immediately fail auth.
          navigate('/login?error=callback&reason=session_missing', { replace: true })
          return null
        }
        return r.json() as Promise<unknown>
      })
      .then((me) => {
        if (!me) return
        // Pre-populate the TanStack Query cache so AppLayout renders immediately
        // without a redundant /auth/me round-trip (and without hitting an old
        // error state that would trigger the reconnect screen).
        qc.setQueryData(['me'], me)
        const hasInstall = !!(me as { team?: { githubInstallationId?: number | null } })
          ?.team?.githubInstallationId
        navigate(hasInstall ? '/' : '/onboarding', { replace: true })
      })
      .catch(() => navigate('/login?error=callback&reason=network', { replace: true }))
  }, [navigate, qc])

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        height: '100vh',
        background: '#0a0a0a',
        color: 'white',
        fontSize: '18px',
        fontFamily: 'Inter, sans-serif',
      }}
    >
      Signing you in…
    </div>
  )
}
