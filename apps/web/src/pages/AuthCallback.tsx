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

    // The API embeds the session JWT in the URL hash (#t=...) so the frontend
    // can store it in localStorage and send it as a Bearer token — this avoids
    // relying on the session cookie being forwarded through Vercel's edge proxy.
    const hash = window.location.hash
    const hashParams = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash)
    const sessionToken = hashParams.get('t')
    if (sessionToken) {
      try { localStorage.setItem('grassion_token', sessionToken) } catch { /* private mode */ }
      // Remove token from URL so it doesn't appear in browser history
      window.history.replaceState(null, '', window.location.pathname + window.location.search)
    }

    // Fetch /auth/me (now authenticated via the stored Bearer token) to decide
    // where to send the user: returning users go to '/', new users to '/onboarding'.
    fetch('/auth/me', {
      credentials: 'include',
      headers: sessionToken ? { authorization: `Bearer ${sessionToken}` } : {},
    })
      .then((r) => {
        if (!r.ok) {
          // Session invalid — go back to login rather than landing on a protected route.
          navigate('/login?error=callback&reason=session_missing', { replace: true })
          return null
        }
        return r.json() as Promise<unknown>
      })
      .then((me) => {
        if (!me) return
        // Pre-populate the TanStack Query cache so AppLayout renders immediately
        // without a redundant /auth/me round-trip.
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
