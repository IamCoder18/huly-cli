import apiClientPkg from '@hcengineering/api-client'
import accountPkg from '@hcengineering/account-client'
import type { PlatformClient, ConnectOptions } from '@hcengineering/api-client'
import type { AccountClient } from '@hcengineering/account-client'
import { createRequire } from 'node:module'
import { readEnv, insecureTLS, requireUrl } from './env.js'
import {
  getCachedCreds,
  setCachedCreds,
  setCachedWorkspaceToken,
  findAnyCachedToken,
  writeActiveAccount,
} from './cache.js'
import { CliError, ExitCode } from '../output/errors.js'

const require = createRequire(import.meta.url)
const wsModule = require('ws') as typeof import('ws')

// The vendored SDK (s0.7.445) exports `NodeWebSocketFactory` publicly, so
// the default path uses it directly. Only the insecure-TLS variant (which
// upstream's factory cannot express — it passes no TLS options to `ws`)
// stays local: it mirrors the upstream factory body plus
// `rejectUnauthorized: false` when HULY_INSECURE_TLS=1.
type ClientSocketFactory = NonNullable<ConnectOptions['socketFactory']>
type ClientSocket = ReturnType<ClientSocketFactory>
const insecureNodeWebSocketFactory: ClientSocketFactory = (url: string): ClientSocket => {
  const ws = new wsModule.WebSocket(url, { rejectUnauthorized: false })
  const client: ClientSocket = {
    get readyState(): number {
      return ws.readyState
    },
    send: (data: string | ArrayBufferLike | Blob | ArrayBufferView): void => {
      if (data instanceof Blob) {
        void data.arrayBuffer().then((buffer) => {
          ws.send(buffer)
        })
      } else {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ws.send(data as any)
      }
    },
    close: (code?: number): void => {
      ws.close(code)
    },
  }
  ws.on('message', (data) => {
    if (client.onmessage != null) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let eventData: string | ArrayBuffer | SharedArrayBuffer = data as any
      if (typeof Buffer !== 'undefined' && data instanceof Buffer) {
        eventData = new Uint8Array(data).buffer
      }
      const event = { data: eventData, type: 'message', target: client } as unknown as MessageEvent
      client.onmessage(event)
    }
  })
  ws.on('close', (code: number) => {
    if (client.onclose != null) {
      const evt = {
        code,
        reason: '',
        wasClean: code === 1000,
        type: 'close',
        target: client,
      } as unknown as CloseEvent
      client.onclose(evt)
    }
  })
  ws.on('open', () => {
    if (client.onopen != null) {
      const evt = { type: 'open', target: client } as unknown as Event
      client.onopen(evt)
    }
  })
  ws.on('error', (err: Error) => {
    if (client.onerror != null) {
      const evt = { type: 'error', target: client, error: err } as unknown as Event
      client.onerror(evt)
    }
  })
  return client
}

function socketFactory(): ClientSocketFactory {
  return insecureTLS() ? insecureNodeWebSocketFactory : sdkNodeWebSocketFactory
}

// Polyfills for `window` / `WebSocket` are installed in src/index.ts before
// the SDK is loaded; no need to repeat here.

// Default-import + destructure: the vendored CJS builds re-export via
// esbuild helpers that Node's cjs-module-lexer cannot see, so ESM named
// imports fail at runtime. Namespace casts keep the real SDK types.
const { connect, NodeWebSocketFactory: sdkNodeWebSocketFactory } =
  apiClientPkg as typeof import('@hcengineering/api-client')
const { getClient } = accountPkg as typeof import('@hcengineering/account-client')

export type { AccountClient, PlatformClient }

const accountsUrlCache = new Map<string, string>()

async function resolveAccountsUrl(url: string): Promise<string> {
  const host = url.replace(/\/$/, '')
  if (accountsUrlCache.has(host)) return accountsUrlCache.get(host)!
  let accountsUrl = `${host}/_accounts`
  try {
    // CLI-08: HULY_INSECURE_TLS is enforced globally via applyInsecureTLS()
    // (Node's built-in undici fetch ignores per-request `agent`), so we no
    // longer pass an `agent` here. The fetch below honors NODE_TLS_REJECT_UNAUTHORIZED.
    const r = await fetch(`${host}/config.json`)
    if (r.ok) {
      const cfg = (await r.json()) as { ACCOUNTS_URL?: string }
      if (cfg.ACCOUNTS_URL) accountsUrl = cfg.ACCOUNTS_URL
    }
  } catch {
    // fall through to default
  }
  accountsUrlCache.set(host, accountsUrl)
  return accountsUrl
}

export async function accountClient(url: string, token?: string): Promise<AccountClient> {
  const accountsUrl = await resolveAccountsUrl(url)
  return getClient(accountsUrl, token)
}

export interface LoginCapabilities {
  signUpEnabled?: boolean
  guestLoginAvailable?: boolean
  otpLoginEnabled?: boolean
  workspaceCreationAllowed?: boolean
}

/**
 * Fetch server login/signup policy via the `getLoginCapabilities` account
 * RPC (added server-side in s0.7.445 and typed on the vendored
 * `AccountClient`). Returns `undefined` when the server does not support
 * the RPC, so callers can treat "unknown" as "no preflight" instead of
 * failing.
 */
export async function getLoginCapabilities(
  url: string,
  token?: string,
): Promise<LoginCapabilities | undefined> {
  try {
    const c = await accountClient(url, token)
    const res = await c.getLoginCapabilities()
    if (res === undefined || res === null || typeof res !== 'object') return undefined
    return {
      signUpEnabled: res.signUpEnabled,
      guestLoginAvailable: res.guestLoginAvailable,
      otpLoginEnabled: res.otpLoginEnabled,
      workspaceCreationAllowed: res.workspaceCreationAllowed,
    }
  } catch {
    // Older servers (or gateways) may not implement the RPC — preflight is
    // best-effort UX; the server still enforces policy on the real call.
    return undefined
  }
}

export async function assertSignUpEnabled(url: string): Promise<void> {
  const caps = await getLoginCapabilities(url)
  if (caps?.signUpEnabled === false) {
    throw new CliError(
      ExitCode.Auth,
      'sign-up is disabled on this server',
      'this server has DISABLE_SIGNUP set — ask an administrator for an invite instead',
    )
  }
}

export async function assertWorkspaceCreationAllowed(url: string, token?: string): Promise<void> {
  const caps = await getLoginCapabilities(url, token)
  if (caps?.workspaceCreationAllowed === false) {
    throw new CliError(
      ExitCode.Auth,
      'workspace creation is restricted on this server',
      'this server only allows platform administrators to create workspaces (WORKSPACE_CREATION=admin) — ask an administrator to create one and invite you',
    )
  }
}

export async function login(
  url: string,
  email: string,
  password: string,
): Promise<{ token: string; account: string }> {
  const c = await accountClient(url)
  const info = await c.login(email, password)
  if (!info.token) {
    throw new CliError(ExitCode.Server, 'login succeeded but no token returned')
  }
  return { token: info.token, account: info.account }
}

export async function loginAndCache(
  url: string,
  email: string,
  password: string,
): Promise<{ token: string; account: string }> {
  const result = await login(url, email, password)
  // Preserve any cached workspace tokens — only refresh the account token.
  const existing = await getCachedCreds(url, email)
  await setCachedCreds(url, email, {
    accountToken: result.token,
    workspaces: existing?.workspaces ?? {},
  })
  await writeActiveAccount(url, email)
  return result
}

export async function signUpAndCache(
  url: string,
  email: string,
  password: string,
  firstName: string,
  lastName: string,
): Promise<{ token: string; account: string }> {
  // Preflight server policy (DISABLE_SIGNUP) before attempting account
  // creation so a disabled-signup server fails with a clear message.
  await assertSignUpEnabled(url)
  const c = await accountClient(url)
  // signUp returns a usable session token in the same call (selfhost), so
  // we can cache immediately. The original code discarded it and
  // re-logged in, which races against eventual consistency on the
  // accounts service (AccountNotFound even though signup succeeded).
  const signUpResult = await c.signUp(email, password, firstName, lastName)
  let token: string | undefined = (signUpResult as { token?: string }).token
  if (token === undefined || token === '') {
    // Selfhost's contracts vary — if signUp didn't return a token, fall
    // through to login with a small retry to absorb propagation lag.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const info = await c.login(email, password)
        token = info.token
        if (token !== undefined && token !== '') break
      } catch (err) {
        if (attempt === 2) throw err
        await new Promise((res) => setTimeout(res, 250 * (attempt + 1)))
      }
    }
  }
  if (token === undefined || token === '')
    throw new CliError(ExitCode.Server, 'signUp succeeded but no session token was returned')
  await setCachedCreds(url, email, {
    accountToken: token,
    workspaces: {},
  })
  await writeActiveAccount(url, email)
  return { token, account: email }
}

export interface CreateWorkspaceResult {
  workspaceUrl: string
  workspaceId: string
  role: string
  endpoint: string
  token: string
}

export async function createWorkspace(
  url: string,
  token: string,
  email: string,
  workspaceName: string,
): Promise<CreateWorkspaceResult> {
  // Preflight server policy (WORKSPACE_CREATION=admin) before creating.
  await assertWorkspaceCreationAllowed(url, token)
  const c = await accountClient(url, token)
  const result = await c.createWorkspace(workspaceName)
  if (!result.token) {
    throw new CliError(ExitCode.Server, 'createWorkspace succeeded but no token returned')
  }
  await setCachedWorkspaceToken(url, email, workspaceName, {
    token: result.token,
    workspaceId: result.workspace ?? '',
    role: String(result.role ?? 'OWNER'),
    endpoint: result.endpoint,
  })
  return {
    workspaceUrl: workspaceName,
    workspaceId: result.workspace ?? '',
    role: String(result.role ?? 'OWNER'),
    endpoint: result.endpoint,
    token: result.token,
  }
}

export async function listWorkspaces(url: string, token: string) {
  const c = await accountClient(url, token)
  return await c.getUserWorkspaces()
}

export async function selectWorkspace(url: string, token: string, workspaceUrl: string) {
  const c = await accountClient(url, token)
  return await c.selectWorkspace(workspaceUrl)
}

export interface ConnectArgs {
  url?: string
  workspace?: string
  email?: string
  password?: string
  token?: string
}

export async function connectPlatform(opts: ConnectArgs): Promise<PlatformClient> {
  const env = readEnv()
  const url = requireUrl(opts.url ?? env.url)
  const workspace = opts.workspace ?? env.workspace
  const email = opts.email ?? env.email
  const password = opts.password ?? env.password
  let token = opts.token ?? env.token
  let resolvedEmail = email

  if (!workspace) {
    throw new CliError(
      ExitCode.Validation,
      'workspace required: pass --workspace, set HULY_WORKSPACE, or run `huly workspace use <name>`',
    )
  }

  if (!token && email && password) {
    const loginResult = await loginAndCache(url, email, password)
    token = loginResult.token
  }

  if (!token) {
    if (email) {
      const cached = await getCachedCreds(url, email)
      if (cached) {
        token = cached.accountToken
        resolvedEmail = email
      }
    }
    if (!token) {
      const cached = await findAnyCachedToken(url)
      if (cached) {
        token = cached.token
        resolvedEmail = cached.email
      }
    }
    if (!token) {
      throw new CliError(
        ExitCode.Auth,
        'auth required: set HULY_EMAIL/HULY_PASSWORD, HULY_TOKEN, or run `huly login`',
      )
    }
  }

  const connectOpts: ConnectOptions = token
    ? { token, workspace, socketFactory: socketFactory() }
    : { email: email!, password: password!, workspace, socketFactory: socketFactory() }

  const client = await connect(url, connectOpts)

  if (resolvedEmail && token) {
    try {
      const wsLogin = await selectWorkspace(url, token, workspace)
      await setCachedWorkspaceToken(url, resolvedEmail, wsLogin.workspaceUrl ?? workspace, {
        token: wsLogin.token,
        role: wsLogin.role,
        endpoint: wsLogin.endpoint,
        workspaceId: wsLogin.workspace,
      })
    } catch {
      // best-effort caching
    }
  }

  return client
}

export async function resolveToken(opts: {
  url?: string
  token?: string
  email?: string
  password?: string
}): Promise<string> {
  const env = readEnv()
  const token = opts.token ?? env.token
  if (token) return token
  const url = requireUrl(opts.url ?? env.url)
  const email = opts.email ?? env.email
  const password = opts.password ?? env.password
  // Prefer cached credentials over re-authenticating. Re-login would clobber
  // any cached workspace tokens.
  if (email) {
    const cached = await getCachedCreds(url, email)
    if (cached) return cached.accountToken
  }
  if (email && password) {
    const r = await loginAndCache(url, email, password)
    return r.token
  }
  const any = await findAnyCachedToken(url)
  if (any) return any.token
  throw new CliError(
    ExitCode.Auth,
    'auth required: set HULY_EMAIL/HULY_PASSWORD, HULY_TOKEN, or run `huly login`',
  )
}
