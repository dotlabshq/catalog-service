/**
 * Workspace ADR 0013 D6 (catalog-service, stage 1): a service calling as itself
 * may do an action only where `CATALOG_ACTIONS[action].services` names it,
 * decided here with no question to org-service. Nothing calls catalog with its
 * own service token today, so no action names one: every service call is
 * allowed and logged (`service_call_not_listed`), and `ENFORCE_SERVICE_ACTIONS=1`
 * refuses it. People are untouched.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { bootTestFoldBase, fakeOrgService, makeServiceToken, makeTestApp, makeToken, newOrgId, type TestFoldBase } from './setup.js'
import { CATALOG_ACTIONS } from '../lib/org.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
let fb: TestFoldBase
let app: App
let orgId: string
let restore: ReturnType<typeof fakeOrgService>
let warn: MockInstance
const saved = { enforce: process.env['ENFORCE_SERVICE_ACTIONS'], callers: process.env['SERVICE_CALLERS'] }

const as = (sub: string) => ({ token: makeServiceToken(sub) })
const notListed = () => warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('service_call_not_listed')).map((l) => JSON.parse(l) as Record<string, unknown>)
const count = async () => ((await (await app.get('/api/catalog', { token: makeToken() })).json()) as { products: unknown[] }).products.length

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  delete process.env['ENFORCE_SERVICE_ACTIONS']; delete process.env['SERVICE_CALLERS']
  orgId = newOrgId(); app = await makeTestApp(fb, orgId)
  restore = fakeOrgService({ [orgId]: 'owner' })
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  restore(); warn.mockRestore()
  for (const [k, v] of [['ENFORCE_SERVICE_ACTIONS', saved.enforce], ['SERVICE_CALLERS', saved.callers]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v
  }
})

describe('the manifest names who may call each action as themselves', () => {
  it('nobody: no action has a `services` list', () => {
    expect(Object.values(CATALOG_ACTIONS).map((a) => (a as { services?: unknown }).services)).toEqual([undefined, undefined, undefined])
  })
})

describe('stage 1 (no ENFORCE_SERVICE_ACTIONS): a service call is allowed, and logged', () => {
  it('each call names the caller, the action and the route; org-service is not asked about it', async () => {
    const made = await app.post('/api/catalog', { name: 'Widget' }, as('stripe'))
    expect(made.status).toBe(201)
    const id = ((await made.json()) as { product: { id: string } }).product.id
    expect((await app.get(`/api/catalog/${id}`, as('stripe-service'))).status).toBe(200)
    process.env['SERVICE_CALLERS'] = 'product:driptab'
    expect((await app.del(`/api/catalog/${id}`, as('driptab'))).status).toBe(204)
    expect(notListed()).toEqual([
      { level: 'warn', event: 'service_call_not_listed', service: 'catalog', caller: 'stripe', action: 'product.write', route: 'POST /api/catalog', org_id: orgId, enforced: false },
      { level: 'warn', event: 'service_call_not_listed', service: 'catalog', caller: 'stripe-service', action: 'product.read', route: `GET /api/catalog/${id}`, org_id: orgId, enforced: false },
      { level: 'warn', event: 'service_call_not_listed', service: 'catalog', caller: 'driptab', action: 'product.archive', route: `DELETE /api/catalog/${id}`, org_id: orgId, enforced: false },
    ])
    expect(restore.calls.permissions).toBe(0)
  })

  it('people are untouched: asked of org-service as before, never logged', async () => {
    expect((await app.get('/api/catalog', { token: makeToken('u-1') })).status).toBe(200)
    expect(restore.calls.permissions).toBe(1)
    expect(notListed()).toEqual([])
  })
})

describe('ENFORCE_SERVICE_ACTIONS=1: every service call is 403 service_not_allowed, and nothing is written', () => {
  beforeEach(() => { process.env['ENFORCE_SERVICE_ACTIONS'] = '1' })

  it('a read, a write and an archive are refused; a person still reads and writes', async () => {
    const refused = await app.post('/api/catalog', { name: 'Not written' }, as('stripe'))
    expect(refused.status).toBe(403)
    expect(await refused.json()).toEqual({ error: 'forbidden', reason: 'service_not_allowed', permission: 'product.write', message: 'This service may not call product.write as itself' })
    expect((await app.get('/api/catalog', as('stripe'))).status).toBe(403)
    const mine = await app.post('/api/catalog', { name: 'Mine' }, { token: makeToken('u-1') })
    expect(mine.status).toBe(201)
    const id = ((await mine.json()) as { product: { id: string } }).product.id
    expect((await app.del(`/api/catalog/${id}`, as('billing'))).status).toBe(403)
    expect(await count()).toBe(1)
    expect(notListed().map((l) => [l['caller'], l['action'], l['enforced']])).toEqual([
      ['stripe', 'product.write', true], ['stripe', 'product.read', true], ['billing', 'product.archive', true],
    ])
  })
})
