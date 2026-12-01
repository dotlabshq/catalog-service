/** `GET /api/catalog` answers `next_offset`; its default page size is unchanged. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { bootTestFoldBase, fakeOrgService, makeTestApp, newOrgId, type TestFoldBase } from './setup.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
let fb: TestFoldBase
let app: App
let restoreOrg: () => void
const json = async <T = any>(res: Response) => (await res.json()) as T

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  const orgId = newOrgId()
  app = await makeTestApp(fb, orgId)
  restoreOrg = fakeOrgService({ [orgId]: 'owner' })
  for (let i = 0; i < 5; i++) expect((await app.post('/api/catalog', { name: `p${i}` })).status).toBe(201)
})
afterEach(() => restoreOrg())

describe('GET /api/catalog', () => {
  it('walks every product by `next_offset`, which is null on the last page, an exactly full one too', async () => {
    const whole = await json(await app.get('/api/catalog'))
    expect(whole.products).toHaveLength(5)
    expect(whole.next_offset).toBeNull()
    for (const limit of [1, 2, 5]) {
      const seen: any[] = []
      let offset: number | null = 0
      while (offset !== null) {
        const page: any = await json(await app.get(`/api/catalog?limit=${limit}&offset=${offset}`))
        expect(page.products.length).toBeLessThanOrEqual(limit)
        seen.push(...page.products)
        offset = page.next_offset
      }
      expect(seen, String(limit)).toEqual(whole.products)
    }
    expect((await json(await app.get('/api/catalog?limit=5'))).next_offset).toBeNull()
  })
})
