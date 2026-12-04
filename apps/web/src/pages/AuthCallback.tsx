import { useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { api } from '../lib/api.js'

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

    // Use api.me() so the request uses the production API URL directly
    // (bypasses Vercel proxy; Bearer token from localStorage is attached automatically).
    api.me()
      .then((me) => {
        qc.setQueryData(['me'], me)
        const hasInstall = !!(me?.team?.githubInstallationId)
        // If the user already completed onboarding (localStorage flag set when
        // they clicked Finish Setup), always send them to the overview even if
        // the GitHub App is not yet installed — avoids the double-onboarding loop.
        const alreadyOnboarded = (() => {
          try { return localStorage.getItem('grassion_onboarded') === '1' } catch { return false }
        })()
        navigate(hasInstall || alreadyOnboarded ? '/' : '/onboarding', { replace: true })
      })
      .catch((err: unknown) => {
        const status = (err as { status?: number })?.status
        const reason = status === 401 ? 'session_missing' : 'network'
        navigate(`/login?error=callback&reason=${reason}`, { replace: true })
      })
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
