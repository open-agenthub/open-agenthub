// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from 'vitest'

const provider = vi.hoisted(() => ({ signinRedirect: vi.fn() }))
vi.mock('oidc-client-ts', () => ({
  WebStorageStateStore: class {},
  UserManager: class {
    events = { addUserLoaded() {}, addUserSignedOut() {}, addSilentRenewError() {} }
    getUser = async () => null
    signinRedirect = provider.signinRedirect
  }
}))
let auth
beforeEach(async () => {
  vi.resetModules()
  provider.signinRedirect.mockReset()
  vi.stubGlobal('fetch', async () => ({ json: async () => ({ authMode: 'oidc', authority: 'https://login.example.com', clientId: 'hub' }) }))
  const module = await import('./auth.js')
  await module.initAuth()
  auth = module.auth
})

it('several refusals leave the page once, and the person can still start the sign-in', () => {
  provider.signinRedirect.mockReturnValue(new Promise(() => {}))
  for (let i = 0; i < 5; i++) auth.signInAgain()
  expect(provider.signinRedirect).toHaveBeenCalledTimes(1)
  auth.login()
  expect(provider.signinRedirect).toHaveBeenCalledTimes(2)
})

it('tries again after the provider could not be reached', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  provider.signinRedirect.mockRejectedValueOnce(new Error('offline')).mockReturnValue(new Promise(() => {}))
  auth.signInAgain()
  await new Promise(resolve => setTimeout(resolve))
  auth.signInAgain()
  auth.signInAgain()
  expect(provider.signinRedirect).toHaveBeenCalledTimes(2)
  log.mockRestore()
})
