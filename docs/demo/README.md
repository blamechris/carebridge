# CareBridge synthetic demo

Run CareBridge end to end on made-up patients with one command. Nothing real is
involved, nothing leaves your machine, and everything is deleted when you stop.

## Prerequisites

- Docker with the `docker compose` plugin, running
- Node.js 22 or newer (developed on 26)
- pnpm 9.15.4 (`corepack enable` picks it up from `package.json`)
- Free local ports: 3000, 3001, 4000, 4001, 4002, 4003, 55432 and 56379

## Start

```bash
pnpm demo
```

From a fresh clone this installs dependencies, builds, starts a disposable
Postgres and Redis, loads the synthetic data, and starts the services and both
portals. The first run takes a few minutes. When it is ready it prints the URLs,
the logins, and one machine-readable line:

```
DEMO_READY clinician=http://localhost:3000 patient=http://localhost:3001 api=http://localhost:4000 password=<generated> startup=<n>s
```

Restarts are much faster with `pnpm demo --skip-build`, which reuses the
previous portal build (the build lives in `.next-demo`, separate from `.next`).

## Logins

The password is generated for each run and printed when the stack is ready.
All demo emails use the reserved `demo.carebridge.test` domain.

| Who | Email | Portal |
| --- | --- | --- |
| Dr. Avery Placeholder (oncology) | `avery.placeholder@demo.carebridge.test` | clinician, http://localhost:3000 |
| Dr. Quinn Specimen (neurology) | `quinn.specimen@demo.carebridge.test` | clinician |
| Nora Fictional, RN | `nora.fictional@demo.carebridge.test` | clinician |
| Juniper Sample (patient) | `juniper.sample@demo.carebridge.test` | patient, http://localhost:3001 |

To pin the password (for scripted runs), set `DEMO_PASSWORD` in the environment of `pnpm demo`.

## Stop

Press Ctrl-C in the terminal running `pnpm demo`, or send it SIGTERM. Both stop
every process and remove the containers. From another shell:

```bash
pnpm demo:down
```

Logs for each process are in `tooling/demo/.run/logs/` (git-ignored).

## What is synthetic

Every name, identifier and record is invented. MRNs are `DEMO-0001` to
`DEMO-0004`, emails use `@demo.carebridge.test`, and phone numbers are in the
555-01xx range.

| Patient | Story |
| --- | --- |
| Juniper Sample (`DEMO-0001`) | Colon cancer, a leg clot, on enoxaparin, and a new headache. An open critical flag for rule `ONCO-VTE-NEURO-001` is pre-loaded. She also has labs, vitals, notes (one draft), messages and appointments. |
| Thistle Exemplar (`DEMO-0002`) | Lung cancer and a pulmonary embolism on apixaban, no flag. Save a note whose chief complaint is a headache and the same deterministic rule raises the flag within a couple of seconds. |
| Basil Mockingbird (`DEMO-0003`) | Diabetes and hypertension; fills out the patient list. |
| Wren Fabricated (`DEMO-0004`) | Asthma; fills out the patient list. |

The AI-oversight rules run offline. No API key is needed or used, and the demo
removes `ANTHROPIC_API_KEY` and other provider keys from every process it
starts. The language-model step is not available in the demo; the rule-based
flags are unaffected.

Both portals show a non-dismissible "Demo: synthetic data" banner while the demo
is running (`NEXT_PUBLIC_CAREBRIDGE_DEMO=synthetic`, set only by the launcher).

## Safety guard

The launcher and the demo seed each refuse to run unless all of these hold:

- `DATABASE_URL` points at a loopback host, port `55432`, database `carebridge_demo`, with no query parameters
- `NODE_ENV` is not `production` and `DATABASE_MODE` is not `managed`
- the database itself carries the comment `carebridge synthetic demo - disposable`, which only `tooling/demo/docker-compose.demo.yml` creates

The check lives in `tooling/demo/guard.ts` (unit tests in `guard.test.ts`).
The launcher also refuses to start if any of its ports is already in use, so it
cannot disturb another service. Postgres data lives on tmpfs and secrets are
generated per run in memory, so nothing persists after `pnpm demo:down`.

## Demo script

_To be written._
