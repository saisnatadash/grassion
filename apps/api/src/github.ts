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
  // @octokit/app v14+ exposes REST endpoint methods under .rest.* rather than at the
  // top level (e.g. octokit.rest.pulls.list vs octokit.pulls.list). This proxy bridges
  // the gap so every call site written against @octokit/rest's shape continues to work.
  return new Proxy(appOctokit as any, {
    get(target: any, prop: string | symbol) {
      const val = target[prop] as unknown
      if (val !== undefined) return val
      if (target.rest != null && typeof prop === 'string') {
        const fromRest = (target.rest as Record<string, unknown>)[prop]
        if (fromRest !== undefined) return fromRest
      }
      return val
    },
  }) as unknown as Octokit
}
