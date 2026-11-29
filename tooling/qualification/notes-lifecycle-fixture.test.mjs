import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const manifestText = readFileSync(new URL("./notes-lifecycle-fixture.json", import.meta.url), "utf8");
const fixture = JSON.parse(manifestText);
const { actors, template, baseline, browser, race, expected, coverage_gaps } = fixture;
const templateSource = readFileSync(
  new URL("../../services/clinical-notes/src/templates/progress.ts", import.meta.url),
  "utf8",
);
const creationSource = readFileSync(
  new URL("../../apps/clinician-portal/app/notes/new/page.tsx", import.meta.url),
  "utf8",
);
const observerSource = readFileSync(new URL("./notes-lifecycle-observe.sql", import.meta.url), "utf8")
  .replace(/^--.*$/gm, "");

function assertKeys(value, keys) {
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  assert.deepEqual(Object.keys(value).sort(), keys.split(" ").sort());
}

test("fixture targets only the synthetic seed case and role aliases", () => {
  assertKeys(fixture, "issue patient actors template baseline browser race expected coverage_gaps");
  assert.equal(fixture.issue, 1367);
  assert.deepEqual(fixture.patient, { seed: "dvt", mrn: "MCH-2026-0042" });
  assert.deepEqual(actors, {
    author: { role: "physician", assignment: "attending" },
    cosigner: { role: "specialist", assignment: "consulting" },
  });

  assert.doesNotMatch(manifestText, /(?:https?|postgres(?:ql)?|redis):\/\/|@/i);
  assert.doesNotMatch(manifestText, /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/i);
  assert.doesNotMatch(
    manifestText,
    /\b(?:password|passphrase|credential|private[_-]key|api[_-]key|access[_-]token|session[_-]secret|authorization)\b/i,
  );
});

test("field paths, visible labels, and baseline provenance match product source", () => {
  assertKeys(template, "type fields");
  assert.equal(template.type, "progress");
  assertKeys(template.fields, "edited untouched newly_entered unentered");
  assertKeys(baseline, "edited untouched newly_entered unentered");
  assert.equal(baseline.newly_entered, null);
  assert.equal(baseline.unentered, null);

  // Read the literal section and field entries without loading application modules.
  const sectionPattern =
    /\{\s*key:\s*"([^"]+)",\s*label:\s*"([^"]+)",\s*fields:\s*\[((?:\s*\{[^{}]*\}\s*,?)*)\s*\]/g;
  const fieldPattern =
    /\{\s*key:\s*"([^"]+)",\s*label:\s*"([^"]+)",\s*value:\s*null,\s*field_type:\s*"(text|textarea)",\s*source:\s*"new_entry"/g;
  const sections = new Map(
    [...templateSource.matchAll(sectionPattern)].map(([, key, label, fields]) => [
      key,
      {
        label,
        textFields: new Map([...fields.matchAll(fieldPattern)].map(([, id, name]) => [id, name])),
      },
    ]),
  );

  const paths = new Set();
  for (const field of Object.values(template.fields)) {
    assertKeys(field, "section_key section_label field_key field_label");
    const section = sections.get(field.section_key);
    assert.ok(section, field.section_key);
    assert.equal(field.section_label, section.label);
    assert.ok(section.textFields.has(field.field_key), field.field_key);
    assert.equal(field.field_label, section.textFields.get(field.field_key));
    paths.add([field.section_key, field.field_key].join("."));
  }
  assert.equal(paths.size, 4, "fixture field paths must be distinct");

  const updateField = creationSource.match(/^\s*function updateField\([\s\S]*?^  \}/m)?.[0];
  assert.ok(updateField, "could not find the creation form's updateField function");
  const enteredSource = updateField.match(/\.source\s*=\s*"([^"]+)"/)?.[1];
  assert.equal(enteredSource, "modified");
  assert.equal(expected.history.edited_source, enteredSource);
  assert.equal(expected.history.untouched_source, enteredSource);
  assert.equal(expected.history.newly_entered_source, "new_entry");
  assert.equal(expected.history.unentered_source, "new_entry");
});

test("the cancellation, save, and stale submissions use distinct synthetic inputs", () => {
  assertKeys(browser, "cancel amend checks");
  assert.deepEqual(browser.checks, [
    "cancel_returns_to_cosigned_v1",
    "reopen_shows_baseline_and_empty_reason",
    "reload_after_save_shows_amended_v2",
  ]);
  assertKeys(race, "actor expected_version attempts successful_submissions stale_submissions stale_code");

  const { attempts } = race;
  assert.ok(Array.isArray(attempts));
  assert.equal(attempts.length, 2);
  assert.equal(race.successful_submissions, 1);
  assert.equal(race.stale_submissions, 1);
  assert.equal(race.stale_code, "CONFLICT");

  assertKeys(browser.cancel, "edited reason");
  assertKeys(browser.amend, "edited newly_entered reason");
  for (const attempt of attempts) {
    assertKeys(attempt, "edited reason");
  }
  const inputs = [browser.cancel, browser.amend, ...attempts];
  const markers = [baseline.edited, baseline.untouched, browser.amend.newly_entered];
  const reasons = new Set();
  for (const input of inputs) {
    assert.equal(typeof input.reason, "string");
    assert.match(input.reason, /^Synthetic fixture [a-z ]{1,100}\.$/);
    assert.equal(input.reason.trim(), input.reason);
    markers.push(input.edited);
    reasons.add(input.reason);
  }
  for (const marker of markers) {
    assert.equal(typeof marker, "string");
    assert.match(marker, /^CBQ-1367-[A-Z]+(?:-[A-Z]+)*$/);
  }
  assert.equal(new Set(markers).size, markers.length);
  assert.equal(reasons.size, inputs.length);
});

test("lifecycle, archival, and amendment metadata describe the same transition", () => {
  assertKeys(expected, "lifecycle current history amendment_event audit");
  const { lifecycle, current, history, amendment_event: event, audit } = expected;
  assert.ok(Array.isArray(lifecycle));
  assert.deepEqual(lifecycle.map((step) => step.status), ["draft", "signed", "cosigned", "amended"]);
  assert.deepEqual(lifecycle.map((step) => step.outbox_event), [
    "note.saved",
    "note.signed",
    "note.cosigned",
    "note.amended",
  ]);
  assert.deepEqual(lifecycle.map((step) => step.history_label), [
    "Draft snapshot",
    "Before signing",
    "Before cosigning",
    "Before amendment",
  ]);
  const [draft, signed, cosigned, amended] = lifecycle;
  for (const step of lifecycle) {
    assertKeys(step, "status version actor outbox_event history_label");
  }
  assert.equal(draft.version, 1);
  assert.equal(signed.version, draft.version);
  assert.equal(cosigned.version, draft.version);
  assert.equal(race.expected_version, cosigned.version);
  assert.equal(amended.version, cosigned.version + 1);

  assert.equal(draft.actor, "author");
  assert.equal(signed.actor, draft.actor);
  assert.equal(cosigned.actor, "cosigner");
  assert.equal(amended.actor, draft.actor);
  assert.equal(race.actor, amended.actor);

  assert.deepEqual(current, {
    signed_by: signed.actor,
    cosigned_by: cosigned.actor,
    edited_source: "modified",
    untouched_source: history.untouched_source,
    newly_entered_source: "modified",
    unentered_source: history.unentered_source,
  });
  assertKeys(
    history,
    "version snapshot edited_source untouched_source newly_entered_source unentered_source",
  );
  assert.equal(history.version, cosigned.version);
  assert.equal(history.snapshot, "baseline");
  assert.deepEqual(event, {
    amendedBy: amended.actor,
    reason_from: "successful_submission",
    previousVersion: cosigned.version,
    newVersion: amended.version,
  });

  assertKeys(audit, "cosign amend");
  assert.deepEqual(audit.cosign, {
    procedure_name: "clinicalNotes.cosign",
    actor: cosigned.actor,
    details: { cosigned_by: current.cosigned_by },
  });
  assert.deepEqual(audit.amend, {
    procedure_name: "clinicalNotes.amend",
    actor: amended.actor,
    details: {
      amended_by: event.amendedBy,
      reason_from: event.reason_from,
      old_status: cosigned.status,
      new_status: amended.status,
      previous_version: event.previousVersion,
      new_version: event.newVersion,
    },
  });
});

test("coverage gaps stay explicit in the fixture", () => {
  assert.deepEqual(coverage_gaps, {
    carried_forward: "no_portal_creation_path",
    rollback_after_archive: "requires_separately_approved_disposable_postgresql_qualification",
  });
});

test("observer source keeps read-only bounds and quotes external psql parameters", () => {
  const metaCommands = [...observerSource.matchAll(/^\\(\S+)/gm)].map(([, command]) => command);
  assert.deepEqual(
    [...new Set(metaCommands)].sort(),
    ["echo", "else", "endif", "gset", "if", "set"],
  );
  assert.match(observerSource, /^\\set ON_ERROR_STOP on$/m);
  assert.match(
    observerSource,
    /BEGIN READ ONLY;\s+SET LOCAL statement_timeout = '5s';\s+SET LOCAL lock_timeout = '2s';/,
  );
  assert.doesNotMatch(
    observerSource,
    /^\s*(?:INSERT|UPDATE|DELETE|GRANT|REVOKE|CREATE|ALTER|DROP|TRUNCATE|COPY|CALL|MERGE)\b/im,
  );

  const guards = new Set();
  const quoted = new Set();
  const internal = new Set();
  for (const [, guard, literal, bare] of observerSource.matchAll(
    /(?<!:):(?:\{\?([a-z_]+)\}|'([a-z_]+)'|([a-z_]+))/g,
  )) {
    if (guard) guards.add(guard);
    if (literal) quoted.add(literal);
    if (bare) internal.add(bare);
  }
  assert.deepEqual([...guards].sort(), [
    "amendment_reason", "author_id", "cosigned_at", "cosigner_id", "fixture_prefix",
    "note_id", "patient_id", "run_started_at", "signed_at",
  ]);
  assert.deepEqual(quoted, guards);
  assert.deepEqual([...internal].sort(), ["cbnl_pass", "cbnl_report", "cbnl_target_ok"]);
});

test("observer source scopes the note results and gates its success marker", () => {
  const sql = observerSource.replace(/\s+/g, " ");
  const lifecycle = expected.lifecycle;
  const finalStage = lifecycle.at(-1);
  const audit = expected.audit.amend;
  const requiredClauses = [
    "current_database() = :'fixture_prefix' || '_source'",
    "FROM public.clinical_notes WHERE id = :'note_id'",
    "FROM public.note_versions WHERE note_id = :'note_id'",
    "WHERE resource_type = 'clinical_note' AND resource_id = :'note_id'",
    "FROM public.failed_clinical_events WHERE patient_id = :'patient_id' "
      + "AND event_payload -> 'data' ->> 'resourceId' = :'note_id'",
    "template_type = '" + template.type + "' AND status = '" + finalStage.status
      + "' AND version = " + finalStage.version,
    "signed_by = :'author_id' AND cosigned_by = :'cosigner_id'",
    "signed_at = :'signed_at' AND cosigned_at = :'cosigned_at'",
    "bool_and(version = " + expected.history.version + " AND length(sections) > 0",
    "procedure_name = '" + audit.procedure_name + "'",
    "detail ->> 'reason' = :'amendment_reason'",
    "detail ->> 'old_status' = '" + audit.details.old_status
      + "' AND detail ->> 'new_status' = '" + audit.details.new_status + "'",
    "detail ->> 'previous_version' = '" + audit.details.previous_version
      + "' AND detail ->> 'new_version' = '" + audit.details.new_version + "'",
    "note_count = 1 AND current_matches AND history_count = " + lifecycle.length + " AND history_matches",
    "AND cosign_audit_count = 1 AND amend_audit_count = 1",
    "AND cosign_audit_matches AND amend_audit_matches AND note_outbox_count = 0 AS cbnl_pass",
  ];
  for (const step of lifecycle) {
    requiredClauses.push(
      "count(*) FILTER (WHERE lifecycle_event = '" + step.status
        + "' AND saved_by = :'" + step.actor + "_id') = 1",
    );
  }
  for (const clause of requiredClauses) {
    assert.ok(sql.includes(clause), clause);
  }
  assert.match(
    observerSource,
    /\\if :cbnl_pass\nCOMMIT;\n\\echo CBNL_OBSERVER_OK\n\\else\nDO \$\$ BEGIN RAISE EXCEPTION /,
  );
  assert.equal(observerSource.match(/\bCBNL_OBSERVER_OK\b/g)?.length, 1);
});
