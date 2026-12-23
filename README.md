# Truto Sandbox REST API

A synthetic third-party API used by the Truto team (and Truto customers) to test
integrations and unified APIs without a real provider. It serves two purposes:

- **Ticketing sandbox** — organizations, agents, teams, contacts, tickets,
  comments, attachments.
- **User Directory fixture** — realistic, GWS/M365-style directory users
  (statuses, multiple emails/phones, group membership) so customers can build
  and test **Unified User Directory** user-pull flows without a Google Workspace
  or Microsoft 365 tenant. See [User Directory Testing](#user-directory-testing-via-trutos-unified-api).
- **SSO app authorization fixture** — deterministic third-party OAuth app grants
  (client id, display name, scopes, native / anonymous flags) tied to directory
  users, so customers can build and test the **Unified Single Sign-On** API
  (`apps` / `app_users`) without a Google Workspace tenant. See
  [SSO App Authorization Testing](#sso-app-authorization-testing-via-trutos-unified-single-sign-on-api).

Built using Bun.sh and Hono.dev.

To install dependencies:

```sh
bun install
```

To run:

```sh
bun run dev
```

open http://localhost:3000

To run migration:

```sh
bun run migrate
```

To create the first org

```sh
bun run create-org
```

To seed ticketing data into the org

```sh
bun run seed-data <organizationId>
```

To seed a deterministic **User Directory** fixture into the org (see
[User Directory Testing](#user-directory-testing-via-trutos-unified-api))

```sh
bun run seed-directory <organizationId>
```

To seed a deterministic **SSO App Authorizations** fixture (run _after_
`seed-directory`; see
[SSO App Authorization Testing](#sso-app-authorization-testing-via-trutos-unified-single-sign-on-api))

```sh
bun run seed-sso <organizationId>
```

## Structure

So this is going to be a very simple REST API for a ticketing system. The main purpose of this API is to be used by the Truto team for testing out their integrations and unified APIs.

### Entities

We can have the following entities in the ticketing system

- organizations, top level entity including everything
- users, are members of an org. They double as ticketing agents (`role`:
  `admin` | `agent`) and as **directory users** (with `first_name`, `last_name`,
  `status`, `title`, `username`, multiple `emails`/`phones` and group membership)
- teams, are groups of users. They are also surfaced as directory **groups**
- contacts, are end users raising tickets
- tickets, are tasks or issues raised by contacts.
- comments, can be outgoing and internal both on tickets.
- attachments, can be added to tickets and comments.

We can use bun.sh SQLite module documented here - https://bun.sh/docs/api/sqlite for persistent storage.

Give a CLI command to create an org and its first user.

### Authentication

API Key based authentication

Give a CLI command to create an API key for a user.

### Authorization

Bearer token based authorization. Pass the x-api-key header.

### Rate limit

Rate limit the API calls to 5 per second. Use x-ratelimit-limit, x-ratelimit-remaining, and x-ratelimit-reset (number of seconds) and add retry-after header.

The rate limit is enforced on an API key level.

An access token from the mock OAuth provider can be used instead of an API key: `Authorization: Bearer <access token>`. See "OAuth provider testing" below.

### Pagination

The pagination will be cursor based and the response format will be

{
"data": [
{
"id": 1
},
...
],
next_cursor: "" // base64encoded
prev_cursor: "" // base64encoded
}

### Response format

For list, the response is shown above with pagination. For other CRUD methods, its just a JSON object

### Methods

Every entity will have CRUD endpoints,

GET /entity - List
GET /entity/:id - Single record
POST /entity - Create
PATCH /entity/:id - Update record
DELETE /entity/:id - Delete record

POST /entity/:custom-method-name - Custom methods if required.

## User Directory Testing (via Truto's Unified API)

This connector doubles as a **User Directory test fixture**. Connect it through
Truto as the `trutotest` integration and pull synthetic directory users via the
**Unified User Directory API** — no Google Workspace or Microsoft 365 tenant
required.

### 1. Connect `trutotest` in your Truto environment

`trutotest` is a shared integration (self-serve install). In Truto:

1. Install the **Truto Test** (`trutotest`) integration in your environment.
2. Create an integrated account using an **API key** from this mock API (see
   below for how to get one).

### 2. Get an API key

Against the hosted API (`https://truto-test-api.truto.one`) or a local instance:

```sh
# Create an org + its first admin user; this prints an API key
bun run create-org "Acme Directory" acme-directory admin@acme.test "Admin User" admin

# (optional) mint another key for an existing user
bun run create-api-key admin@acme.test
```

Authenticate every request with the `x-api-key` header.

### 3. Seed the directory fixture

```sh
bun run seed-directory <organizationId>
```

This is **deterministic** and **idempotent** — it seeds the same logical dataset
every time and only touches rows it owns (users on the `@trutotest.dev` domain
and the known group names), so it never disturbs your admin account or any
ticketing data. Re-running it refreshes the fixture in place.

### 4. Pull users via the Unified User Directory API

```
GET /unified/user-directory/users?integrated_account_id=<account_id>
GET /unified/user-directory/users/<id>?integrated_account_id=<account_id>
GET /unified/user-directory/groups?integrated_account_id=<account_id>
GET /unified/user-directory/organizations?integrated_account_id=<account_id>
```

Page through the full list with `next_cursor` until it is empty.

### What data to expect

`seed-directory` creates **36 directory users** (plus the org admin) in one
organization:

| Aspect          | Detail                                                                                                                     |
| --------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Statuses        | 28 `active`, 4 `inactive`, 2 `invited`, 2 `deleted` (all four unified enum values)                                         |
| Groups          | 6 groups: Engineering, Product, Sales, Customer Support, People Ops, Leadership                                            |
| Membership      | most users in 1–2 groups; admins also in Leadership; **2 users in no group**                                               |
| Emails          | every user has a primary work email (`{org-slug}.{username}@trutotest.dev`); ~8 users also have a secondary personal email |
| Phones          | most users have a work phone (some also a mobile); **2 users have no phone**                                               |
| Optional fields | **2 users have no title** (empty-optional edge case)                                                                       |
| 2FA             | ~50/50 `is_2fa_enabled` true/false via seeded faker (reproducible across runs, not a fixed even/odd pattern)               |
| Pagination      | 36 directory users + any pre-existing org members (e.g. the org admin)                                                     |

The mapped unified `users` object includes `id`, `first_name`, `last_name`,
`name`, `username`, `title`, `status`, `is_2fa_enabled`, `emails[]` (`{ email, type, is_primary }`),
`phones[]` (`{ number, type }`), `roles[]`, `organizations[]`, `groups[]`
(`{ id, name, organization }`), `created_at` and `updated_at`.

### Native endpoints behind the mapping

| Unified resource               | Native endpoint                                |
| ------------------------------ | ---------------------------------------------- |
| `user-directory/users` (list)  | `GET /users`                                   |
| `user-directory/users` (get)   | `GET /users/:id`                               |
| `user-directory/groups`        | `GET /teams`, `GET /teams/:id`                 |
| `user-directory/organizations` | `GET /organizations`, `GET /organizations/:id` |
| `me`                           | `GET /users/me`                                |

`GET /users` also supports a `status` filter, e.g. `GET /users?status=inactive`.

### Limitations vs real GWS / M365

- **Auth is API-key only** — no OAuth, SSO, SCIM or admin-consent flows.
- Not simulated: licenses, workspaces, activities/audit logs, email verification,
  avatars, org hierarchy, custom schemas/attributes,
  delta/incremental sync tokens.
- `role` is ticketing-shaped (`admin`/`agent`) and mapped straight into the
  unified `roles[]` — it is not a rich directory role model.
- Data is synthetic and stable; it does not change unless you re-seed.
- Single organization per fixture (no multi-tenant / cross-org directories).

## SSO App Authorization Testing (via Truto's Unified Single Sign-On API)

On top of the directory users, this connector seeds a deterministic **SSO app
authorization** fixture — the synthetic equivalent of Google Workspace's Admin
SDK **tokens** API (the third-party OAuth apps each user has authorized against
their account). Truto maps it into the **Unified Single Sign-On API** so
customers can build and test `apps` / `app_users` pulls without a real Google
Workspace tenant.

### 1. Seed the fixture

The SSO fixture is tied to the directory users, so seed the directory first:

```sh
bun run seed-directory <organizationId>
bun run seed-sso <organizationId>
```

`seed-sso` is **deterministic** and **idempotent** — which apps a user has (and
how many) are derived purely from that user's ordinal position among the
directory users, so it seeds the same logical grants every time. It only clears
and re-creates grants owned by this org's directory users (`@trutotest.dev`), so
it never disturbs the org admin or any ticketing / directory data. Re-running it
refreshes the fixture in place.

### 2. What data to expect

`seed-sso` authorizes apps from a fixed catalog of **8 synthetic third-party
apps** across the org's **36 directory users** (84 grants in the reference
fixture):

| App                 | Scopes                                             | Native  | Anonymous |
| ------------------- | -------------------------------------------------- | ------- | --------- |
| Calendar Sync       | calendar.readonly, calendar.events                 | no      | no        |
| Drive Auditor       | drive.readonly, drive.metadata.readonly            | no      | no        |
| AI Meeting Notes    | calendar.readonly, meetings.record, userinfo.email | no      | no        |
| Mobile Mail Client  | mail.readonly, mail.send, contacts.readonly        | **yes** | no        |
| Expense Exporter    | spreadsheets, drive.file                           | no      | no        |
| Slack for Workspace | userinfo.email, userinfo.profile                   | no      | no        |
| Zoom Scheduler      | calendar.events, userinfo.email                    | no      | no        |
| Legacy VPN Agent    | userinfo.email                                     | **yes** | **yes**   |

| Aspect     | Detail                                                                                              |
| ---------- | --------------------------------------------------------------------------------------------------- |
| Grants     | 84 total across 34 users (~2.5 apps/user)                                                           |
| No apps    | **2 users have authorized no apps** (empty-collection edge case)                                    |
| Native     | 17 native grants (Mobile Mail Client + Legacy VPN Agent)                                            |
| Anonymous  | 7 anonymous grants (Legacy VPN Agent — the one app that is native _and_ anonymous)                  |
| Assignment | user _n_ (0-indexed by id) gets `1 + (n % 4)` apps: a contiguous catalog window starting at `n % 8` |
| Uniqueness | a user authorizes a given app at most once (`UNIQUE(user_id, client_id)`)                           |

Each grant carries `client_id`, `display_name`, `scopes[]`, `is_native`,
`is_anonymous`, the owning `user_id`, and timestamps — enough to answer _which
apps a user has authorized, each app's client id / display name, what scopes were
granted, whether it is native, whether it is anonymous, and who the grant belongs
to._ For example, the user at ordinal position 0 authorizes **Calendar Sync**;
the user at position 3 authorizes **Mobile Mail Client, Expense Exporter, Slack
for Workspace, Zoom Scheduler**.

### 3. Pull SSO apps via the Unified Single Sign-On API

```
# apps a specific user has authorized (user_id is required, like Google's userKey)
GET /unified/sso/apps?integrated_account_id=<account_id>&user_id=<userId>

# the users an app can be assigned to (backed by the directory users)
GET /unified/sso/app_users?integrated_account_id=<account_id>
GET /unified/sso/app_users/<id>?integrated_account_id=<account_id>
```

### Native endpoints behind the mapping

| Unified resource       | Native endpoint              | Notes                                             |
| ---------------------- | ---------------------------- | ------------------------------------------------- |
| `sso/apps` (list)      | `GET /sso-apps?user_id=<id>` | `user_id` → native `user_id` (≈ Google `userKey`) |
| `sso/app_users` (list) | `GET /users`                 | reuses the directory users endpoint               |
| `sso/app_users` (get)  | `GET /users/:id`             | reuses the directory user endpoint                |

`GET /sso-apps` also lists **all** grants (no filter), supports a `client_id`
filter, and exposes a single-grant `GET /sso-apps/:id`, for direct proxy testing.

### How it maps to Unified SSO (vs real Google)

- Google maps its Admin SDK `tokens.list` (a user's authorized apps) into Unified
  SSO `apps`, and backs `app_users` with the directory `users` list. This
  connector mirrors that exactly: `apps` ← `/sso-apps`, `app_users` ← `/users`.
- The Unified `apps` object exposes `id` (the app's client id), `name` /
  `display_name` and `status`; the granted `scopes`, `is_native`, `is_anonymous`
  and owning `user_id` are preserved on the raw record (`remote_data`), just as
  Google surfaces `scopes` / `nativeApp` / `anonymous` there.
- `apps` is scoped to a single user via `user_id` (Google requires `userKey`);
  `app_users` pages through the directory exactly like Unified User Directory
  `users`.

### Limitations vs real GWS / M365

- The fixture models **app authorizations** (OAuth grants), not SSO **sign-in**
  configuration — there are no SAML/OIDC connections, IdP metadata or sign-on
  modes.
- `apps` are per-user grants (as in Google's tokens API), not a global registry
  of SAML/OIDC apps; the same app appears once per authorizing user.
- Native / anonymous flags and scopes are synthetic and stable; they do not
  change unless you re-seed.

## Load test vendor

`/load-vendor` is a stand-in vendor for load tests of a Truto deployment: sync jobs that read many pages at the same moment, refusals whose body arrives slowly, and webhook deliveries. Everything is test data in memory. A run ends 2 hours after it was made, or when the server restarts.

These calls do not count toward the API key's rate limit.

| Call                                                         | What it does                                                                                         |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `POST /load-vendor/runs`                                     | Makes a run (5 at most) and answers its `id`.                                                        |
| `GET /load-vendor/runs/<run>/items?item=1&page=1&mode=clean` | Page 1 has 100 rows, page 2 has 50, later pages none.                                                |
| `GET /load-vendor/runs/<run>/items/<item>?mode=clean`        | One row.                                                                                             |
| `POST /load-vendor/runs/<run>/hooks/<tag>`                   | Records a Truto webhook. No API key: the run's random `id` lets it in, so keep the `id` to yourself. |
| `GET /load-vendor/runs/<run>/stats`                          | Calls, statuses, callers that left early, and the rows each webhook tag received.                    |
| `DELETE /load-vendor/runs/<run>`                             | Deletes the run.                                                                                     |

`mode=err` refuses items by their last digit: 3 gets a 403 at once, 6 a 403 whose 64 KB body takes about 3 seconds, 9 a 403 with an HTML body. `mode=limit` answers the first call for an item that ends in 5 with a 429.

### A whole vendor

`/load-vendor/vendors` is a stand-in for a whole vendor, for end-to-end tests: a paged list, binary files, an OAuth token endpoint, a webhook receiver, an S3-like store, a Slack-like webhook, and endpoints that always refuse. It counts what it receives, so a test can check what was delivered.

| Call                                  | What it does                                                                                                                                 |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /load-vendor/vendors`           | Makes a run (3 at most) and answers its `id` and `vendor_key`. Optional body: `name`, `total`, `delay_ms`, `file_bytes`, `large_file_bytes`. |
| `GET /load-vendor/vendors`            | Your organization's open runs: name, start and last call.                                                                                    |
| `GET /load-vendor/vendors/<id>/stats` | What the run received.                                                                                                                       |
| `DELETE /load-vendor/vendors/<id>`    | Ends the run.                                                                                                                                |
| `/load-vendor/vendors/<id>/v/...`     | The vendor itself. It takes the run's `vendor_key`, not your API key. The routes are listed at the top of `src/load-vendor/vendorRouter.ts`. |

A run ends 2 hours after its last call, 12 hours after it was made, or when the server restarts. Webhooks, S3 uploads and Slack posts are let in by the run's random `id` alone, so keep it to yourself. A body can have 32 MB at most (413), and a run that passes one of its limits gets a 400.

## OAuth provider testing

The server has a mock OAuth 2.0 authorization server at `/oauth`. Point a Truto integration at it to connect OAuth accounts in staging, where real vendors refuse staging's redirect URL.

Every OAuth client is registered with an API key and belongs to that key's organization. A client can only sign in users of its own organization, so a token never reaches another organization's data.

Clients, codes and tokens are rows in SQLite (`oauth_*` tables), so refresh and revoke are real and survive a restart.

### 1. Register a client

```bash
curl -X POST https://truto-test-api.truto.one/oauth/clients \
  -H "x-api-key: $API_KEY" -H "content-type: application/json" \
  -d '{ "name": "truto-staging", "options": ["ttl-120", "fail-refresh-after-3"] }'
```

```json
{
  "client_id": "truto-staging__ttl-120__fail-refresh-after-3__Xk3v9QpL2mAa",
  "client_secret": "mockoauth_cs_...",
  "name": "truto-staging",
  "options": ["ttl-120", "fail-refresh-after-3"],
  "redirect_uris": [],
  "organization_id": 1,
  "user_id": 1,
  "created_at": "..."
}
```

- `name`: 1 to 50 letters, digits, `.` or `-`.
- `options`: optional, a list (`["ttl-120"]`) or one string joined with `__` (`"ttl-120__token-500"`). See "Client options" below.
- `redirect_uris`: optional list of up to 20 URLs. When it is empty or left out, any `https://` URL, or `http://` on `localhost` or `127.0.0.1`, is accepted (Truto staging and production use different callback URLs). When it is set, `redirect_uri` must be one of them exactly.
- The secret is shown only once. Only its hash is stored.
- The client_id is `<name>__<options>__<random suffix>`, so the Truto config shows which options it has. The options are stored with the client; editing the client_id does not change them.
- An organization can have at most 100 clients.

Manage clients with the same API key:

- `GET /oauth/clients` lists the clients this key's user registered (no secrets).
- `DELETE /oauth/clients/<client_id>` deletes one and revokes every token it issued.

A Bearer token cannot manage clients (403).

### 2. Endpoints

`<profile>` is one of the profiles below. The `microsoft` profile takes a tenant: `/oauth/microsoft/<tenant>/...`.

| Endpoint                                      | What it does                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /oauth/<profile>/authorize`              | `response_type=code`, `client_id`, `redirect_uri`, `state`, `scope`, optional PKCE `code_challenge` + `code_challenge_method` (`S256` or `plain`), optional `login_hint`, `prompt`, `access_type`. Shows a consent page (pick a user of the client's organization, Approve or Deny). Add `auto_approve=1` to skip the page and redirect at once. |
| `POST /oauth/<profile>/authorize`             | The consent page posts here. `decision=approve` redirects with `code` and `state`; `decision=deny` redirects with `error=access_denied`.                                                                                                                                                                                                         |
| `POST /oauth/<profile>/token`                 | Grants `authorization_code`, `refresh_token`, `client_credentials`. Form-encoded or JSON body. Client credentials by HTTP Basic or `client_id` + `client_secret` in the body.                                                                                                                                                                    |
| `POST /oauth/<profile>/revoke`                | RFC 7009. Revoking a refresh token revokes the whole authorization and its access tokens; revoking an access token revokes only that token. Always 200 for a registered client.                                                                                                                                                                  |
| `GET /oauth/<profile>/userinfo`               | `Authorization: Bearer <access token>`. Returns the mapped sandbox user.                                                                                                                                                                                                                                                                         |
| `GET /oauth/salesforce/id/<org id>/<user id>` | Salesforce's identity URL (the `id` in its token response). Salesforce profile only, and only for the token's own user. Same body as `userinfo`.                                                                                                                                                                                                 |

Rules:

- An unregistered `client_id` gets a 400 with no redirect at `authorize`, and `invalid_client` at `token` and `revoke`. A wrong secret is `invalid_client`.
- A `redirect_uri` that the client may not use, or that has a fragment, gets a 400 and no redirect. Other `authorize` errors are sent to the (allowed) `redirect_uri` as `error=...`.
- Users: the consent page lists only users of the client's organization. `login_hint` must be the email of a user in that organization, and a posted `user_id` must be one too; otherwise the answer is 400. With no `login_hint`, the user who registered the client is preselected (and used by `auto_approve=1`). `client_credentials` always acts as the user who registered the client.
- A code works once and expires after 5 minutes. A second use answers `invalid_grant` and revokes the tokens issued from the first use. A failed exchange (wrong `redirect_uri`, wrong PKCE verifier, expired) also uses the code up.
- `redirect_uri` at the token endpoint must equal the one sent to `authorize`.
- Scopes are echoed back as `scope` and kept per authorization. They do not restrict what a token can do on the sandbox API.
- Access tokens start with `mockoauth_at_`, refresh tokens with `mockoauth_rt_`, codes with `mockoauth_code_`, client secrets with `mockoauth_cs_`.
- Errors are RFC 6749 JSON (`{ "error": "invalid_grant", "error_description": "..." }`): 401 for `invalid_client`, 400 for the rest, unless the profile says otherwise.
- Limits: 20 calls a second per `client_id` (per token for `userinfo`; `OAUTH_RATE_LIMIT_PER_SECOND`), 50 calls a second per caller IP over all of `/oauth` (`OAUTH_IP_RATE_LIMIT_PER_SECOND`; the IP is `cf-connecting-ip`, else the socket address), and request bodies up to 64 KB (413 above that).
- Old rows are pruned as the server writes: codes 1 hour after they expire, tokens 7 days after they expire or are revoked, and rate limit counters after 1 minute.
- The consent page sends `Content-Security-Policy: frame-ancestors 'none'` and `X-Frame-Options: DENY`.
- `instance_url` and the Salesforce `id` use the request's host (`x-forwarded-proto` and `x-forwarded-host` are honoured). Set `PUBLIC_BASE_URL` to fix it.

### The sandbox API with an OAuth token

Every sandbox route also takes `Authorization: Bearer <access token>` instead of `x-api-key`. The request acts as the token's user, inside that user's organization. An expired, revoked or unknown token gets a 401 with `The access token has expired`, `The access token was revoked` or `The access token is not valid`. The rate limit is the same as for an API key (5 a second), counted per token. When `x-api-key` is sent, it is used exactly as before and the `Authorization` header is ignored.

### Profiles

Profiles are config objects in `src/oauth/profiles.ts`.

| Profile      | Behaviour                                                                                                                                                                                                                                                                                                                                                                        |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `standard`   | RFC 6749. JSON `access_token`, `token_type: "Bearer"`, `expires_in`, `refresh_token`, `scope`. Refresh returns the same refresh token.                                                                                                                                                                                                                                           |
| `rotating`   | Like `standard`, but each refresh returns a new refresh token and the old one answers `invalid_grant`.                                                                                                                                                                                                                                                                           |
| `google`     | A `refresh_token` only when `authorize` had `access_type=offline`, and then only on the first consent for a client + user, unless `authorize` had `prompt=consent` (or the earlier refresh token was revoked). Refresh responses have no `refresh_token`; the old one keeps working. No `id_token`.                                                                              |
| `salesforce` | Adds `instance_url` (this server's base URL), `id`, `issued_at` (epoch ms) and `signature` (base64 HMAC-SHA256 of `id + issued_at`, keyed with the client secret). No `expires_in`. Refresh responses have no `refresh_token`.                                                                                                                                                   |
| `microsoft`  | Tenant in the path: `/oauth/microsoft/<tenant>/authorize` and `/token`. A code is only good at its own tenant. Adds `ext_expires_in`. Each refresh returns a new refresh token; the old one keeps working.                                                                                                                                                                       |
| `quickbooks` | Callback adds `realmId` (the user's organization id). Rotating refresh tokens that expire after 101 days; `x_refresh_token_expires_in: 8726400`; `token_type: "bearer"`. Client credentials by HTTP Basic only.                                                                                                                                                                  |
| `slack`      | `{ ok: true, access_token, token_type: "bot", scope, bot_user_id, app_id, team: { id, name }, authed_user: { id, scope, access_token, token_type: "user" }, expires_in, refresh_token }`. Rotating refresh tokens. Errors are `{ ok: false, error }` with HTTP 200 (`invalid_code`, `invalid_refresh_token`, `invalid_client_id`). Revoke answers `{ ok: true, revoked: true }`. |
| `github`     | Token response is form-encoded unless `Accept: application/json`. Adds `refresh_token_expires_in`; refresh tokens expire after about 6 months. Rotating refresh tokens. Errors come with HTTP 200 (`bad_verification_code`, `bad_refresh_token`, `incorrect_client_credentials`).                                                                                                |
| `expires_at` | Like `standard`, with an absolute `expires_at` (ISO 8601) instead of `expires_in`.                                                                                                                                                                                                                                                                                               |

### Client options

Set them in `options` when you register the client.

| Option                                   | Effect                                                                                                                                                               |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ttl-N`                                  | Access token life in seconds, 1 to 31536000. Default 300.                                                                                                            |
| `fail-refresh-after-N`                   | The refresh grant works N times for each authorization (each consent), then answers `invalid_grant`.                                                                 |
| `token-429`, `token-500`                 | Every token endpoint call by this client answers that status (`Retry-After: 1` on 429).                                                                              |
| `token-429-every-N`, `token-500-every-N` | Every Nth token endpoint call by this client (calls N, 2N, 3N, ...) answers that status.                                                                             |
| `reuse-revokes`                          | On a rotating profile, playing a used refresh token again revokes the whole authorization, as RFC 9700 recommends. Without it, the replay only gets `invalid_grant`. |

An unknown option, a bad number or the same option twice gets a 400 at registration. A forced 429 or 500 comes before the grant is read, so it never uses up a code or a refresh token. The token call count is kept per client; register a new client to start it again.

### Example Truto integration config

This follows the shape of Truto's own OAuth integration configs (`credentials.oauth2` with simple-oauth2 style `auth` keys). Only the client_id and secret from step 1 are needed:

```json
{
  "base_url": "https://truto-test-api.truto.one",
  "credentials": {
    "oauth2": {
      "format": "oauth2",
      "config": {
        "client": {
          "id": "truto-staging__ttl-120__fail-refresh-after-3__Xk3v9QpL2mAa",
          "secret": "mockoauth_cs_..."
        },
        "auth": {
          "tokenHost": "https://truto-test-api.truto.one",
          "tokenPath": "/oauth/rotating/token",
          "authorizeHost": "https://truto-test-api.truto.one",
          "authorizePath": "/oauth/rotating/authorize",
          "revokePath": "/oauth/rotating/revoke"
        },
        "options": { "authorizationMethod": "body" },
        "scope": ["read", "write"]
      }
    }
  },
  "authorization": {
    "format": "bearer",
    "config": { "value": "{{oauth.token.access_token}}" }
  }
}
```

The same in plain words:

- Authorization URL: `https://truto-test-api.truto.one/oauth/<profile>/authorize`
- Token URL: `https://truto-test-api.truto.one/oauth/<profile>/token`
- Client id and secret: from `POST /oauth/clients`
- Scopes: any; they are echoed back as `scope`
- API base URL: `https://truto-test-api.truto.one`, with the access token as a Bearer token

### Run the tests

```bash
bun run test
```

The tests use a temporary SQLite database (`DATABASE_PATH`, set in `src/testSetup.ts`), never `ticketing.db`.
