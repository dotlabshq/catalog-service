/**
 * The realm, end to end, in one process, for catalog-service (workspace ADR 0004).
 *
 * ONE foldbase binary, and four real services built in-process: auth, iam, org
 * and catalog. A `fetch` router sends each service's base URL to its app, so
 * they call each other the way they do on a network: catalog → org, iam →
 * org, org → iam, auth → iam, and every service → auth's JWKS and
 * `/exchange-key`. The realm is ES256-only (no shared secret exists), with
 * service clients in AUTH_SERVICE_CLIENTS. Everything is generated here: no
 * `.env*` file is read, no running service or dev data is touched.
 *
 * foldbase too has no secret (workspace ADR 0013, catalog's step 3): the Go
 * binary (0.6.0) verifies tokens through auth-service's JWKS only
 * (`FOLDBASE_REQUIRE_JWKS=1`), and auth-service is also served on a real local
 * port so foldbase can fetch it. catalog is given no `FOLDBASE_TOKEN`: its
 * foldbase client is built by its own `catalogFoldbase()` and asks auth for a
 * token for audience `foldbase` with its client secret (scenarios 1–9) and, in
 * a second catalog, with a key pair (`AUTH_SERVICE_KEYS` +
 * `SERVICE_PRIVATE_KEY`, scenario 10). Scenario 11 shows foldbase refusing a
 * realm-audience token and an HS256 one; scenario 12 the service callers (D6)
 * with real service tokens. The other services' foldbase clients use the
 * test's own client (`e2e-services`), also through auth.
 *
 * What is NOT driven: a browser sign-in. A person "signs in" by auth-service
 * being told the identity the way it tells iam after an OIDC callback (iam
 * `/_/sync`, with a REAL service token from auth's `/api/service-token`), and
 * the session token is minted by auth-service's own mint function (the one its
 * callback uses). From there every step is a real HTTP route.
 *
 * The caches are off (role cache, permission cache, exchange memory) except
 * where a scenario is about one.
 *
 * The scenarios run in order and share the world they build.
 */
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { serve, type ServerType } from '@hono/node-server'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { FoldBase } from '../../../../foldbase/clients/ts/dist/index.js'
// @ts-expect-error — plain ESM helper, no types
import { bootServer } from '../../../../foldbase/conformance/harness.mjs'
import { loadSigningKey, mint } from '@baseworks/auth/identity'
import { parseJwtPayload } from '@baseworks/auth/jwt'
import { hs256 } from '@baseworks/auth/testing'
import { serviceToken } from '@baseworks/auth/service-token'
import { resetAuthExchange, resetAuthVerifier } from '@baseworks/auth/hono'
import { createApp as createAuth } from '../../../../auth-service/src/app.js'
import { mintIdentityToken } from '../../../../auth-service/src/lib/mint.js'
import { resetRealm } from '../../../../auth-service/src/lib/realm.js'
import { createApp as createIam, registerDefinitions as iamDefinitions } from '../../../../iam-service/src/app.js'
import { orgAccess as iamOrgAccess, registerWithOrg as iamRegister } from '../../../../iam-service/src/lib/org.js'
import { createApp as createOrg, registerDefinitions as orgDefinitions } from '../../../../org-service/src/app.js'
import { createApp as createCatalog, registerDefinitions as catalogDefinitions } from '../../app.js'
import { orgAccess as catalogOrgAccess } from '../../lib/org.js'
import { catalogFoldbase, registerDefinitionsWithRetry } from '../../lib/foldbase.js'
import { readiness } from '../../lib/ready.js'

const here = dirname(fileURLToPath(import.meta.url))
const ISSUER = 'https://auth.e2e.test'
const AUDIENCE = 'e2e-realm'
const CLIENT_SECRETS = { 'auth-service': 's0-' + randomBytes(8).toString('hex'), catalog: 's1-' + randomBytes(8).toString('hex'), iam: 's2-' + randomBytes(8).toString('hex'), e2eapp: 's3-' + randomBytes(8).toString('hex'), stripe: 's5-' + randomBytes(8).toString('hex'), 'e2e-services': 's6-' + randomBytes(8).toString('hex') }
/** catalog's key pair (method B): the private half for its environment, the public half for auth's `AUTH_SERVICE_KEYS`. */
const CATALOG_KEY = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const CATALOG_PRIVATE_PEM = CATALOG_KEY.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
const CATALOG_PUBLIC_B64 = Buffer.from(createPublicKey(CATALOG_KEY.privateKey).export({ type: 'spki', format: 'pem' }) as string).toString('base64')

class Kv {
  private m = new Map<string, string>()
  async get(k: string) { return this.m.get(k) ?? null }
  async set(k: string, v: string) { this.m.set(k, v); return this }
  async del(k: string) { this.m.delete(k); return this }
}

// ── the world ─────────────────────────────────────────────────────────────────

type Seen = { host: string; method: string; path: string; authorization: string; body: string }
const traffic: Seen[] = []
/** Authorization headers carrying an API token that a service sent ONTO another service (never the first hop). */
const bwtOnward: Seen[] = []
/** Every request to auth's `/service-token`, never cleared: who asked for which audience, proving itself how. */
const serviceTokenAsks: Array<Record<string, unknown>> = []
let inFlight = 0
const savedEnv = { ...process.env }
const realFetch = globalThis.fetch

let fbStop: () => Promise<void>
let fbBase = ''
let fbLog: () => string = () => ''
let authServer: ServerType | undefined
let authPort = 0
/** The test's own foldbase token source: client `e2e-services`, audience `foldbase`, asked of auth. */
let testFbToken: () => Promise<string>
/** What catalog's own foldbase wiring said, per catalog instance. */
const catFbLog: Record<string, string[]> = { secret: [], key: [] }
let catFbMode: Record<string, string> = {}
let readyBefore = true
let readyRegistered = false
let apps: Record<string, { fetch: (r: Request) => Response | Promise<Response> }>
const rawFor = (tenant: string) => new FoldBase({ baseUrl: fbBase, token: testFbToken, tenant }).withAuth({ uid: 'e2e', role: 'admin' })

const router = (async (input: string | URL | Request, init?: RequestInit) => {
  const req = new Request(input as never, init)
  const host = new URL(req.url).hostname
  const app = apps?.[host]
  if (!app) return realFetch(input as never, init)
  const body = ['GET', 'HEAD'].includes(req.method) ? '' : await req.clone().text()
  const seen = { host, method: req.method, path: new URL(req.url).pathname, authorization: req.headers.get('authorization') ?? '', body }
  traffic.push(seen)
  if (host === 'auth.test' && seen.path === '/api/service-token') serviceTokenAsks.push(JSON.parse(body || '{}'))
  // the first hop of a test's request is the outermost router call; anything inside it is one service calling another
  if (inFlight > 0 && seen.authorization.startsWith('Bearer bwt_')) bwtOnward.push(seen)
  inFlight++
  try { return await app.fetch(req) } finally { inFlight-- }
}) as typeof fetch

interface Res { status: number; body: Record<string, any>; text: string }
async function call(host: string, method: string, path: string, o: { token?: string; body?: unknown; org?: string } = {}): Promise<Res> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (o.token) headers['authorization'] = `Bearer ${o.token}`
  if (o.org) headers['x-org-id'] = o.org
  const res = await router(`http://${host}${path}`, { method, headers, ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }) })
  const text = await res.text()
  let body: Record<string, any> = {}
  try { body = JSON.parse(text) } catch { /* not json */ }
  return { status: res.status, body, text }
}
const auth = (m: string, p: string, o?: Parameters<typeof call>[3]) => call('auth.test', m, `/api${p}`, o)
const iam = (m: string, p: string, o?: Parameters<typeof call>[3]) => call('iam.test', m, `/api${p}`, o)
const org = (m: string, p: string, o?: Parameters<typeof call>[3]) => call('org.test', m, `/api${p}`, o)
const cat = (m: string, p: string, o?: Parameters<typeof call>[3]) => call('catalog.test', m, `/api${p}`, o)
/** The second catalog: the same code, its credential a key pair. */
const catKey = (m: string, p: string, o?: Parameters<typeof call>[3]) => call('catalog-key.test', m, `/api${p}`, o)

const decode = (jwt: string) => parseJwtPayload(jwt) as Record<string, any>
const bearerOf = (s: Seen) => s.authorization.replace(/^Bearer /, '')
async function eventually<T>(fn: () => Promise<T | false | undefined | null>, ms = 5000): Promise<T> {
  const until = Date.now() + ms
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > until) throw new Error('eventually: gave up'); await new Promise((r) => setTimeout(r, 25)) }
}

interface Person { id: string; handle: string; email: string; session: string }
async function signIn(name: string): Promise<Person> {
  // What auth-service does after an OIDC callback: tell iam who this is, as itself.
  const svc = await auth('POST', '/service-token', { body: { client_id: 'auth-service', client_secret: CLIENT_SECRETS['auth-service'] } })
  expect(svc.status).toBe(200)
  const synced = await call('iam.test', 'POST', '/_/sync', { token: svc.body['token'], body: { subject: `sub-${name}`, issuer: 'https://idp.e2e.test', email: `${name}@e2e.test`, name } })
  expect(synced.status).toBe(200)
  const id = synced.body['user'].id as string
  const session = (await mintIdentityToken({ sub: id, type: 'human', expires_in_seconds: 3600 }))!
  const me = await iam('GET', '/me', { token: session })
  return { id, handle: me.body['user'].handle, email: `${name}@e2e.test`, session }
}

const P = {} as Record<'ada' | 'bob' | 'carol' | 'dan' | 'eve', Person>
let A = { id: '', slug: 'acme', short_id: '' }
let B = { id: '', slug: 'globex', short_id: '' }

beforeAll(async () => {
  // The realm: an ES256 key made here, a realm with no shared secret.
  const pemKey = () => generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
  Object.assign(process.env, {
    AUTH_SIGNING_KEY: Buffer.from(pemKey()).toString('base64'),
    AUTH_ISSUER: ISSUER, AUTH_AUDIENCE: AUDIENCE, APP_PUBLIC_URL: ISSUER,
    AUTH_SERVICE_CLIENTS: Object.entries(CLIENT_SECRETS).map(([k, v]) => `${k}:${v}`).join(','),
    // catalog may also prove itself with a key (method B); catalog and the test's client may ask for foldbase tokens
    AUTH_SERVICE_KEYS: `catalog=${CATALOG_PUBLIC_B64}`,
    AUTH_SERVICE_AUDIENCES: 'foldbase=catalog,e2e-services',
    AUTH_JWKS_URI: 'http://auth.test/api/.well-known/jwks.json', AUTH_URL: 'http://auth.test/api',
    IAM_SERVICE_URL: 'http://iam.test', ORG_SERVICE_URL: 'http://org.test',
    ORG_ROLE_CACHE_SECONDS: '0', CATALOG_PERMISSION_CACHE_SECONDS: '0', AUTH_EXCHANGE_CACHE: 'off',
    IAM_VERIFY_CALLERS: 'auth-service', CATALOG_SERVICE_CLIENT_SECRET: CLIENT_SECRETS.catalog, IAM_SERVICE_CLIENT_SECRET: CLIENT_SECRETS.iam,
  })
  delete process.env['JWT_SECRET']
  for (const k of ['FOLDBASE_TOKEN', 'BASEWORKS_TOKEN', 'FOLDBASE_JWT_SECRET', 'SERVICE_PRIVATE_KEY', 'ENFORCE_SERVICE_ACTIONS', 'SERVICE_CALLERS']) delete process.env[k]
  delete process.env['IAM_ORG_TOKEN_ISSUERS']
  delete process.env['ORG_MEMBERSHIP_WRITERS']
  resetRealm(); resetAuthVerifier(); resetAuthExchange()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.stubGlobal('fetch', router)

  // auth-service, the real one, also on a real port: foldbase (a Go process) fetches its JWKS from there.
  const authApp = createAuth({ kv: new Kv() as never })
  authServer = await new Promise<ServerType>((ok) => { const s = serve({ fetch: authApp.fetch, port: 0, hostname: '127.0.0.1' }, () => ok(s)) })
  authPort = (authServer.address() as AddressInfo).port
  // auth answers first: the other services ask it for their foldbase tokens while they boot
  apps = { 'auth.test': authApp }

  // foldbase 0.6.0 with no secret at all: ES256 through auth's JWKS, HS256 refused.
  const es = await bootServer({ cmd: './bin/foldbase', dir: resolve(here, '../../../../foldbase/go'), env: {
    FOLDBASE_AUTH: 'service-jwt',
    FOLDBASE_JWKS_URI: `http://127.0.0.1:${authPort}/api/.well-known/jwks.json`,
    FOLDBASE_JWT_ISSUER: ISSUER,
    FOLDBASE_REQUIRE_JWKS: '1',
    FOLDBASE_JWT_SECRET: '', JWT_SECRET: '',
  } })
  fbBase = es.base; fbStop = es.stop; fbLog = es.log
  testFbToken = serviceToken({ auth_url: 'http://auth.test/api', client_id: 'e2e-services', client_secret: CLIENT_SECRETS['e2e-services'], audience: 'foldbase', fetch: router })
  const fbFor = (tenant: string) => new FoldBase({ baseUrl: fbBase, token: testFbToken, tenant })

  const iamFb = fbFor('iam'); await iamDefinitions(iamFb)
  const orgFb = fbFor('org'); await orgDefinitions(orgFb)

  // catalog, wired as index.ts wires it: no FOLDBASE_TOKEN, so its foldbase token comes from auth on its own credential.
  const catEnv = { ...process.env, FOLDBASE_SERVICE_URL: fbBase }
  const catOrg = catalogOrgAccess('http://org.test', catEnv, router)
  const catFb = catalogFoldbase(catOrg.tokens, catEnv, (l) => catFbLog['secret']!.push(l))
  await catalogDefinitions(catFb.fb)
  // the second catalog: the same, with SERVICE_PRIVATE_KEY (its secret stays set, and is not used)
  const catKeyEnv = { ...catEnv, SERVICE_PRIVATE_KEY: Buffer.from(CATALOG_PRIVATE_PEM).toString('base64') }
  const catKeyOrg = catalogOrgAccess('http://org.test', catKeyEnv, router)
  const catKeyFb = catalogFoldbase(catKeyOrg.tokens, catKeyEnv, (l) => catFbLog['key']!.push(l))
  catFbMode = { secret: catFb.mode, key: catKeyFb.mode }
  // as index.ts boots: not ready until the projections are registered through the JWKS-only foldbase
  const catKeyReady = readiness({ service: 'catalog-service', waiting_for: 'its projections are not registered with foldbase yet' })
  readyBefore = catKeyReady.ready
  readyRegistered = await registerDefinitionsWithRetry(catKeyFb.fb, { ready: catKeyReady, attempts: 3, delay_ms: 50, log: () => {} })

  const iamOrg = iamOrgAccess(process.env, router)!
  apps = {
    'auth.test': authApp,
    'iam.test': createIam(iamFb, { org: iamOrg }),
    'org.test': createOrg(orgFb),
    'catalog.test': createCatalog(catFb.fb, 'http://org.test', { org: catOrg }),
    'catalog-key.test': createCatalog(catKeyFb.fb, 'http://org.test', { org: catKeyOrg, ready: catKeyReady }),
  }
  ;(globalThis as Record<string, unknown>)['__e2e'] = { iamOrg, catOrg, catKeyOrg }
}, 60_000)

afterAll(async () => {
  vi.unstubAllGlobals(); vi.restoreAllMocks()
  process.env = { ...savedEnv }
  resetRealm(); resetAuthVerifier(); resetAuthExchange()
  await fbStop?.()
  await new Promise<void>((r) => (authServer ? authServer.close(() => r()) : r()))
})

type CatOrg = { register(): Promise<void>; tokens: { (aud?: string): Promise<string>; for(aud?: string): () => Promise<string>; method: string } | null }
const handlers = () => (globalThis as Record<string, any>)['__e2e'] as { iamOrg: { register(): Promise<void> }; catOrg: CatOrg; catKeyOrg: CatOrg }

const stored = async (tenant: string) => (await rawFor(tenant).query('products', {})).rows as Array<Record<string, any>>
const streamOf = async (tenant: string, id: string) => (await rawFor(tenant).readStream(id)) as unknown as Array<{ type: string; actor?: string; metadata?: { audit?: Record<string, any> } }>

// ── 1 ─────────────────────────────────────────────────────────────────────────

describe('1. boot: a member is refused until catalog has registered its actions', () => {
  it('refused before, allowed after, and the manifest names the product actions', async () => {
    for (const n of ['ada', 'bob', 'carol', 'dan', 'eve'] as const) P[n] = await signIn(n)
    const a = await org('POST', '/orgs', { token: P.ada.session, body: { name: 'Acme', slug: 'acme' } })
    expect(a.status).toBe(201)
    A = { id: a.body['org'].id, slug: 'acme', short_id: a.body['org'].short_id }
    const b = await org('POST', '/orgs', { token: P.eve.session, body: { name: 'Globex', slug: 'globex' } })
    B = { id: b.body['org'].id, slug: 'globex', short_id: b.body['org'].short_id }
    for (const [who, role] of [['bob', 'member'], ['carol', 'viewer'], ['dan', 'admin']] as const) {
      expect((await org('POST', '/orgs/acme/members', { token: P.ada.session, body: { user_id: P[who].id, role } })).status).toBe(201)
    }
    expect((await org('POST', '/orgs/globex/members', { token: P.eve.session, body: { user_id: P.bob.id, role: 'member' } })).status).toBe(201)

    // before: org-service knows no `catalog` app, so nothing is allowed
    const before = await cat('GET', '/catalog', { token: P.bob.session, org: 'acme' })
    expect(before.status).toBe(403)
    expect(before.body).toMatchObject({ error: 'forbidden', permission: 'product.read' })
    expect((await cat('GET', '/catalog', { token: P.ada.session, org: 'acme' })).status).toBe(403)

    // catalog registers as itself, with a service token auth-service issued to it
    await handlers().catOrg.register()
    // iam registers its own actions too (organization keys are made under one of them)
    await handlers().iamOrg.register()
    const registered = (await org('GET', '/apps', { token: P.ada.session })).body['apps'] as Array<{ name: string; actions?: Record<string, unknown> }>
    expect(registered.map((x) => x.name)).toContain('catalog')
    const after = await cat('GET', '/catalog', { token: P.bob.session, org: 'acme' })
    expect(after.status).toBe(200)
    expect(after.body).toMatchObject({ products: [] })
    expect((await rawFor('org').readAll({ limit: 10_000 })).some((e) => e.type === 'AppRegistered' && e.actor === 'service:catalog')).toBe(true)
  })
})

// ── 2 ─────────────────────────────────────────────────────────────────────────

describe('2. a person\'s session: writes, is on the record, and another organization sees none of it', () => {
  it('creates a product by slug, finds it by id, short id and sku, and what was stored says who', async () => {
    const made = await cat('POST', '/catalog', { token: P.ada.session, org: 'acme', body: { name: 'Managed Postgres', sku: 'PG-1', price_cents: 4900, currency: 'EUR' } })
    expect(made.status).toBe(201)
    const product = made.body['product']
    expect(product).toMatchObject({ name: 'Managed Postgres', sku: 'PG-1', price_cents: 4900 })
    expect(Object.keys(product).filter((k) => /[A-Z]/.test(k))).toEqual([])

    for (const ref of [product.id, product.short_id, 'PG-1']) {
      expect((await cat('GET', `/catalog/${ref}`, { token: P.bob.session, org: A.id })).body['product'].id, ref).toBe(product.id)
    }
    // eve is in the other organization: not a member of acme, and sees none of its products in her own
    expect((await cat('GET', '/catalog', { token: P.eve.session, org: 'acme' })).status).toBe(403)
    expect((await cat('GET', '/catalog', { token: P.eve.session, org: 'globex' })).body['products']).toEqual([])
    expect(await stored(A.id)).toHaveLength(1)
    expect(await stored(B.id)).toHaveLength(0)

    const ev = (await streamOf(A.id, product.id))[0]!
    expect(ev.actor).toBe(`user:${P.ada.id}`)
    expect(ev.metadata?.audit).toMatchObject({ kind: 'human', actor: `user:${P.ada.id}`, via: 'session', org_id: A.id, client: 'api' })
  })
})

// ── 3 ─────────────────────────────────────────────────────────────────────────

let roToken = { secret: '', id: '' }
describe('3. a read-only personal API token', () => {
  it('reads, is refused every write (permission named), and nothing is stored', async () => {
    const issued = await iam('POST', '/tokens', { token: P.bob.session, body: { name: 'ro', type: 'user', scopes: ['read'] } })
    expect(issued.status).toBe(201)
    roToken = { secret: issued.body['secret'], id: issued.body['token'].id }
    expect(roToken.secret).toMatch(/^bwt_/)

    const read = await cat('GET', '/catalog', { token: roToken.secret, org: 'acme' })
    expect(read.status).toBe(200)
    expect(read.body['products'].map((p: { name: string }) => p.name)).toEqual(['Managed Postgres'])

    const id = read.body['products'][0].id
    const w1 = await cat('POST', '/catalog', { token: roToken.secret, org: 'acme', body: { name: 'Nope' } })
    expect(w1.status).toBe(403)
    expect(w1.body).toMatchObject({ error: 'forbidden', permission: 'product.write' })
    expect((await cat('PATCH', `/catalog/${id}`, { token: roToken.secret, org: 'acme', body: { name: 'Nope' } })).status).toBe(403)
    const w3 = await cat('DELETE', `/catalog/${id}`, { token: roToken.secret, org: 'acme' })
    expect(w3.status).toBe(403)
    expect(w3.body).toMatchObject({ permission: 'product.archive' })

    expect((await stored(A.id)).map((r) => r['name'])).toEqual(['Managed Postgres'])
    expect((await streamOf(A.id, id)).map((e) => e.type)).toEqual(['ProductCreated'])
    // and the token still works afterwards: a refusal is not a revocation
    expect((await cat('GET', '/catalog', { token: roToken.secret, org: 'acme' })).status).toBe(200)
  })
})

// ── 4 ─────────────────────────────────────────────────────────────────────────

describe('4. a write personal API token', () => {
  it('writes a product as the person (via token), and no bwt_ travels past catalog', async () => {
    const issued = await iam('POST', '/tokens', { token: P.bob.session, body: { name: 'rw', type: 'user', scopes: ['read', 'write'] } })
    const rw = { secret: issued.body['secret'] as string, id: issued.body['token'].id as string }
    traffic.length = 0; bwtOnward.length = 0
    const made = await cat('POST', '/catalog', { token: rw.secret, org: 'acme', body: { name: 'Beta Plan', sku: 'BETA' } })
    expect(made.status).toBe(201)
    expect((await stored(A.id)).map((r) => r['name']).sort()).toEqual(['Beta Plan', 'Managed Postgres'])

    // catalog received the API token; it went to auth once to be exchanged…
    expect(traffic.find((t) => t.host === 'catalog.test')!.authorization).toBe(`Bearer ${rw.secret}`)
    const exchanges = traffic.filter((t) => t.host === 'auth.test' && t.path === '/api/exchange-key')
    expect(exchanges.length).toBeGreaterThanOrEqual(1)
    expect(JSON.parse(exchanges[0]!.body).token).toBe(rw.secret)
    // …and everything it sent on to org-service carried the realm token
    const toOrg = traffic.filter((t) => t.host === 'org.test')
    expect(toOrg.length).toBeGreaterThanOrEqual(2)
    for (const t of toOrg) {
      expect(t.authorization, `${t.method} ${t.path}`).not.toContain('bwt_')
      expect(t.authorization.split('.')).toHaveLength(3)
    }
    expect(decode(bearerOf(toOrg[0]!))).toMatchObject({ sub: P.bob.id, kind: 'human', via: 'token', credential_id: rw.id, access: ['read', 'write'], iss: ISSUER, aud: AUDIENCE })
    expect(bwtOnward).toEqual([])
    // the secret appears nowhere else on the wire than in the request to be exchanged
    const leaks = traffic.filter((t) => (t.authorization + t.body).includes(rw.secret) && !(t.host === 'catalog.test' || (t.host === 'auth.test' && t.path === '/api/exchange-key') || (t.host === 'iam.test' && t.path === '/_/tokens/verify')))
    expect(leaks).toEqual([])

    const ev = (await streamOf(A.id, made.body['product'].id))[0]!
    expect(ev.actor).toBe(`user:${P.bob.id}`)
    expect(ev.metadata?.audit).toMatchObject({ kind: 'human', via: 'token', credential_id: rw.id, org_id: A.id })
  })
})

// ── 5 ─────────────────────────────────────────────────────────────────────────

let agent = { id: '', actor: '', secret: '', tokenId: '' }
describe('5. an agent', () => {
  it('is made by the person, writes under its own name and the person\'s, and is bound to its organization', async () => {
    const created = await iam('POST', '/agents', { token: P.bob.session, body: { name: 'dev' } })
    expect(created.status).toBe(201)
    agent.id = created.body['agent'].id
    agent.actor = created.body['agent'].actor
    expect(agent.actor).toBe(`agent:dev@${P.bob.handle}`)
    const issued = await iam('POST', `/agents/${agent.id}/tokens`, { token: P.bob.session, body: { name: 'laptop', access: 'write', org_id: A.id } })
    expect(issued.status).toBe(201)
    agent.secret = issued.body['secret']; agent.tokenId = issued.body['token'].id

    bwtOnward.length = 0
    const made = await cat('POST', '/catalog', { token: agent.secret, org: 'acme', body: { name: 'Agent Plan' } })
    expect(made.status).toBe(201)
    expect(bwtOnward).toEqual([])
    const ev = (await streamOf(A.id, made.body['product'].id))[0]!
    expect(ev.actor).toBe(agent.actor)
    expect(ev.metadata?.audit).toMatchObject({ kind: 'agent', actor: agent.actor, actor_id: agent.id, on_behalf_of: `user:${P.bob.id}`, via: 'token', credential_id: agent.tokenId, org_id: A.id })

    // bob is also a member of globex, and his own session works there; the agent's token is bound to acme
    expect((await cat('GET', '/catalog', { token: P.bob.session, org: 'globex' })).status).toBe(200)
    for (const ref of [B.slug, B.id, B.short_id]) expect((await cat('GET', '/catalog', { token: agent.secret, org: ref })).status, ref).toBe(403)
    expect(await stored(B.id)).toHaveLength(0)
  })
})

// ── 6 ─────────────────────────────────────────────────────────────────────────

describe('6. an organization\'s key', () => {
  it('a read key reads and is refused a write; a write key writes as a machine; neither is anybody in another organization', async () => {
    const mk = async (access: 'read' | 'write') => {
      const made = await iam('POST', '/orgs/acme/keys', { token: P.dan.session, body: { name: `ci-${access}`, role: 'member', access } })
      expect(made.status).toBe(201)
      return { id: made.body['token'].id as string, secret: made.body['secret'] as string }
    }
    const r = await mk('read'), w = await mk('write')
    expect((await cat('GET', '/catalog', { token: r.secret, org: 'acme' })).status).toBe(200)
    const refused = await cat('POST', '/catalog', { token: r.secret, org: 'acme', body: { name: 'Machine Co' } })
    expect(refused.status).toBe(403)
    expect(refused.body).toMatchObject({ permission: 'product.write' })
    expect((await stored(A.id)).map((p) => p['name'])).not.toContain('Machine Co')

    const made = await cat('POST', '/catalog', { token: w.secret, org: 'acme', body: { name: 'Machine Co' } })
    expect(made.status).toBe(201)
    const ev = (await streamOf(A.id, made.body['product'].id))[0]!
    expect(ev.actor).toBe(`machine:ci-write@${A.id}`)
    expect(ev.metadata?.audit).toMatchObject({ kind: 'machine', via: 'key', credential_id: w.id, org_id: A.id })

    expect((await cat('GET', '/catalog', { token: w.secret, org: 'globex' })).status).toBe(403)
    expect(await stored(B.id)).toHaveLength(0)
  })
})

// ── 7 ─────────────────────────────────────────────────────────────────────────

describe('7. a viewer\'s agent can read and cannot write; a revoked token is refused', () => {
  it('carol\'s agent has her standing, not bob\'s; revoking the token ends it', async () => {
    const created = await iam('POST', '/agents', { token: P.carol.session, body: { name: 'scribe' } })
    const id = created.body['agent'].id
    const secret = (await iam('POST', `/agents/${id}/tokens`, { token: P.carol.session, body: { name: 't', access: 'write', org_id: A.id } })).body['secret'] as string
    expect((await cat('GET', '/catalog', { token: secret, org: 'acme' })).status).toBe(200)
    const write = await cat('POST', '/catalog', { token: secret, org: 'acme', body: { name: 'Viewer Plan' } })
    expect(write.status).toBe(403)
    expect(write.body).toMatchObject({ permission: 'product.write' })
    expect((await stored(A.id)).map((p) => p['name'])).not.toContain('Viewer Plan')

    // suspended: refused at the exchange
    expect((await iam('PATCH', `/agents/${id}`, { token: P.carol.session, body: { state: 'suspended' } })).status).toBe(200)
    expect((await cat('GET', '/catalog', { token: secret, org: 'acme' })).status).toBe(401)
  })
})

// ── 8 ─────────────────────────────────────────────────────────────────────────

describe('8. update and archive through the realm', () => {
  it('the person updates and archives; the log holds all three events with their own request ids', async () => {
    const made = await cat('POST', '/catalog', { token: P.dan.session, org: 'acme', body: { name: 'Short-lived' } })
    const id = made.body['product'].id as string
    expect((await cat('PATCH', `/catalog/${id}`, { token: P.dan.session, org: 'acme', body: { price_cents: 100, currency: 'EUR' } })).status).toBe(200)
    expect((await cat('DELETE', `/catalog/${id}`, { token: P.dan.session, org: 'acme' })).status).toBe(204)
    const events = await streamOf(A.id, id)
    expect(events.map((e) => e.type)).toEqual(['ProductCreated', 'ProductUpdated', 'ProductArchived'])
    expect(new Set(events.map((e) => e.metadata?.audit?.['request_id'])).size).toBe(3)
    for (const e of events) expect(e.actor).toBe(`user:${P.dan.id}`)
    expect((await cat('GET', `/catalog/${id}`, { token: P.dan.session, org: 'acme' })).status).toBe(404)
  })
})

// ── 9 ─────────────────────────────────────────────────────────────────────────

describe('9. the legacy mounts answer the same, behind the same gates', () => {
  it('/catalog and /v1/catalog at the root need the same token and permission', async () => {
    for (const path of ['/catalog', '/v1/catalog']) {
      const ok = await call('catalog.test', 'GET', path, { token: P.bob.session, org: 'acme' })
      expect(ok.status, path).toBe(200)
      expect((await call('catalog.test', 'GET', path, { org: 'acme' })).status, path).toBe(401)
      expect((await call('catalog.test', 'GET', path, { token: P.eve.session, org: 'acme' })).status, path).toBe(403)
    }
  })
})

// ── 10 ────────────────────────────────────────────────────────────────────────

const CAT_FB_ASK = { client_id: 'catalog', audience: 'foldbase' }

describe('10. catalog\'s foldbase token comes from auth: with its client secret, and with a key pair', () => {
  it('the first catalog asked with its client secret, for audience foldbase; its token says sub catalog, aud foldbase, five minutes', async () => {
    expect(handlers().catOrg.tokens!.method).toBe('client_secret')
    expect(catFbMode['secret']).toBe('auth')
    expect(catFbLog['secret']).toEqual(['catalog-service: foldbase token from auth-service (audience foldbase, client_secret)'])
    const asks = serviceTokenAsks.filter((a) => a['client_id'] === 'catalog' && a['audience'] === 'foldbase')
    expect(asks.length).toBeGreaterThanOrEqual(1)
    expect(asks[0]).toEqual({ ...CAT_FB_ASK, client_secret: CLIENT_SECRETS.catalog, expires_in: 300 })
    const claims = decode(await handlers().catOrg.tokens!.for('foldbase')())
    expect(claims).toMatchObject({ sub: 'catalog', type: 'service', aud: 'foldbase', iss: ISSUER })
    expect(claims['exp'] - claims['iat']).toBeLessThanOrEqual(300)
  })

  it('the second catalog proves itself with a signed assertion (no secret sent), then reads and writes the same foldbase', async () => {
    expect(handlers().catKeyOrg.tokens!.method).toBe('private_key_jwt')
    expect(catFbMode['key']).toBe('auth')
    expect(catFbLog['key']).toEqual(['catalog-service: foldbase token from auth-service (audience foldbase, private_key_jwt)'])
    expect(readyBefore).toBe(false)
    expect(readyRegistered).toBe(true)
    expect((await call('catalog-key.test', 'GET', '/readyz')).status).toBe(200)
    expect((await call('catalog-key.test', 'GET', '/healthz')).body).toEqual({ ok: true, service: 'catalog-service', ready: true })
    const before = serviceTokenAsks.length
    const inA = (await stored(A.id)).length
    const made = await catKey('POST', '/catalog', { token: P.bob.session, org: 'acme', body: { name: 'Key Pair Plan' } })
    expect(made.status).toBe(201)
    expect(await stored(A.id)).toHaveLength(inA + 1)
    expect((await catKey('GET', `/catalog/${made.body['product'].id}`, { token: P.bob.session, org: 'acme' })).body['product']['name']).toBe('Key Pair Plan')
    expect((await cat('GET', `/catalog/${made.body['product'].id}`, { token: P.bob.session, org: 'acme' })).body['product']['name']).toBe('Key Pair Plan')

    // asked once, at boot (the projections), with the assertion; the token is cached, so nothing new since
    expect(serviceTokenAsks.slice(before).filter((a) => a['client_id'] === 'catalog' && a['audience'] === 'foldbase')).toEqual([])
    const asks = serviceTokenAsks.filter((a) => a['client_id'] === 'catalog' && a['audience'] === 'foldbase' && 'client_assertion' in a)
    expect(asks).toHaveLength(1)
    expect(asks[0]).toMatchObject({ ...CAT_FB_ASK, client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer' })
    expect(asks[0]!['client_secret']).toBeUndefined()
    expect(JSON.stringify(asks)).not.toContain(CLIENT_SECRETS.catalog)
    expect(decode(asks[0]!['client_assertion'] as string)).toMatchObject({ iss: 'catalog', sub: 'catalog', aud: ISSUER })
    expect(decode(await handlers().catKeyOrg.tokens!.for('foldbase')())).toMatchObject({ sub: 'catalog', type: 'service', aud: 'foldbase', iss: ISSUER })
  })
})

// ── 11 ────────────────────────────────────────────────────────────────────────

describe('11. foldbase takes only a foldbase-audience token from auth', () => {
  const asking = async (token: string) => new FoldBase({ baseUrl: fbBase, token, tenant: A.id }).withAuth({ uid: 'e2e', role: 'admin' }).query('products', {}).then(() => 200, (e: { status?: number }) => e.status ?? 0)

  it('a realm-audience token from the same auth, for the same client, is refused; so is an HS256 token; the foldbase one reads', async () => {
    const realmToken = await handlers().catOrg.tokens!()
    expect(decode(realmToken)).toMatchObject({ sub: 'catalog', type: 'service', aud: AUDIENCE, iss: ISSUER })
    expect(await asking(realmToken)).toBe(401)
    expect(await asking(P.bob.session)).toBe(401)
    expect(await asking(hs256({ sub: 'catalog', type: 'service' }, 'any-secret-at-all-32-characters!!'))).toBe(401)
    expect(await asking(await handlers().catOrg.tokens!.for('foldbase')())).toBe(200)
    expect(fbLog()).not.toMatch(/JWT_SECRET \(deprecated\)/)
  })
})

// ── 12 ────────────────────────────────────────────────────────────────────────

describe('12. service callers (ADR 0013 D6), with real service tokens from auth: catalog names none', () => {
  const notListed = () => (console.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls
    .map((c) => String(c[0])).filter((l) => l.includes('service_call_not_listed')).map((l) => JSON.parse(l) as Record<string, unknown>)

  it('stage 1: stripe\'s own token reads and is logged; ENFORCE_SERVICE_ACTIONS=1 refuses it, people are untouched', async () => {
    const stripe = (await auth('POST', '/service-token', { body: { client_id: 'stripe', client_secret: CLIENT_SECRETS.stripe } })).body['token'] as string
    const seen = notListed().length
    expect((await cat('GET', '/catalog', { token: stripe, org: A.id })).status).toBe(200)
    expect(notListed().slice(seen)).toEqual([{ level: 'warn', event: 'service_call_not_listed', service: 'catalog', caller: 'stripe', action: 'product.read', route: 'GET /api/catalog', org_id: A.id, enforced: false }])
    process.env['ENFORCE_SERVICE_ACTIONS'] = '1'
    try {
      const refused = await cat('POST', '/catalog', { token: stripe, org: A.id, body: { name: 'Not written' } })
      expect(refused.status).toBe(403)
      expect(refused.body).toMatchObject({ error: 'forbidden', reason: 'service_not_allowed', permission: 'product.write' })
      expect((await stored(A.id)).some((r) => r['name'] === 'Not written')).toBe(false)
      expect((await cat('GET', '/catalog', { token: P.bob.session, org: 'acme' })).status).toBe(200)
    } finally { delete process.env['ENFORCE_SERVICE_ACTIONS'] }
  })
})
