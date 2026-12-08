# Synthetic note lifecycle fixture

This fixture supplies repeatable inputs and expected observations for ordinary
clinician lifecycle acceptance of #1367. It is separate from the product change.
Its offline checks establish fixture consistency; browser, PostgreSQL, event and
audit acceptance remain unobserved until an approved supervised run records them.

- [Invented inputs and expectations](../tooling/qualification/notes-lifecycle-fixture.json)
- [Source-only checks](../tooling/qualification/notes-lifecycle-fixture.test.mjs)
- [Read-only final-state observer](../tooling/qualification/notes-lifecycle-observe.sql)

## Environment prerequisites

An operator must supply a separately approved disposable PostgreSQL 16 and Redis
environment, the ordinary application stack and two isolated browser sign-ins.
Use the existing [local qualification profile](postgresql-local-qualification.md)
as the environment contract. Provisioning, starting processes, database writes,
browser execution and failure induction are outside this fixture's offline check.
This document does not authorize an action refused in another session.

The environment must already contain the repository's invented DVT seed patient
with MRN `MCH-2026-0042`, and two active clinicians assigned to that patient:
`author` is the seeded physician; `cosigner` is the seeded specialist. Bind their
actual UUIDs and the patient UUID privately for this run. Existing assignments
are a prerequisite; this fixture adds no users, sessions, roles, grants or access
assignments. Do not run the seed again against an existing database. An operator
with approval for a fresh environment may use the existing seed once before the
trial. No credential, real patient record or environment file belongs in evidence.

The operator must approve a configuration with external providers disabled and
no paid calls. Leave AI-oversight and outbound notification workers stopped;
ordinary event enqueue still needs Redis. Capture enqueue metadata through an
already approved observer. No worker completion, LLM review, notification delivery
or external integration is covered by this trial.

Use an isolated candidate containing reviewed #1367 head
`4fdc6d607948d9fb4731c390137e6fe585b6b326` and this fixture commit. Record both SHAs,
the exact combined tree, lockfile digest, dependency provenance, PostgreSQL patch,
browser version and run start/end UTC. Do not edit the existing #1367 worktree.
Re-run acceptance if product source changes; main alone lacks the pending UI.

## Offline check

From the repository root, with the installed Node runtime:

```sh
node --test tooling/qualification/notes-lifecycle-fixture.test.mjs
```

This reads only committed fixture/template/source text, uses Node built-ins and
does not load application modules, dependencies, credentials or environment files.
The root `pnpm test` also includes it. No portal, database or queue is started.

## Browser lifecycle

1. Record a UTC run start before creating notes. In the author's browser select
   the synthetic patient and the `Progress` template. Enter the manifest's
   `baseline` values into `Assessment` and `Plan Changes`; leave `Interval Events`
   and `Next Appointment` unentered. Use `Save Draft` once. Record the returned
   note UUID. Do not edit/resave the draft: that would add an archive and
   increment its version, invalidating this case's counts.
2. Confirm draft v1 and one `Draft snapshot`. Use `Sign Note` and confirm the
   dialog. Record `signed_at` from the ordinary note response before continuing;
   confirm signed v1 and `Before signing` history.
3. In the cosigner's separate sign-in open the same note, use `Cosign Note` and
   confirm. Record `cosigned_at` from the ordinary response. Confirm cosigned v1,
   the two distinct actors and `Before cosigning` history.
4. Return to the author's browser and fully reload this note. Confirm cosigned
   v1 with the recorded cosigner identity/timestamp before opening `Amend Note`;
   another browser's mutation may leave this browser's cache at signed v1.
   Enter the manifest's canceled value and reason, then `Cancel`. Require
   cosigned v1 with no extra history or
   amendment event/audit. Reopen: both original markers must remain and the
   reason must be empty. Enter the actual amendment Assessment value, populate
   `Next Appointment` with the manifest's `browser.amend.newly_entered` marker,
   enter the amendment reason, then use `Save Amendment` once.
5. Reload through the ordinary application. Confirm amended v2, the new Assessment
   marker, the new Next Appointment marker, the untouched Plan Changes marker
   and unchanged signer/cosigner data.
   Expand every history entry, including the four entries sharing v1. Each must
   retain the original markers. Record the original and amended field `source`
   values through the normal note response: entered fields already have source
   `modified` in the new-note editor. Both archive markers retain that source;
   the untouched, unentered `Interval Events` remains null with `new_entry`.
   Every archive must retain null/`new_entry` for Next Appointment; the current
   Next Appointment must have the new marker/`modified`. This is the positive
   provenance transition witness. The amended Assessment is `modified`, and
   every untouched field keeps its captured provenance.

The portal has no ordinary carry-forward creation flow. Do not fabricate a
`carried_forward` field in the database to claim browser coverage. Existing
component regressions cover that source value; an approved fixture creation path
is still needed for integrated carried-forward provenance acceptance.

## Pending refresh and stale editors

Use separate fresh notes with the same create/sign/cosign baseline; record each
UUID separately. Never reuse the lifecycle note for these cases.
Before opening each amendment editor, fully reload its note and confirm cosigned
v1 and the cosigner metadata in that browser. Both stale editors must capture
that same v1 baseline before either submits.

- **Pending refresh/cancel:** an approved browser test controller must fail the
  logical ordinary note refresh after a conflict, then hold its manual retry.
  The shared QueryClient uses `retry: 1`: fail both HTTP attempts of that initial
  logical read with a transient error, preserving the cached note. Keep editor A
  open on cosigned v1; editor B commits one amendment. A submits its captured v1
  and receives CONFLICT. Fail both attempts of A's resulting `getById` refresh,
  then wait for the mutation to settle. Require the refresh warning, retained
  draft/reason and disabled saving. Click `Retry note refresh`, hold that read,
  click `Cancel`, then release the read. The canceled editor must remain closed, the winner's
  v2 must appear, and no extra amendment/history may appear. Reopening must use
  the winner's content/version. This fixture provides no interception or failure
  hook; without a separately approved controller, mark this case **NOT RUN**.
- **Two stale v1 submissions:** open two isolated author editors before either
  saves and enter the two manifest race values/reasons. For a manual run, keep
  both browser windows visible side by side from the v1 baseline through both
  submissions. Returning to a backgrounded editor can trigger a refresh. An
  already approved browser controller can also preserve the opportunity for both
  editors to submit their captured v1.

  If the losing editor's v1 request never reaches the server, mark stale-server
  rejection **NOT RUN** and repeat with a fresh synthetic note. An early refresh
  to v2 can disable Save before that editor sends its request. Require two
  actual amendment requests carrying `expectedVersion: 1`, one success and one
  server `CONFLICT`. Reload and compare the live text with the successful response.
  Require one durable v2 winner, one amendment archive, one amendment event, and
  one domain audit entry.

  Run only in the separately approved disposable environment. Any request
  interception or database observation needs separate approval for that scope.
  A manual run can establish stale-editor rejection. An approved controller can
  establish overlapping submissions, but timing alone cannot prove PostgreSQL
  row-lock contention because the transaction ends before event enqueue and
  gateway audit finish. Mark lock contention **NOT RUN** unless separately
  approved database observation establishes it.

A stale conflict is detected before archiving. It does not prove rollback after
an archive succeeds and the live update fails. That observation remains a gate
for #1367 and requires a separately approved disposable integration harness.
This bundle adds no trigger, grant change, database fault or runtime injector.

## PostgreSQL and ordinary effects

For the lifecycle note, use the existing fixture owner in a separate read-only
observer connection. Its libpq connection settings must already be bound by the
approved operator; no connection string or password appears in this command.
The following variables are run-local UUIDs, UTC times and invented text only.
`CBNL_SIGNED_AT` and `CBNL_COSIGNED_AT` are the exact pre-amendment response values.

```sh
psql -X -qAt -v ON_ERROR_STOP=1 \
  -v fixture_prefix="$CBQ_PREFIX" -v patient_id="$CBNL_PATIENT_ID" \
  -v note_id="$CBNL_NOTE_ID" -v author_id="$CBNL_AUTHOR_ID" \
  -v cosigner_id="$CBNL_COSIGNER_ID" -v signed_at="$CBNL_SIGNED_AT" \
  -v cosigned_at="$CBNL_COSIGNED_AT" -v run_started_at="$CBNL_RUN_STARTED_AT" \
  -v amendment_reason="$CBNL_AMENDMENT_REASON" \
  -f tooling/qualification/notes-lifecycle-observe.sql
```

Require exit 0 **and** `CBNL_OBSERVER_OK`; retain its boolean/count report. It
checks the named `cbq_<8 hex>_source` database/profile, current v2 metadata,
four v1 archives with exact events/actors, preserved signature times, one domain
cosign audit, one domain amendment audit with reason/transition, and no failed
event outbox row for that note. A mismatch emits diagnostics and exits nonzero.
It reads no names, credentials or decrypted content and changes no data.
Use it for the race note too, supplying the winning reason; this checks the same
final metadata, while the browser proves which text won.

Encrypted section ciphertext is nondeterministic. Nonempty ciphertext and row
counts cannot establish content or provenance: the browser/ordinary API must
independently show decrypted current and archived values. An empty outbox does
not establish successful enqueue. The approved Redis observer must separately record
one each of `note.saved`, `note.signed`, `note.cosigned`, `note.amended`, correlated
by the note resource ID. Check the cosigner/amender IDs and amendment reason,
`previousVersion: 1`, `newVersion: 2`. Retain only types/counts/match booleans.
The audit query checks explicit `clinicalNotes.cosign`/`clinicalNotes.amend`
domain rows. Separately record generic request audit success/failure observations;
do not assume those generic rows always carry a resource ID.

## Evidence and completion

Record each case as PASS, FAIL or NOT RUN with its product/fixture/combined
revision, run-local note alias, observations and limitations. Preserve failed
results alongside any corrected attempt. An offline pass and standard hosted CI
are source validation only. Keep #1367 in draft and its runtime requests open
until a separately authorized trial supplies the missing observations and review
dispositions. This fixture PR requests no deployment, issue closure or merge.
