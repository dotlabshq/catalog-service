# Changelog

catalog-service and `@baseworks/catalog` (`clients/ts`) are versioned together.

## 1.0.2

**Deploy the service before a server picks up this client:** against an older service `catalog_list` says `next: null` although there is more.

- `GET /api/catalog` answers `next_offset`. The default page size is unchanged (50). Rows created in the same
  millisecond now order by `id`.
- Client: `listPage()`.
- **MCP:** `catalog_list` is paged: `limit` default 100, max 500 (was 25, max 100), `cursor` in, `next` out. `offset` is
  deprecated, still accepted for this release, and refused together with `cursor`.
