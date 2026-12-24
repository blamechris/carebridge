# CareBridge

**Research platform for cross-specialty clinical safety — rules engine, explainable AI oversight, synthetic patient scenarios.**

[![CI](https://github.com/blamechris/carebridge/actions/workflows/ci.yml/badge.svg)](https://github.com/blamechris/carebridge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

> [!WARNING]
> **Pre-launch research software — not for clinical use.**
>
> CareBridge is a **research platform for cross-specialty clinical safety**. It is
> pre-launch, has not been reviewed or cleared by any regulator, and must not be used
> to inform the care of a real patient.
>
> - **Every patient in this repository is synthetic.** All patient scenarios, seed
>   data, and documentation examples shipped in this repository — including
>   "Margaret Chen" and her chart — are fabricated for development and testing.
>   Real patient data, PHI, and clinical records must never be added.
> - **Every AI flag requires human review before any clinical action.** Flags are
>   surfaced to a qualified clinician for independent review; `requires_human_review`
>   defaults to `true` on AI-generated flags. CareBridge does not act on a flag, does
>   not write to a chart on its own, and does not replace clinician judgment.
> - **Production use is gated.** Patient-facing deployment requires the clinician
>   attestations tracked in [`LAUNCH-CHECKLIST.md`](LAUNCH-CHECKLIST.md).
>
> Scope and regulatory positioning are documented in
> [`docs/cds-exemption.md`](docs/cds-exemption.md) — CareBridge is positioned as
> non-device Clinical Decision Support under 21st Century Cures Act §3060 — and in
> [`MISSION.md`](MISSION.md).

**Working direction: patient and family first.** People bring information they can
access; the intended system helps them understand it, notice concerning patterns,
and prepare questions for their care team. CareBridge may be the underlying system.
This is a direction for future product work, not a patient-ready capability or a
selected first use case. See [the working direction and fictional discussion
examples](docs/direction/patient-family-first.md). The research implementation
described below and all clinical-use and deployment restrictions above remain in
effect.

A deterministic rules engine paired with an explainable AI oversight layer that surfaces cross-chart inconsistencies for clinician review. It is a first-pass safety net flagging known dangerous patterns — a checklist for the reviewing clinician, not a diagnosis, a verdict, or a second opinion.

![Clinician portal, AI Flags tab for the synthetic patient Juniper Sample: a critical flag titled "Cancer patient with VTE history presents with new neurological symptom — elevated stroke risk" with its recommended action and Acknowledge, Resolve and Dismiss controls, above an info flag noting the language-model review was unavailable](docs/demo/screenshots/12-clinician-juniper-critical-flag.png)

*Synthetic demo data; research software, not for clinical use. More in [Screenshots](#screenshots).*

## Why CareBridge

*The scenario below is synthetic. It is the seeded test case used to exercise rule `ONCO-VTE-NEURO-001` end to end.*

A cancer patient with a known DVT history presents with a new headache. Her oncologist adjusts her chemo. Her interventional radiologist checks her IVC filter. Neither has the other's note in front of them. The combination — malignancy-driven hypercoagulability, established venous thromboembolism, and new neurological symptoms — spans three specialties, and no single specialty's chart view puts the three side by side.

CareBridge encodes that combination as a deterministic rule. When it matches, the system raises a flag carrying its severity, its rationale, and the `rule_id` that produced it, and routes it to a clinician. The clinician reads the basis, decides, and records the decision. Nothing is ordered, changed, or dismissed without them.

What distinguishes the approach:

- **Deterministic rules first, LLM second.** Known dangerous patterns are pure functions over a patient-context snapshot, evaluated synchronously before any LLM call. They are auditable, reproducible, and independent of model behavior. The LLM pass handles nuance the rules cannot encode — and never acts on its own.
- **Explainable by construction.** Every flag carries a human-readable `rationale`. Rule flags carry a stable `rule_id` traceable to source code; LLM flags record `model_id` and `prompt_version`, and the redacted prompt is persisted, so a reviewer can reconstruct why a flag exists. The mechanisms are itemized in [`docs/cds-exemption.md`](docs/cds-exemption.md).
- **Human review is enforced, not aspirational.** `requires_human_review` defaults to `true` on AI-generated flags, a clinician must record a reason to dismiss or resolve a flag, and the patient portal never surfaces AI flags.
- **Cross-specialty context, not threshold alerts.** Rules evaluate the patient's recorded cross-specialty context — diagnoses, medications, vitals, symptoms together — not just the latest chart entry, which is the gap single-value EHR alerts leave open.
- **Synthetic scenarios as fixtures.** Seeded synthetic patients exercise each rule end to end, so the safety behavior is testable in CI without ever touching real data.

For the explicit PostgreSQL connection contract, separate migration injection,
operator preflight and current qualification limits, see
[PostgreSQL connections](docs/postgresql-connections.md). Bundled development remains
the quick-start baseline; customer-managed topologies are not yet qualified.

## Screenshots

These come from the one-command synthetic demo (`pnpm demo`, walkthrough in
[`docs/demo/README.md`](docs/demo/README.md)). Every patient, clinician and record
shown is invented; `pnpm demo:verify` regenerates the images.

| Patient portal | Clinician writes a note | Rule fires from the note |
| --- | --- | --- |
| [![Patient dashboard for a synthetic patient: details, vitals and active medications](docs/demo/screenshots/02-patient-dashboard.png)](docs/demo/screenshots/02-patient-dashboard.png) | [![New SOAP note for a synthetic patient with the chief complaint "New persistent headache"](docs/demo/screenshots/14-clinician-thistle-note.png)](docs/demo/screenshots/14-clinician-thistle-note.png) | [![The same critical stroke-risk flag, raised for the second synthetic patient seconds after the note was saved](docs/demo/screenshots/16-clinician-thistle-flag-raised.png)](docs/demo/screenshots/16-clinician-thistle-flag-raised.png) |

## Quick Start

### Prerequisites

- [Node.js](https://nodejs.org) 20+
- [pnpm](https://pnpm.io) 9.15.4 (`npm install -g pnpm@9.15.4`)
- [Docker](https://docker.com) and Docker Compose

### Setup

Run these commands from the repository root. Root migration, seed, maintenance
and Turbo service commands do not automatically load `.env`. Use an already-exported
deployment environment, or explicitly source only a trusted, shell-compatible file
as shown below. Sourcing executes shell code; quote values as needed and define
referenced variables before use (for example, `REDIS_PASSWORD` before `REDIS_URL`).

```bash
# 1. Clone the repo
git clone https://github.com/blamechris/carebridge.git
cd carebridge

# 2. Install dependencies
pnpm install

# 3. Configure environment
cp .env.example .env
# Edit .env: set ANTHROPIC_API_KEY, and generate PHI_ENCRYPTION_KEY —
# it is left empty in .env.example and services throw on boot without it:
#   openssl rand -hex 32
# DATABASE_URL, REDIS_URL, and JWT_SECRET ship with working local-dev defaults.
# Source only your trusted, shell-compatible .env.
set -a
. ./.env
set +a

# 4. Start PostgreSQL + Redis
docker-compose up -d

# 5. Run migrations
pnpm db:migrate

# 6. Seed development data
pnpm db:seed

# 7. Start everything
pnpm dev
```

### Running Services

After `pnpm dev`:

| Service | URL |
|---------|-----|
| API Gateway | http://localhost:4000 |
| API Health | http://localhost:4000/health |
| Clinician Portal | http://localhost:3000 |
| Patient Portal | http://localhost:3001 |
| Clinician Bridge | http://localhost:3002 |

### Dev Accounts

All accounts are synthetic and use password `password123`.

| Email | Role | Specialty |
|-------|------|-----------|
| `dr.smith@carebridge.dev` | Physician | Hematology/Oncology |
| `dr.jones@carebridge.dev` | Specialist | Interventional Radiology |
| `nurse.rachel@carebridge.dev` | Nurse | Oncology |
| `patient@carebridge.dev` | Patient | — |

---

## Architecture Overview

CareBridge is a TypeScript fullstack monorepo. All clinical data mutations flow through an event queue where a hybrid rules engine and LLM review evaluate the patient's recorded cross-specialty context — not just the latest chart entry.

```
Clinician enters data
        │
        ▼
   API Gateway (tRPC)
        │
        ▼
 Clinical services (vitals, labs, meds, notes)
        │    saves to PostgreSQL
        │    emits to Redis queue
        ▼
  AI Oversight Worker (BullMQ)
        │
        ├──► Deterministic rules (cross-specialty patterns, drug interactions, critical values)
        │         └──► Immediate critical flags
        │
        └──► LLM review (Claude API — full patient context)
                  └──► Nuanced clinical flags
        │
        ▼
 Notifications → Clinician Portal (flags dashboard)
```

### Status

This is an active development project. Statuses are coarse; the issue tracker reflects current work.

| Component | Status |
|-----------|--------|
| DB schema + migrations | Complete |
| Seed data (DVT scenario) | Complete |
| AI oversight rules engine | Complete |
| AI oversight LLM review | Complete |
| clinical-data service | Complete |
| clinical-notes service | Complete |
| api-gateway | Complete |
| auth service | Complete |
| patient-records service | Complete |
| notifications service | In progress |
| fhir-gateway service | In progress |
| scheduling service | In progress |
| clinician-portal UI | In progress |
| patient-portal UI | In progress |
| clinician-bridge app | In progress (MVP) |

---

## Documentation

The deeper design and policy docs — where most of the decisions actually live:

| Document | What it covers |
|----------|----------------|
| [`MISSION.md`](MISSION.md) | Why the project exists and the class of clinical failure it targets |
| [`docs/cds-exemption.md`](docs/cds-exemption.md) | Regulatory positioning: the four non-device CDS criteria, independent-review mechanisms, approved language |
| [`docs/hipaa-retention.md`](docs/hipaa-retention.md) | Audit-log immutability and 7-year retention policy |
| [`docs/fhir-interop.md`](docs/fhir-interop.md) | FHIR R4 identifier namespace and interop conventions |
| [`docs/patient-education-url-check.md`](docs/patient-education-url-check.md) | Run and triage the curated patient-education URL check |
| [`docs/golden-eval.md`](docs/golden-eval.md) | Record-and-replay eval harness for the clinical-review prompt builder |
| [`docs/ai-prompt-editing.md`](docs/ai-prompt-editing.md) | How versioned prompts are edited and reviewed |
| [`docs/phi-key-rotation.md`](docs/phi-key-rotation.md) | PHI encryption-key rotation procedure |
| [`docs/clinician-bridge-mvp.md`](docs/clinician-bridge-mvp.md) | Scope of the bedside clinician-bridge app |
| [`LAUNCH-CHECKLIST.md`](LAUNCH-CHECKLIST.md) | Gates that must pass before any patient-facing deployment |
| [`docs/records/`](docs/records/) | Durable investigation and decision records |

---

## Monorepo Structure

```
carebridge/
├── packages/               # Shared libraries
│   ├── shared-types        # Canonical TypeScript types for the entire system
│   ├── db-schema           # Drizzle ORM schema, migrations, DB connection
│   ├── validators          # Zod schemas for all API input validation
│   ├── medical-logic       # Vital danger zones, lab validation, trend analysis
│   ├── ai-prompts          # Versioned Claude prompts + context builder
│   └── fhir-utils          # FHIR R4 format converters
│
├── services/               # Backend microservices
│   ├── api-gateway         # tRPC entrypoint, auth middleware, audit log (port 4000)
│   ├── clinical-data       # Vitals, labs, medications, procedures CRUD + event emission
│   ├── clinical-notes      # SOAP/Progress note templates, versioning, signing
│   ├── ai-oversight        # Rules engine + LLM review + flag management
│   ├── auth                # JWT authentication + session management
│   ├── patient-records     # Patient demographics + care team management
│   ├── notifications       # Alert delivery (in-app, email, SMS)
│   ├── fhir-gateway        # FHIR R4 import/export
│   └── scheduling          # Appointment scheduling
│
├── apps/
│   ├── clinician-portal    # Next.js 15 app for physicians and nurses (port 3000)
│   ├── patient-portal      # Next.js 15 app for patients (port 3001)
│   └── clinician-bridge    # Bedside record-handoff app (MVP in progress)
│
├── tooling/
│   ├── seed/               # Database seeding with DVT scenario patient
│   └── scripts/            # CLI utilities
│
├── docker-compose.yml      # PostgreSQL 16 + Redis 7
├── turbo.json              # Turborepo task orchestration
└── pnpm-workspace.yaml
```

---

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Monorepo | [Turborepo](https://turbo.build) + pnpm workspaces |
| Language | TypeScript (strict mode, ESM) |
| Backend framework | [Fastify](https://fastify.dev) |
| API layer | [tRPC](https://trpc.io) |
| Frontend | [Next.js 15](https://nextjs.org) + React 19 |
| Database ORM | [Drizzle ORM](https://orm.drizzle.team) |
| Database | PostgreSQL 16 |
| Job queue | [BullMQ](https://bullmq.io) + Redis 7 |
| Validation | [Zod](https://zod.dev) |
| AI review | [Claude API](https://anthropic.com) (`@anthropic-ai/sdk`) |

---

## Packages

### `@carebridge/shared-types`
Single source of truth for all TypeScript interfaces. No runtime dependencies — pure types only.

Key exports: `Vital`, `Medication`, `LabPanel`, `LabResult`, `ClinicalFlag`, `ClinicalEvent`, `Patient`, `User`, `UserRole`, `FlagSeverity`, `FlagStatus`, and more.

### `@carebridge/db-schema`
Drizzle ORM schema covering all entities, plus the database connection helper and migration runner.

Tables: `patients`, `diagnoses`, `allergies`, `care_team_members`, `users`, `sessions`, `vitals`, `lab_panels`, `lab_results`, `medications`, `med_logs`, `procedures`, `clinical_notes`, `note_versions`, `clinical_flags`, `review_jobs`, `notifications`, `fhir_resources`

### `@carebridge/validators`
Zod schemas for every API input. Used by services for input validation and by frontend for form validation.

### `@carebridge/medical-logic`
Clinical validation utilities:
- **`VITAL_DANGER_ZONES`** — per-type min/max/critical ranges (e.g., O2 sat critical below 85%)
- **`validateVital(type, value)`** — returns warnings + errors
- **`isCriticalVital(type, value)`** — boolean for rules engine
- **`validateLabResult(testName, value)`** — flags out-of-range values
- Trend analysis utilities (rising/falling/stable direction detection)

### `@carebridge/ai-prompts`
Versioned Claude prompts. The system prompt instructs the model to identify cross-specialty clinical concerns (not diagnose), respond in structured JSON, and filter out already-managed conditions.

Key exports:
- `CLINICAL_REVIEW_SYSTEM_PROMPT` — the core prompt
- `buildReviewPrompt(context)` — assembles patient context into the user message
- `parseReviewResponse(response)` — parses JSON response into `LLMFlagOutput[]`
- `PROMPT_VERSION` — semantic version for tracking prompt iterations

### `@carebridge/fhir-utils`
FHIR R4 format converters between CareBridge types and standard FHIR resources (Patient, Observation, Medication, DiagnosticReport).

---

## Services

### `api-gateway` — Port 4000
Fastify server that hosts the tRPC router. Handles authentication middleware (JWT validation), audit logging for all requests, and CORS.

Routes: `GET /health`, `POST /trpc/*`

### `clinical-data`
All clinical data CRUD: vitals, labs, medications, procedures. After every write, emits a `ClinicalEvent` to the Redis `clinical-events` queue for async AI review.

tRPC namespaces: `vitals.*`, `labs.*`, `medications.*`, `procedures.*`

### `clinical-notes`
Structured clinical documentation with template support. Notes are versioned and become immutable after signing.

Templates: **SOAP** (Subjective / Objective / Assessment / Plan), **Progress Note**

tRPC namespaces: `notes.*`, `templates.*`

Emits `note.saved` and `note.signed` events to the clinical-events queue.

### `ai-oversight`
The core safety layer. Has three components:

**Rules engine** — deterministic cross-specialty pattern detection:

| Rule ID | Pattern | Severity |
|---------|---------|----------|
| `ONCO-VTE-NEURO-001` | Cancer + VTE + neurological symptom | CRITICAL |
| `ANTICOAG-BLEED-001` | Anticoagulation + bleeding symptoms | CRITICAL |
| `CHEMO-NEUTRO-FEVER-001` | Chemotherapy + fever | CRITICAL |
| `RENAL-NSAID-001` | Renal impairment + NSAID use | WARNING |
| `CARDIAC-FLUID-001` | Heart failure + fluid overload symptoms | WARNING |
| `DIABETES-STEROID-001` | Diabetes + corticosteroid | WARNING |

Additional rule files cover critical vital values and drug-drug interactions.

**AI review service** — when rules don't fire (or in addition to them), the service assembles full patient context and calls the Claude API. Response is parsed into structured `ClinicalFlag` records.

**BullMQ worker** — subscribes to the `clinical-events` Redis queue with concurrency 5 and a 10-jobs/min rate limit to stay within API quotas.

tRPC namespaces: `flags.*`, `reviews.*`

### `auth`
JWT-based authentication with session tracking. Handles login, logout, signup, token refresh, and current-user lookup.

### `patient-records`
Patient enrollment and demographics. Manages the care team (add/remove providers, track specialties).

### `notifications`
Alert delivery via in-app, email, and SMS channels. BullMQ workers handle async delivery with retry logic.

### `fhir-gateway`
FHIR R4 import/export. Export converts CareBridge records to a FHIR Bundle; import converts FHIR resources into CareBridge types.

### `scheduling`
Appointment scheduling — create/read appointments by patient or provider.

---

## Apps

### `clinician-portal` — Port 3000
Next.js 15 app for physicians, nurses, and care coordinators. Uses tRPC client + React Query for data fetching. Under active development: patient list and chart pages, note entry, inbox, messages, schedule, and settings, plus the flag-review workflow (dismissing or resolving a flag requires a recorded reason) and vitals trend charting.

### `patient-portal` — Port 3001
Next.js 15 app for patients. Under active development: appointments (booking, rescheduling, cancellation), labs, symptom tracking, messages, notes, refill requests, and health summary views. The patient portal does not surface AI flags.

### `clinician-bridge`
Early-stage MVP for a bedside record handoff: a family caregiver hands a captured patient record to a clinician via a pair code and short-lived session, without the clinician needing an EHR or CareBridge account. Scope is defined in [`docs/clinician-bridge-mvp.md`](docs/clinician-bridge-mvp.md); the pair-code form, relay endpoints, and session route have landed.

---

## Environment Variables

Cross-reference: rotation procedure for every value below tagged "secret" is
`docs/phi-key-rotation.md`; the 2026-04 exposure question is closed (see issue #135).

### Required to boot

| Variable | Description | Example |
|----------|-------------|---------|
| `DATABASE_URL` | PostgreSQL connection string | `postgresql://carebridge:carebridge_dev@localhost:5432/carebridge` |
| `JWT_SECRET` | Secret for signing JWTs (auth tokens). Throws on missing | any long random string (secret) |
| `PHI_ENCRYPTION_KEY` | 64-char hex (32 bytes) for AES-256 PHI column encryption. Throws on missing | `openssl rand -hex 32` (secret) |
| `ANTHROPIC_API_KEY` | Claude API key for the AI oversight review pipeline | `sk-ant-...` (secret) |

### Required in production

| Variable | Description | Example |
|----------|-------------|---------|
| `SESSION_SECRET` | Cookie-signing secret. Throws when `NODE_ENV=production` | any long random string (secret) |
| `PHI_HMAC_KEY` | HMAC key for MRN index lookups. Throws when `NODE_ENV=production` | `openssl rand -hex 32` (secret) |
| `REDIS_PASSWORD` | Required when the Redis instance has AUTH enabled | (secret) |

### Required for key rotation

| Variable | Description | Example |
|----------|-------------|---------|
| `PHI_ENCRYPTION_KEY_PREVIOUS` | Prior PHI key during rotation; missing means rows encrypted under the old key cannot be decrypted | `openssl rand -hex 32` (secret) |
| `REFRESH_TOKEN_HMAC_KEY` | Signs refresh tokens. Falls back to `SESSION_SECRET` if unset, so production deployments should set both explicitly | (secret) |

### Redis connection (alternative to `REDIS_URL`)

| Variable | Description | Default |
|----------|-------------|---------|
| `REDIS_URL` | Single-string connection URL | (none) |
| `REDIS_HOST` | Host when not using `REDIS_URL` | `localhost` |
| `REDIS_PORT` | Port | `6379` |
| `REDIS_TLS` | `"true"` to require TLS | `"false"` |

### Operational / observability

| Variable | Description | Default |
|----------|-------------|---------|
| `NODE_ENV` | Toggles production-strict checks (SESSION_SECRET / PHI_HMAC_KEY enforcement) | `development` |
| `LOG_LEVEL` | Structured log verbosity | `info` |
| `API_HOST` / `API_PORT` | Gateway bind address / port | `0.0.0.0` / `4000` |
| `HEALTH_PORT` | ai-oversight worker health check port | `4001` |
| `NOTIFICATION_HEALTH_PORT` | notifications worker health check port | `4002` |
| `SCHEDULING_HEALTH_PORT` | scheduling reminder worker health check port | `4003` |
| `CORS_ORIGIN` | Allowed origin for the gateway CORS plugin | none (locked down) |

### Clinical-rule tuning

| Variable | Description | Default |
|----------|-------------|---------|
| `OPIOID_CRITICAL_RATIO` | Excess-over-cap ratio at which opioid daily-dose flags escalate warning → critical. Tune for deployment context: hospice/palliative may raise to 2.0+; outpatient CDC-calibrated stays at default. | `1.2` |
| `NON_OPIOID_CRITICAL_RATIO` | Same gradient for NSAID / analgesic daily-dose flags. Hepatic-clinic deployments may want 1.5. | `2.0` |

Invalid overrides fall back to default and log a structured `invalid_ratio_override` warning so the misconfiguration surfaces in CI / startup logs. Rejected forms: non-decimal-literal strings (including partial-numerics like `"2.0x"`, locale-typos like `"2,0"`, scientific notation `"1e3"`, sign-prefix `"+1.5"`), values ≤ 1.0 (collapsed warning band), and values > 10 (catches decimal-point typos like `OPIOID_CRITICAL_RATIO=120` intended as `1.20`, which would otherwise silently disable critical escalation). Flag rationale surfaces the active value when an override is in effect.

### Dev-mode flags

| Variable | Description | Example |
|----------|-------------|---------|
| `CAREBRIDGE_DEV_AUTH` | Set to `"true"` (with `NODE_ENV != production`) to enable the `x-dev-user-id` header bypass for local development | `"true"` |
| `NEXT_PUBLIC_API_URL` | Browser-side API base URL injected into Next.js apps | `http://localhost:4000` |
| `TEST_DATABASE_URL` | Separate database URL for integration tests that need a real Postgres | `postgresql://...` |

---

## Development Workflow

For contribution scope, branches, pull requests, validation, and review expectations,
see [CONTRIBUTING.md](CONTRIBUTING.md).

### Key Commands

```bash
pnpm dev             # Start all services + apps (persistent, hot reload)
pnpm build           # Build all packages, services, apps
pnpm test            # Root Node checks, then workspace tests
pnpm typecheck       # TypeScript type checking across all packages
pnpm lint            # ESLint across all packages

pnpm db:generate     # Generate Drizzle migrations from schema changes
pnpm db:migrate      # Apply pending migrations
pnpm db:seed         # Re-seed development data

pnpm clean           # Remove all dist/ directories
```

The root Node stage includes the operator-command checks. After
[installing the workspace dependencies](#setup) with the pinned pnpm version,
run those checks on their own from the repository root. They use temporary
fixtures and run without the app, PostgreSQL, or Redis.

```bash
node --test scripts/operator-commands.test.mjs
```

### Build Pipeline

Turborepo manages the build graph. Packages are built before the services that depend on them, and services are built before apps. The `dev` task runs persistently with no cache.

```
packages/* → services/* → apps/*
```

### Adding a Migration

1. Edit `packages/db-schema/src/schema/` to modify tables
2. Run `pnpm db:generate` to generate the migration SQL
3. Run `pnpm db:migrate` to apply it

### Adding a Clinical Rule

Rules live in `services/ai-oversight/src/rules/`. Add a new rule to `cross-specialty.ts` (or a new file) following the existing pattern:

```typescript
{
  id: "RULE-ID-001",
  evaluate(context: ReviewContext): RuleResult | null {
    // return null if rule doesn't apply
    // return { severity, category, summary, rationale, suggested_action } if it does
  }
}
```

Rules are evaluated synchronously before the LLM review, so they fire with zero additional latency.

### Code Conventions

See [Code conventions in CONTRIBUTING.md](CONTRIBUTING.md#code-conventions) for
TypeScript, ESM, functional style, dates, UUIDs, and workspace imports.

### Commit Format

See [Commit format in CONTRIBUTING.md](CONTRIBUTING.md#commit-format) for the
required format, supported types/scopes, and examples.

---

## Testing the AI Oversight System

The seed data creates **Margaret Chen** — a synthetic patient, fabricated for testing,
with a fabricated MRN and no relationship to any real person — a 67-year-old with:
- Stage III breast cancer (Capecitabine / Xeloda)
- DVT, right lower extremity (IVC filter placed Feb 2026)
- Enoxaparin (Lovenox) anticoagulation — LMWH is preferred over warfarin
  for cancer-associated thrombosis per ASCO / ASH guidance
- Ondansetron (Zofran) PRN for chemo-induced nausea

To trigger rule `ONCO-VTE-NEURO-001`:

1. Log in as `dr.smith@carebridge.dev`
2. Open Margaret Chen's chart
3. Create a clinical note documenting a new headache symptom
4. Save (do not need to sign)
5. The AI oversight worker will pick up the `note.saved` event from the queue
6. Rule evaluation: cancer ✓ + VTE ✓ + neurological symptom ✓ → fires
7. A **CRITICAL** flag appears in the clinician portal:
   - *"Cancer patient with known VTE presenting with neurological symptoms — elevated stroke risk"*
   - Suggested action: urgent neurology evaluation, CT head / CTA

---

## Database Schema

```
Authentication
  users              id, email, password_hash, name, role, specialty, department
  sessions           id, user_id, token, expires_at

Patients
  patients           id, name, dob, mrn, insurance, primary_provider_id
  diagnoses          id, patient_id, icd10_code, description, status, onset_date
  allergies          id, patient_id, allergen, reaction, severity
  care_team_members  id, patient_id, provider_id, role, specialty

Clinical Data
  vitals             id, patient_id, type, value, unit, recorded_at
  lab_panels         id, patient_id, panel_name, ordered_by, collected_at
  lab_results        id, panel_id, test_name, value, unit, flag, reference_range
  medications        id, patient_id, name, dose, unit, route, frequency, status
  med_logs           id, medication_id, administered_at, administered_by, dose
  procedures         id, patient_id, name, cpt_code, status, performed_at

Documentation
  clinical_notes     id, patient_id, type, content, signed_by, signed_at, version
  note_versions      id, note_id, version_num, content, created_at

AI Oversight
  clinical_flags     id, patient_id, source, severity, category, summary,
                     rationale, suggested_action, status, rule_id,
                     acknowledged_by, resolved_by, dismiss_reason,
                     model_id, prompt_version
  review_jobs        id, patient_id, status, rules_fired, flags_generated,
                     prompt_tokens, completion_tokens, elapsed_ms,
                     redacted_prompt

Notifications
  notifications      id, recipient_id, recipient_type, type, content, status

FHIR
  fhir_resources     id, patient_id, resource_type, resource_id, content, imported_at
```

---

## Key Architecture Decisions

**Event-driven AI review** — Decouples data entry from AI processing. Clinicians don't wait for the LLM. BullMQ handles retries, rate limiting, and backpressure automatically.

**Deterministic rules before LLM** — Known patterns (drug interactions, critical vital values, the cross-specialty patterns above) fire immediately with zero LLM cost or latency. The LLM handles nuanced cases that rules can't encode.

**Versioned prompts** — `@carebridge/ai-prompts` tracks prompt versions like code. This enables A/B testing, regression testing when model versions change, and controlled rollbacks if a new prompt produces worse output.

**tRPC end-to-end** — Shared types between frontend and backend without a codegen step. Type errors in API calls surface at compile time.

**Drizzle ORM** — Schema-as-code with type inference. Migrations are plain SQL generated from the schema diff, not magic ORM transformations.

---

## Security

To report a vulnerability, see [`SECURITY.md`](SECURITY.md). Please do not open a
public issue for security reports.

## License

MIT — see [`LICENSE`](LICENSE).

---

## Dedication

*For Lisa C. Bowen.*

This project exists because of her — and because of what the medical system failed to do for her.

Lisa was Chris's mother. She was let down by a system that was fragmented, inattentive, and too slow to connect the dots across her care. She died not from a condition that was untreatable, but from one that was unnoticed. The gaps between specialties, the missed signals, the absence of anyone looking at the full picture — these are not rare failures. They happen every day, to people whose names we never learn.

CareBridge is Chris's answer to that. Not as a tribute built in grief and set aside, but as a working system built to surface exactly the kind of clinical gaps that took her life. Every rule in the AI oversight engine, every cross-specialty alert, every flag raised before a patient falls through the cracks — it is all built with her in mind.

No matter how large this system grows, no matter how many institutions or professionals use it, this will always be where it came from: a son who lost his mother to neglect, and decided to build something that might keep that from happening to someone else.

*Lisa C. Bowen. Remembered in every line of this codebase.*
