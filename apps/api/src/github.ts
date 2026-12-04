import { App } from '@octokit/app'
import { Octokit } from '@octokit/rest'
import { env, normalizePrivateKey } from './env.js'

let _app: App | undefined

export function getApp(): App {
  if (!_app) {
    const e = env()
    if (!e.GITHUB_APP_ID || !e.GITHUB_APP_PRIVATE_KEY || !e.GITHUB_APP_WEBHOOK_SECRET) {
      throw new Error('GitHub App not configured: set GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, and GITHUB_APP_WEBHOOK_SECRET')
    }
    _app = new App({
      appId: Number(e.GITHUB_APP_ID),
      privateKey: normalizePrivateKey(e.GITHUB_APP_PRIVATE_KEY),
      oauth: {
        clientId: e.GITHUB_APP_CLIENT_ID,
        clientSecret: e.GITHUB_APP_CLIENT_SECRET,
      },
      webhooks: {
        secret: e.GITHUB_APP_WEBHOOK_SECRET,
      },
    })
  }
  return _app
}

export async function getInstallationOctokit(installationId: number): Promise<Octokit> {
  const app = getApp()
  const appOctokit = await app.getInstallationOctokit(installationId)
  // @octokit/app v15 no longer bundles restEndpointMethods, so .pulls/.checks etc.
  // are undefined. Extract a short-lived installation token via the internal auth
  // function and hand it to @octokit/rest, which has the full REST surface.
  const { token } = (await (appOctokit as any).auth({ type: 'installation' })) as {
    token: string
  }
  return new Octokit({ auth: token })
}
