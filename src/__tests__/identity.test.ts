/**
 * catalog-service's own identity (ADR 0013 step 3): it registers its actions
 * with org-service on a token auth-service issued to it, for its client secret
 * or, with `SERVICE_PRIVATE_KEY`, for a signed assertion. No shared secret is
 * read; without a credential it does not register, and says so.
 */
import { describe, expect, it, vi } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import { parseJwtPayload } from '@baseworks/auth/jwt'
import { realm } from './setup.js'
import { CATALOG_ACTIONS, orgAccess, registerWithOrg } from '../lib/org.js'

describe('the service registers its own actions', () => {
  type Seen = { url: string; auth: string; body: Record<string, any> }
  /** auth-service's `/service-token` (answering with a realm token for `catalog`) and org-service's register route. */
  const authAndOrg = (seen: Seen[], registerStatus = 201) => (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    seen.push({ url, auth: String(new Headers(init?.headers).get('authorization') ?? ''), body: JSON.parse(String(init?.body)) })
    const json = (b: unknown, status: number) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } })
    if (url.endsWith('/service-token')) return json({ token: realm.sign({ sub: 'catalog', type: 'service' }, 300), expires_in: 300 }, 200)
    return json(registerStatus === 201 ? { app: { name: 'catalog' } } : { error: 'forbidden' }, registerStatus)
  }) as typeof fetch

  it('posts its manifest to /_/apps/register as the service catalog, with a token auth issued for its client secret', async () => {
    const seen: Seen[] = []
    const access = orgAccess('http://org.test/api', { AUTH_URL: 'http://auth.test/api', CATALOG_SERVICE_CLIENT_SECRET: 'catalog-secret' }, authAndOrg(seen))
    expect(access.tokens?.method).toBe('client_secret')
    expect(await registerWithOrg(access, { attempts: 1, log: () => {} })).toBe(true)
    expect(seen.map((s) => s.url)).toEqual(['http://auth.test/api/service-token', 'http://org.test/_/apps/register'])
    expect(seen[0]!.body).toEqual({ client_id: 'catalog', client_secret: 'catalog-secret', expires_in: 300 })
    expect(parseJwtPayload(seen[1]!.auth.replace(/^Bearer /, ''))).toMatchObject({ sub: 'catalog', type: 'service' })
    expect(seen[1]!.body['name']).toBe('catalog')
    expect(seen[1]!.body['actions']).toEqual(CATALOG_ACTIONS)
  })

  it('with SERVICE_PRIVATE_KEY it proves itself with a signed assertion and never sends the secret', async () => {
    const seen: Seen[] = []
    const key = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
    const access = orgAccess('http://org.test', { AUTH_URL: 'http://auth.test/api', AUTH_ISSUER: 'https://auth.test', SERVICE_PRIVATE_KEY: key, CATALOG_SERVICE_CLIENT_SECRET: 'catalog-secret', CATALOG_SERVICE_CLIENT_ID: 'catalog-prod' }, authAndOrg(seen))
    expect(access.tokens?.method).toBe('private_key_jwt')
    expect(await registerWithOrg(access, { attempts: 1, log: () => {} })).toBe(true)
    const asked = seen[0]!.body
    expect(asked['client_secret']).toBeUndefined()
    expect(JSON.stringify(seen)).not.toContain('catalog-secret')
    expect(asked).toMatchObject({ client_id: 'catalog-prod', client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer' })
    expect(parseJwtPayload(asked['client_assertion'])).toMatchObject({ iss: 'catalog-prod', sub: 'catalog-prod', aud: 'https://auth.test' })
  })

  it('without an identity (no credential, or no AUTH_URL) it does not register, and says so; JWT_SECRET is not read', async () => {
    const seen: Seen[] = []
    for (const env of [{ JWT_SECRET: 'test-secret-32-chars-long-enough!', AUTH_URL: 'http://auth.test/api' }, { CATALOG_SERVICE_CLIENT_SECRET: 's' }]) {
      const access = orgAccess('http://org.test', env, authAndOrg(seen))
      expect(access.tokens).toBeNull()
      expect(await access.ownToken()).toBeNull()
      const log = vi.fn()
      expect(await registerWithOrg(access, { attempts: 1, log })).toBe(false)
      expect(log.mock.calls[0]![0]).toMatch(/no service identity/)
    }
    expect(seen).toEqual([])
  })

  it('a refusal is reported, never thrown', async () => {
    const access = orgAccess('http://org.test', { AUTH_URL: 'http://auth.test/api', CATALOG_SERVICE_CLIENT_SECRET: 's' }, authAndOrg([], 403))
    expect(await registerWithOrg(access, { attempts: 1, log: () => {} })).toBe(false)
  })
})
