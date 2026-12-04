import { useEffect } from 'react'
import { useNavigate } from 'react-router-dom'

export function AuthCallbackPage() {
  const navigate = useNavigate()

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

    // Don't call api.me() here — it races with API startup and any transient
    // error sends the user to an error screen they can't escape from.
    // Instead, navigate directly and let AppLayout's existing `me` query
    // validate the session. If the session is invalid, AppLayout redirects to
    // /login automatically.
    const alreadyOnboarded = (() => {
      try { return localStorage.getItem('grassion_onboarded') === '1' } catch { return false }
    })()
    navigate(alreadyOnboarded || !!sessionToken ? '/' : '/onboarding', { replace: true })
  }, [navigate])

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
