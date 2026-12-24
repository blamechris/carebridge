# @carebridge/epic-connector

Epic SMART on FHIR integration for CareBridge.

Issue #389 ships the authentication layer — RS384 client-assertion JWT,
OAuth 2.0 client-credentials token exchange, expiry-aware caching, and
SMART configuration discovery. Follow-ups will add the typed FHIR
client (#390), sync worker (#391), App Launch (#392), and outbound
flag push (#393).

## First-time setup

```bash
# 1. Generate an RS384 keypair and grab the public JWK
pnpm --filter @carebridge/epic-connector epic:keygen

# Output includes:
#   - private key path  (default: ~/.carebridge/epic-private.pem, 0600)
#   - kid               (UUID to embed in JWT assertions)
#   - public JWK        (paste at open.epic.com → App Settings → Public Keys)
#   - .env.local snippet

# 2. Register the public JWK at open.epic.com.
#    App Settings → Public Keys → "Add" → paste the JWK output.

# 3. Add to .env.local (already gitignored):
#    EPIC_CLIENT_ID=<your Non-Production Client ID>
#    EPIC_PRIVATE_KEY_PATH=~/.carebridge/epic-private.pem
#    EPIC_JWT_KID=<the kid from step 1>

# Defaults to fhir.epic.com sandbox. Override EPIC_TOKEN_URL and
# EPIC_FHIR_BASE_URL for production.
```

## Use

```ts
import { loadEpicConfig, EpicTokenClient } from "@carebridge/epic-connector";

const config = loadEpicConfig();
const client = new EpicTokenClient(config);

const token = await client.getAccessToken();
// → use as Authorization: Bearer ${token} on FHIR requests
```

The token client caches the response and refreshes 60s before expiry.
Call `client.invalidate()` after a 401 to force a fresh assertion.

## Sync fan-out overrides (#1098, #1114)

Epic enforces per-resource search-parameter restrictions, so the sync
worker fans out across a small set of values for `Observation` and
`MedicationRequest`. The defaults match CareBridge's MVP (what the
persistence layer maps + what the AI oversight pipeline acts on); a
tenant whose workflow needs other categories/statuses can override
without a code change.

| Env var | Default | Notes |
|---|---|---|
| `EPIC_OBSERVATION_CATEGORIES` | `vital-signs,laboratory` | Comma-separated FHIR R4 observation-category codes. Whitespace trimmed; empty segments and duplicates dropped. Unknown codes (not in `vital-signs`, `imaging`, `laboratory`, `procedure`, `survey`, `exam`, `therapy`, `activity`, `social-history`) are dropped with a `log.warn`. All-empty / all-invalid overrides fall back to the default with a `log.warn` (silently disabling Observation sync is worse than refusing the misconfig). |
| `EPIC_MEDICATION_REQUEST_STATUS` | `active` | Comma-separated FHIR R4 MedicationRequest statuses (#1114). A single value (e.g. `active`) is still accepted — that's the pre-#1114 shape and existing deployments keep working unchanged. Whitespace trimmed; empty segments and duplicates dropped. Unknown values (not in `active`, `on-hold`, `cancelled`, `completed`, `entered-in-error`, `stopped`, `draft`, `unknown`) are dropped with a `log.warn`. All-empty / all-invalid overrides fall back to the default with a `log.warn`. Each status produces one Epic search; results are deduplicated by `resource.id`, and a per-status unauthorized-scope rejection is recorded in `SyncResult.skipped[]` without aborting the sibling statuses (same shape as the Observation per-category soft-skip). |

The resolved config is parsed + cached once at first access (#1112) — env changes after boot do not take effect without restart. `getFanoutConfig()` returns a frozen object so consumers can't mutate the cached arrays. `loadFanoutConfig(env)` is exposed on the package root for admin tooling that needs to evaluate an explicit env map without touching the cache. `resetFanoutConfigCacheForTests()` is intentionally NOT on the package root (test-only) — import it via the deep path `@carebridge/epic-connector/sync/fanout-config.js` from in-package tests.

The package exports both `getMedicationRequestStatuses()` (plural, returns `string[]`) and `getMedicationRequestStatus()` (singular, back-compat — returns the first element). New code should call the plural helper.

> **Note:** widening either set fetches more from Epic, but the CareBridge persistence layer today only maps `Observation.category` ∈ `{vital-signs, laboratory}` (→ `vitals`/`lab_results`) and `MedicationRequest.status = "active"` (→ AI oversight pipeline). Categories or statuses outside that set are fetched and counted in `SyncResult` but won't appear in internal tables — useful for surfacing scope/auth issues via `skipped_sub_resources` (#1097), not for end-user data display, until the matching persistence work lands.

Examples:

```bash
# Primary-care tenant — adds social history and exam findings
EPIC_OBSERVATION_CATEGORIES=vital-signs,laboratory,social-history,exam

# Med-rec tenant — wants completed/stopped MedicationRequest history
EPIC_MEDICATION_REQUEST_STATUS=completed

# Hospital discharge-planning tenant — multi-status fan-out (#1114)
EPIC_MEDICATION_REQUEST_STATUS=active,on-hold,completed
```

## App Launch issuers

`GET /auth/epic/authorize` is available to physician, specialist, nurse and
admin users. The launch proceeds only when `iss` is a configured issuer;
anything else is answered `400 {"error":"Unsupported issuer"}` with no
outbound request.

| Variable | Default | Meaning |
| --- | --- | --- |
| `EPIC_FHIR_BASE_URL` | Epic sandbox base | Always an allowed issuer. |
| `EPIC_ALLOWED_ISSUERS` | empty | Comma-separated additional issuers. |
| `EPIC_ALLOWED_ENDPOINT_ORIGINS` | empty | Comma-separated origins (no path, query or fragment) that `authorization_endpoint` / `token_endpoint` may use, in addition to the launched issuer's own origin. An origin of one configured issuer does not apply to another's launch. |

Issuers are compared after normalisation (lower-case host, default port
removed, trailing slash ignored); URLs with userinfo, query or fragment do not
match; entries in either list that do not qualify are ignored and reported once in the log. Issuers and discovery endpoints must be https. `http://localhost` and
`http://127.0.0.1` are accepted when explicitly listed and `NODE_ENV` is not
`production`.

Discovery uses a 5 s time bound, does not follow redirects (a discovery URL that answers with a redirect fails, so the configured issuer must be the final URL), and reads at most
64 KB of JSON. The token request uses a 10 s bound and does not follow
redirects. Any discovery or token failure is answered
`502 {"error":"Epic launch failed"}`; details go to the server log only.

## Test

```bash
pnpm --filter @carebridge/epic-connector test
```

Tests are offline: JWT signatures verify against an ephemeral keypair,
token exchange uses a mocked fetch, JWK conversion round-trips through
Node's crypto. The end-to-end sandbox test is intentionally not in CI
— it requires real Epic credentials and runs locally when present.
