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

Press Ctrl-C in the terminal running `pnpm demo`. That stops every process and
removes the containers. Don't `kill` the `pnpm` process itself: pnpm does not
pass SIGTERM on, so the launcher keeps running. From another shell, use:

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

The guard is only as strong as that marker: it proves the target looks like the
demo database, not who created it. Anything listening on loopback port `55432`
under the name `carebridge_demo` with that comment would pass, for example an
SSH tunnel to another server set up to match. Don't point the demo at anything
you would mind losing.

## Demo script

About ten minutes, in two halves: the patient's view, then the clinician's. Every
step below is walked by `pnpm demo:verify`, which saves the numbered screenshots
in [`screenshots/`](screenshots/). Run it once beforehand; it proves the path works
on your machine and leaves fresh screenshots (it uses its own throwaway stack).

**Before you start** (1 min)

1. `pnpm demo` (or `pnpm demo --skip-build` if you have run it before) and wait for the `DEMO_READY` line. Copy the printed password.
2. Open two browser windows side by side: patient portal on http://localhost:3001 and clinician portal on http://localhost:3000. Use a normal window each; sign-in is per browser profile, so use a second profile or a private window for the clinician if you share one.
3. Keep the browser on this computer's timezone. Appointments are seeded at clinic hours in this machine's timezone.

> Say: "Everything you will see is made up. These are invented people on a throwaway database that disappears when I stop it. No real data, no outside services."

### Part 1: the patient (about 4 minutes)

| # | Do | Say | What it proves | Screenshot |
| --- | --- | --- | --- | --- |
| 1 | Show the patient sign-in page. Point at the orange banner. | "Both apps carry a banner that cannot be dismissed, so nobody mistakes this for real records." | The synthetic-data banner is on every screen, starting at login. | [01](screenshots/01-patient-login.png) |
| 2 | Sign in as `juniper.sample@demo.carebridge.test`. | "Juniper is 65, in treatment for colon cancer, and was recently found to have a clot in her left leg." | Patient dashboard: her details, MRN `DEMO-0001`, vitals, and active medications (enoxaparin, a blood thinner, and capecitabine, her chemotherapy). | [02](screenshots/02-patient-dashboard.png) |
| 3 | Click **Open Appointments**. | "She can see what is coming up and reschedule or cancel herself." | Upcoming and past visits at the demo clinic, with the neurology consult already booked. | [03](screenshots/03-patient-appointments.png) |
| 4 | Back to the dashboard, click **View Lab Results**. | "Her D-dimer, a clotting marker, is 720; the normal ceiling is 500. Her white cells and hemoglobin are low, as expected on chemotherapy." | Labs are shown with reference ranges and an H/L marker. | [04](screenshots/04-patient-labs.png) |
| 5 | Back to the dashboard, click **Open Messages**, open **New headache**. | "Two days ago she wrote to her care team about a headache behind her eyes. The reply tells her to stop ibuprofen because of her blood thinner and gives clear 911 instructions." | Secure messaging between patient and care team. | [05](screenshots/05-patient-message-thread.png) |
| 6 | Open the symptoms page (`/symptoms`). Choose *Neurological*, enter "since Monday" and "The headache is worse this morning and I feel a little dizzy", then **Submit Observation**. | "She can also log how she feels between visits, and her care team sees it." | The portal accepts and confirms a patient-reported symptom. | [06](screenshots/06-patient-symptom-reported.png) |

### Part 2: the clinician (about 6 minutes)

Switch to the clinician window.

| # | Do | Say | What it proves | Screenshot |
| --- | --- | --- | --- | --- |
| 7 | Show the clinician sign-in page, then sign in as `avery.placeholder@demo.carebridge.test`. | "This is Dr. Placeholder, Juniper's oncologist. Same banner here." | Banner on the clinician app too. | [07](screenshots/07-clinician-login.png) |
| 8 | Click **Patients**. | "Her panel of four patients." | Patient list with names, MRNs and dates of birth. | [08](screenshots/08-clinician-patients.png) |
| 9 | Click **Schedule**. If the date box does not show today's date, type today's date in it. | "Today she sees Thistle at 9 and Juniper at 10, for the new headache." | Today's appointments in normal clinic hours. | [09](screenshots/09-clinician-schedule.png) |
| 10 | Open Juniper from **Patients**. | "Cancer, a clot in the leg, a sulfa allergy, and her care team." | The chart overview: diagnoses, allergies, care team. | [10](screenshots/10-clinician-juniper-overview.png) |
| 11 | Click the **Labs** tab. | "The same D-dimer the patient saw." | Clinician and patient see the same results. | [11](screenshots/11-clinician-juniper-labs.png) |
| 12 | Click the **AI Flags** tab. | "The safety net. Nobody asked it a question. It saw a cancer patient with a clot and a new headache and raised a critical flag: elevated stroke risk, get neurology and imaging, and be careful with contrast because she is on a blood thinner." | A critical AI-oversight flag with a recommended action. The flag is pre-loaded for Juniper. | [12](screenshots/12-clinician-juniper-critical-flag.png) |
| 13 | Click **Inbox (AI Flags)**. | "All flags across her patients land in one inbox, with Acknowledge, Resolve and Dismiss." | The flag workflow. | [13](screenshots/13-clinician-inbox.png) |

### Part 3: live trigger (about 2 minutes)

Thistle has lung cancer and a pulmonary embolism, takes apixaban, and has no flag. We will cause one.

| # | Do | Say | What it proves | Screenshot |
| --- | --- | --- | --- | --- |
| 14 | Click **Notes**, **New Note**. Pick *Thistle Exemplar (DEMO-0002)*, leave the SOAP template, and type "New persistent headache" as the Chief Complaint. | "Dr. Placeholder sees Thistle and writes a routine note. The complaint is a new headache." | Nothing is staged; this is the real note form. | [14](screenshots/14-clinician-thistle-note.png) |
| 15 | Click **Save Draft**. | "Saved as a draft." | The note is stored. | [15](screenshots/15-clinician-thistle-note-saved.png) |
| 16 | Open Thistle from **Patients**, **AI Flags** tab; click another tab and back every few seconds. The flag shows up within a few seconds. | "Same situation as Juniper, and the rule caught it from the note alone, in seconds." | The rule engine reads new notes and raises a critical flag live. | [16](screenshots/16-clinician-thistle-flag-raised.png) |
| 17 | Click **Inbox (AI Flags)**. | "Now both patients are in the inbox." | Two critical flags. | [17](screenshots/17-clinician-inbox-two-critical.png) |

### Close (30 seconds)

> Say: "What you saw was real software on invented data: the patient portal, the clinician portal, the API and the safety rules. What you did not see, and what is not part of this demo: real patients or records, connections to a hospital record system, email or text delivery, or the language-model review that adds a second opinion on top of the rules. That step is switched off here, so the inbox shows a small grey notice that the AI review was unavailable. The rules you watched fire run with no AI at all."

Stop with Ctrl-C in the `pnpm demo` terminal; everything is deleted.

### Presenter notes: where the demo routes around known issues

These are known product issues, not demo bugs. The script avoids them; do not click into them live.

- **Patient pages that bounce to login when opened by URL.** `/notes`, `/health-info`, `/health-summary` and `/labs` send you back to sign-in if you type the address. Reach labs with the dashboard button (as in step 4) and do not show the patient **Notes** page. `/appointments`, `/messages` and `/symptoms` can be opened directly.
- **Rate limit.** The API gateway allows 100 requests a minute per address. A person never hits it; the automated run does, so it waits between sections. If you see "Unable to transform response from server" or are suddenly sent to sign-in, wait about 20 seconds and try again.
- **Clinician login card** sits a little off-centre, and the clinician inbox labels patients as "Patient 2c6eb801" rather than by name. Say "this is the flagged patient" and open the chart from the Patients list.
- **Schedule date.** The schedule's date box starts on today's date in UTC, so in the evening (Pacific time) it shows tomorrow. Type today's date, as in step 9.
- **Extra info flag.** Each patient with a flag also gets an "AI review unavailable" info flag, because the language-model step is deliberately off. It is expected.
- **Patient "Upcoming" list** hides a visit once its time has passed, so Juniper's "today" visit may sit under Past if you present in the afternoon.

### Check the path automatically

```bash
pnpm demo:verify                # fresh stack, walks steps 1-17, tears down, exit code 0 on success
pnpm demo:verify --skip-build   # same, reusing the previous portal build
```

It starts its own throwaway stack (it will refuse if the demo ports are busy), runs the Playwright spec in `tooling/demo/e2e/`, rewrites `docs/demo/screenshots/`, and always tears the stack down. It takes under two minutes once built, most of it a deliberate pause for the rate limit. The browser is pinned to this machine's timezone (override with `DEMO_TIMEZONE`). The first run needs the Playwright Chromium build; run `pnpm --filter @carebridge/demo exec playwright install chromium` once if it is missing.
