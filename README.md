# catalog-service

A per-org **product / SKU catalog** capability service (ADR-010). Foldbase-backed,
org-scoped (tenant = org id), membership and permissions decided by org-service.

- **Client / CLI**: [`@baseworks/catalog`](./clients/ts) (npm).
- **Runtime**: Hono + `@baseworks/sdk` over the shared foldbase.
- **MCP tools**: `@baseworks/catalog/mcp` (`catalog_list`, `catalog_get`, `catalog_create`, `catalog_update`), for `mcp-service` to compose.

**In the local realm:** port 3009, published by the gateway at `/v1/catalog`.
From the workspace root: `just start catalog` · `just logs catalog` · `just restart catalog`.
See the workspace [README](../../README.md) for the whole map and
[AGENTS.md](../../AGENTS.md) for the rules every service here follows.

## Surfaces (workspace ADR 0003)

| Mount | What |
|---|---|
| `/api` | The API. A gateway publishes it at `/v1/catalog`, replacing the prefix. `/api/.well-known/service` and `/api/openapi.yaml` are part of it. |
| `/healthz` | Liveness, at the root, open: 200 while the process runs, with `ready: true\|false` (1.1.0). |
| `/readyz` | Readiness (1.1.0), at the root: 200 once the projections are registered with foldbase, else `503 not_ready` with `Retry-After`. Until then the API answers the same 503. |
| `/ui`, `/_` | Not mounted: this service has no pages and no service-to-service routes yet. |

**Legacy aliases.** The same routes (and the manifest and the contract) are
still answered at the root (`/catalog`) and under `/v1` (`/v1/catalog`), behind
the same gates, for services given the bare address and for the gateway that
strips `/v1/catalog` without adding `/api`. They go when every caller names `/api`.

## REST surface

`Authorization: Bearer <realm token | bwt_ API token>` + `X-Org-Id: <org>`.

| Method | Path | Permission | |
|---|---|---|---|
| `GET` | `/api/catalog` | `product.read` | list (`?limit&offset`, answers `next_offset`; `?sku=` for lookup) |
| `GET` | `/api/catalog/:ref` | `product.read` | by id / short_id / sku |
| `POST` | `/api/catalog` | `product.write` | create |
| `PATCH` | `/api/catalog/:ref` | `product.write` | update |
| `DELETE` | `/api/catalog/:ref` | `product.archive` | archive |

Fields are **snake_case**: `name` (required), `sku`, `description`, `category`,
**`price_cents`** (integer cents, optional list price), `currency`, `labels`,
`metadata`; an answer also carries `id`, `short_id`, `created_at`, `updated_at`.
Money is never a float; rating/plan pricing is **not** here (ADR-010 dual-price rule).

## Who may (workspace ADR 0004)

Nothing here names a role. At boot the service tells org-service what its
actions ask for (`POST /_/apps/register`, as the app `catalog`, with a service
token from auth-service), and on each request asks org-service, with the
caller's own realm token, which of them that caller may do in the organization.
A route names the action it needs; the default is refusal (until the
registration has succeeded nobody is allowed anything, and when org-service
cannot answer the request is a 502, never a yes).

| Action | Minimum role | Access | Routes |
|---|---|---|---|
| `product.read` | viewer | read | the two `GET`s |
| `product.write` | member | write | `POST`, `PATCH` |
| `product.archive` | member | write | `DELETE` |

A credential that may only read (a read-only API token, a read-only agent or
key) is never told it may write, whatever its person's role. A **service token** is a
plane caller acting as itself (1.1.0, workspace ADR 0013 D6): org-service is not asked about it, and catalog checks it
against its own manifest, `CATALOG_ACTIONS[action].services`, locally. No action names a service: nothing calls
catalog with its own token (stripe's `/sync` and every product send a person's realm token). **1.1.0 does not
refuse**: a service call is allowed and logged as one JSON line
`{"level":"warn","event":"service_call_not_listed","service":"catalog","caller":…,"action":…,"route":…,"org_id":…,"enforced":false}`;
`ENFORCE_SERVICE_ACTIONS=1` makes it `403 { error: "forbidden", reason: "service_not_allowed", permission }`; 2.0
refuses by default. A realm that finds a real caller in that log adds it to the manifest. Permission answers are
remembered per **credential** (`credentialKey(principal)`), never per person:
a person's session and their read-only token get different answers.
Nothing in this service is "person only" (no `isSession` guard).

**Audit.** Every event is emitted with `auditOf(c, { org_id })`: the event's `actor`
is the actor string (`user:<id>`, `agent:<name>@<handle>`, `machine:<key>@<org id>`,
`service:<name>`), `metadata.audit` the envelope (`kind`, `actor`, `actor_id`,
`on_behalf_of`, `via`, `credential_id`, `client`, `org_id`, `request_id`), and the
correlation id the request id. The realm token, not the raw `Authorization`
header, is what the service sends on: a `bwt_` token never travels past it.

## The org is resolved, not taken at its word

`X-Org-Id` may name an organization by id, slug or short id (ADR-042 §3) — a
console sends the id it has, a CLI that ran `use acme` sends the slug. The org
id is also the storage tenant, so using the header verbatim would give one
organization two catalogs, depending on which client wrote last.

The PDP answers with the scope it resolved, and that canonical id is what this
service stores against.

## Env

| Variable | |
|---|---|
| `FOLDBASE_SERVICE_URL` | the shared foldbase |
| `FOLDBASE_TOKEN` | **deprecated (1.1.0), removed in 2.0.** A fixed foldbase token. Set: used as before, and the boot logs one deprecation line. Unset: catalog asks auth for a token for audience `foldbase` with its own credential (below), renewed before it ends; auth must list it in `AUTH_SERVICE_AUDIENCES=foldbase=…,catalog` (auth-service 2.9.0 or later) and foldbase must verify through auth's JWKS (`FOLDBASE_JWKS_URI`, foldbase 0.6.0) |
| `ORG_SERVICE_URL` | org-service's own address (not a gateway's): membership, permissions, registration |
| `AUTH_URL` | auth-service's API: accepts `bwt_` tokens (the exchange), verifies tokens, and issues this service's own token |
| `CATALOG_SERVICE_CLIENT_ID` | the name it registers as; default `catalog` |
| `AUTH_JWKS_URI`, `AUTH_ISSUER`, `AUTH_AUDIENCE` | verify realm tokens (ES256 only since `@baseworks/auth` 3.0; `JWT_SECRET` is not read) |
| `SERVICE_PRIVATE_KEY` | (1.1.0) its key pair's private half (method B, workspace ADR 0013 D4): EC P-256, PKCS#8 PEM or base64 of it, from `keygen service catalog` in auth-service, whose public half goes in auth's `AUTH_SERVICE_KEYS`. Set, the secret below is not sent. Needs `AUTH_ISSUER` |
| `CATALOG_SERVICE_CLIENT_SECRET` | its secret at auth-service (method A; put `catalog:<secret>` in `AUTH_SERVICE_CLIENTS`): the one credential for every call it makes as itself, org registration and its foldbase token |
| `SERVICE_CALLERS` | (1.1.0) `<name>:<client id>,…` when a calling service's client id is neither its name nor `<name>-service`; the same value in every service |
| `ENFORCE_SERVICE_ACTIONS` | (1.1.0) `1`: refuse a service call `CATALOG_ACTIONS` does not list (403). Unset: allow and log `service_call_not_listed` |
| `CATALOG_PERMISSION_CACHE_SECONDS` | how long a permission answer is kept; default 15 |
| `APP_PUBLIC_URL` | the origin it registers with org-service; default `catalog-service` |
| `PORT` | default 3000 |

Since 1.1.0 there is no shared-secret path: without a credential the service registers nothing (and a person is
refused until it does).

## snake_case, and what cannot be rolled back

Data fields are snake_case on the wire, in code and in the stored event payloads
(`price_cents`, `short_id`; before 0.3: `priceCents`, `shortId`). History is not
rewritten: the log holds both spellings, and foldbase 0.5.1 reads a snake_case path
from a camelCase payload when the snake_case key is absent, so the projections fold
both. This service reads rows, not payloads, so nothing here reads a payload itself.
A body that still says `priceCents` is read the way it was meant; answers are
snake_case only.

**A release that writes snake_case cannot be rolled back**: a 0.2 service does not
read the `price_cents` and `short_id` of a 0.3 event (its projections look for the
camelCase names), so the rows come out without them. Deploy foldbase
0.5.1 or newer first.

## Deprecated names

`@baseworks/catalog` 1.0.0 keeps what 0.2 exposed, so a service that has not
moved still builds (stripe-service builds its client the old way):

- client options `baseUrl` and `orgId` beside `base_url` and `org_id`;
- on every `Product` the client returns: `shortId`, `priceCents`, `createdAt`,
  `updatedAt` beside the snake_case fields (set by the client; the service no longer
  sends them);
- inputs: `priceCents` beside `price_cents` in `create` and `update` (sent as `price_cents`).

`@baseworks/auth` 2.3.0 and `@baseworks/org` 2.7.0 still set the camelCase context
keys; catalog reads only the new names. They go when the last service has moved.

## Tests

`npx vitest run` in this directory. The e2e (`src/__tests__/e2e/realm.e2e.test.ts`)
builds the real auth, iam and org beside this service in one process (their sources
are imported from the neighbouring repositories) over one foldbase binary: a
person's session, a `bwt_` token (read-only and write), an agent and an
organization's key each call it through the real exchange. Since 1.1.0 that foldbase verifies through auth's JWKS
only (`FOLDBASE_REQUIRE_JWKS=1`), catalog has no `FOLDBASE_TOKEN` and gets its token from auth (with a client secret,
and in a second instance with a key pair), and foldbase refuses a realm-audience token and an HS256 one.

## Run

From the workspace root: `just start catalog` (see the workspace
[README](../../README.md)). A container image is built from the monorepo root with
`Dockerfile.workspace` (`podman build -f projects/catalog-service/Dockerfile.workspace -t catalog-service:<tag> .`)
and runs the service from source with `tsx`. The local cluster manifests in `deploy/local`
do not carry this service yet; only auth, org and iam are published there.

## CI, images and releases (this repo on its own)

GitHub runs `.github/workflows/ci.yml` on every push and PR, without the monorepo:
`.github/scripts/standalone-deps.mjs` rewrites the `workspace:` deps of the checkout to
their published npm versions (one version per `@baseworks` package), the service uses
the client of the same commit, and the tests run against foldbase built from
`dotlabshq/foldbase` at the commit in `FOLDBASE_REF`. The e2e above needs the private
sibling services and runs only in the monorepo. The `image` job builds `Dockerfile`
(which builds from this repo alone) and fails on a HIGH or CRITICAL vulnerability that
has a fix. `main` requires both checks; repository admins can bypass.

`@baseworks/catalog` is published by `.github/workflows/release.yml` on a tag
`client-v<version of clients/ts/package.json>`, with npm trusted publishing and
provenance (no npm token). Report vulnerabilities as `SECURITY.md` says.
