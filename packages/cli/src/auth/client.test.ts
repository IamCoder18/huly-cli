import { describe, expect, it, vi } from 'vitest'
import {
  resolveToken,
  getLoginCapabilities,
  assertSignUpEnabled,
  assertWorkspaceCreationAllowed,
} from './client.js'
import { ExitCode } from '../output/errors.js'

vi.mock('./env.js', () => ({
  readEnv: () => ({ url: 'https://host', token: 'env-token' }),
  requireUrl: (u: string) => u,
  insecureTLS: () => false,
}))
vi.mock('./cache.js', () => ({ getCachedCreds: vi.fn(), findAnyCachedToken: vi.fn() }))

const mockCaps = vi.hoisted(() => vi.fn(async () => ({})))
vi.mock('@hcengineering/account-client', () => ({
  // auth/client.ts default-imports + destructures (vendored CJS interop);
  // the named export is provided too for any named-import path.
  default: { getClient: () => ({ getLoginCapabilities: mockCaps }) },
  getClient: () => ({ getLoginCapabilities: mockCaps }),
}))
globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => ({}) })) as never

describe('auth client', () => {
  it('prefers explicit token, then environment token', async () => {
    await expect(resolveToken({ url: 'https://host', token: 'explicit' })).resolves.toBe('explicit')
    await expect(resolveToken({ url: 'https://host' })).resolves.toBe('env-token')
  })
})

describe('login capabilities preflight', () => {
  it('passes capabilities through from the typed AccountClient method', async () => {
    mockCaps.mockResolvedValueOnce({
      signUpEnabled: false,
      guestLoginAvailable: false,
      otpLoginEnabled: true,
      workspaceCreationAllowed: false,
    })
    await expect(getLoginCapabilities('https://host')).resolves.toMatchObject({
      signUpEnabled: false,
      workspaceCreationAllowed: false,
    })
    expect(mockCaps).toHaveBeenCalledWith()
  })

  it('assertSignUpEnabled throws Auth when sign-up is disabled', async () => {
    mockCaps.mockResolvedValueOnce({ signUpEnabled: false })
    await expect(assertSignUpEnabled('https://host')).rejects.toMatchObject({ code: ExitCode.Auth })
  })

  it('assertWorkspaceCreationAllowed throws Auth when creation is admin-only', async () => {
    mockCaps.mockResolvedValueOnce({ workspaceCreationAllowed: false })
    await expect(assertWorkspaceCreationAllowed('https://host', 'tok')).rejects.toMatchObject({
      code: ExitCode.Auth,
    })
  })

  it('returns undefined (no preflight) when the RPC fails', async () => {
    mockCaps.mockRejectedValueOnce(new Error('method not found'))
    await expect(getLoginCapabilities('https://host')).resolves.toBeUndefined()
    mockCaps.mockRejectedValueOnce(new Error('method not found'))
    await expect(assertSignUpEnabled('https://host')).resolves.toBeUndefined()
  })
})
