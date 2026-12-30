# Changelog

catalog-service and `@baseworks/catalog` (`clients/ts`) are versioned together.

## 1.2.2

- The image upgrades busybox (CVE-2026-124747 in the base image's 1.38.0-r9).
- The node:22-alpine base image moves to digest `83d923b`.
- No change to the service.

## 1.2.1

- **The image says its own version.** `/.well-known/service` answered `"version": "0.0.0"`, because the image did not
  hold the service's `package.json`; it does now.
- **`/openapi.yaml` is served from the image.** It answered 404 for the same reason.
- CI and the image release start the image and check both before it is pushed.
- Dependency updates since 1.2.0: `@hono/zod-validator` 0.9.1.

## 1.2.0

Workspace ADR 0014 and Flect RFC-0023: inside a realm a service is reached by its name. A minor: a
deployment that sets its addresses keeps working unchanged. The client `@baseworks/catalog` is unchanged.

**Needs:** `@baseworks/auth` 3.1.0.

- **The image defaults the other services to their names**: `AUTH_SERVICE_URL=http://auth:3000`, `ORG_SERVICE_URL=http://org:3000`, `FOLDBASE_SERVICE_URL=http://foldbase:3001`. In a compose file
  and in a Flect scope (RFC-0023) the service name is the host name, so a realm sets no addresses. Any of them
  can still be set; a value that is present but empty means that service is not there.
- **auth's settings have defaults** (from `@baseworks/auth` 3.1): `AUTH_URL` is `<AUTH_SERVICE_URL>/api`,
  `AUTH_JWKS_URI` is under it, `AUTH_ISSUER` is `APP_PUBLIC_URL`. Set `APP_PUBLIC_URL`, or the issuer is not
  checked (a warning at boot says so).

- Tried locally in containers on 2026-12-14 with no address settings at all.

## 1.1.0

Workspace ADR 0013, step 3, stage 1: no shared secret in catalog, its foldbase token from auth, and service callers
named per action. A minor: every setting a running realm has keeps working; what is deprecated goes in 2.0. The client
(`@baseworks/catalog`) does not change.

**Needs:** `@baseworks/auth` 3.0 (realm tokens are verified through `AUTH_JWKS_URI` only; `JWT_SECRET` is not read);
org-service 0.12 or later. Only without `FOLDBASE_TOKEN`: auth-service 2.9.0 or later listing catalog for the foldbase
audience (`AUTH_SERVICE_AUDIENCES=foldbase=…,catalog`), and foldbase 0.6.0 verifying through auth's JWKS
(`FOLDBASE_JWKS_URI`, `FOLDBASE_JWT_ISSUER`). Only with `SERVICE_PRIVATE_KEY`: auth-service 2.10.0 with catalog's
public key in `AUTH_SERVICE_KEYS`.

- **Identity.** catalog's own token (registering with org-service) comes from `serviceIdentity()` in
  `@baseworks/auth/service-token`: `SERVICE_PRIVATE_KEY` (a key pair, method B) when set, else
  `CATALOG_SERVICE_CLIENT_SECRET` (method A), as before. The `JWT_SECRET` fallback that signed its token locally is
  gone; nothing in catalog's code reads `JWT_SECRET` (a test checks).
- **foldbase token.** `FOLDBASE_TOKEN` is **deprecated**: set, it is used as before and the boot logs one line saying
  so. Unset, catalog asks auth for a token for audience `foldbase` with the same credential, renewed before it ends.
  Neither a token nor a credential: no token, for a foldbase without auth.
- **Boot.** The projections are registered with foldbase in the background, retried (1 s doubling to 30 s), instead of
  awaited before serving. Until then the API answers `503 { error: "not_ready" }` with `Retry-After: 5`. `/healthz`
  stays 200 and adds `ready: true|false`; the new `/readyz` answers 200 when ready and the same 503 before.
- **Service callers (ADR 0013 D6).** No service calls catalog with its own token (stripe's `/sync` forwards the realm
  token of the person who asked), so no action names a service. **Stage 1:** a service call is still allowed and
  logged as one JSON line `event: service_call_not_listed`; `ENFORCE_SERVICE_ACTIONS=1` refuses it with
  `403 { error: "forbidden", reason: "service_not_allowed", permission }`. 2.0 refuses by default.
- **Removed in 2.0** (not now): `FOLDBASE_TOKEN`; allowing an unlisted service call.
- Tests: tokens are ES256, verified through a local JWKS (`@baseworks/auth/testing`); the realm e2e boots foldbase
  0.6.0 with `FOLDBASE_REQUIRE_JWKS=1` against the real auth-service code, with no `FOLDBASE_TOKEN`.

## 1.0.3

- Security: hono 4.13.24, @hono/node-server 1.19.19; advisories GHSA-h7mg-cq63-vhpq (RegExpRouter skips wildcard middleware), GHSA-4m76-xfj5-7975 (`mount()` bypass), GHSA-46wx-v44x-9hh2, GHSA-4h7h-rv7c-7m2v, GHSA-hxh3-vqpv-xpqv, GHSA-5r4p-p66f-jhc7, GHSA-3gg2-335m-rxc6 (hono); GHSA-jpvv-r467-5p4w (@hono/node-server, backslash as a path separator). No API change; a request whose path holds a raw backslash is now answered 400.

## 1.0.2

**Deploy the service before a server picks up this client:** against an older service `catalog_list` says `next: null` although there is more.

- `GET /api/catalog` answers `next_offset`. The default page size is unchanged (50). Rows created in the same
  millisecond now order by `id`.
- Client: `listPage()`.
- **MCP:** `catalog_list` is paged: `limit` default 100, max 500 (was 25, max 100), `cursor` in, `next` out. `offset` is
  deprecated, still accepted for this release, and refused together with `cursor`.
