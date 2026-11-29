\set ON_ERROR_STOP on
\set ECHO none
\set VERBOSITY terse

-- Read-only, final-state observer for one fresh synthetic lifecycle note.
-- Supply only run-local identifiers/timestamps and the synthetic reason.
\if :{?fixture_prefix}
\else
DO $$ BEGIN RAISE EXCEPTION 'CBNL_MISSING_FIXTURE_PREFIX'; END; $$;
\endif
\if :{?patient_id}
\else
DO $$ BEGIN RAISE EXCEPTION 'CBNL_MISSING_PATIENT_ID'; END; $$;
\endif
\if :{?note_id}
\else
DO $$ BEGIN RAISE EXCEPTION 'CBNL_MISSING_NOTE_ID'; END; $$;
\endif
\if :{?author_id}
\else
DO $$ BEGIN RAISE EXCEPTION 'CBNL_MISSING_AUTHOR_ID'; END; $$;
\endif
\if :{?cosigner_id}
\else
DO $$ BEGIN RAISE EXCEPTION 'CBNL_MISSING_COSIGNER_ID'; END; $$;
\endif
\if :{?signed_at}
\else
DO $$ BEGIN RAISE EXCEPTION 'CBNL_MISSING_SIGNED_AT'; END; $$;
\endif
\if :{?cosigned_at}
\else
DO $$ BEGIN RAISE EXCEPTION 'CBNL_MISSING_COSIGNED_AT'; END; $$;
\endif
\if :{?run_started_at}
\else
DO $$ BEGIN RAISE EXCEPTION 'CBNL_MISSING_RUN_STARTED_AT'; END; $$;
\endif
\if :{?amendment_reason}
\else
DO $$ BEGIN RAISE EXCEPTION 'CBNL_MISSING_AMENDMENT_REASON'; END; $$;
\endif

BEGIN READ ONLY;
SET LOCAL statement_timeout = '5s';
SET LOCAL lock_timeout = '2s';
SELECT
  :'fixture_prefix' ~ '^cbq_[0-9a-f]{8}$'
  AND current_database() = :'fixture_prefix' || '_source'
  AND session_user = current_user
  AND current_user::text = :'fixture_prefix' || '_migrator'
  AND current_setting('server_version_num')::integer BETWEEN 160000 AND 169999
  AND :'patient_id' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
  AND :'note_id' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
  AND :'author_id' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
  AND :'cosigner_id' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
  AND :'author_id' <> :'cosigner_id'
  AND length(btrim(:'amendment_reason')) > 0
  AND :'signed_at'::timestamptz >= :'run_started_at'::timestamptz
  AND :'cosigned_at'::timestamptz >= :'signed_at'::timestamptz AS cbnl_target_ok
\gset
\if :cbnl_target_ok
\else
DO $$ BEGIN RAISE EXCEPTION 'CBNL_TARGET_MISMATCH'; END; $$;
\endif

WITH current_note AS (
  SELECT * FROM public.clinical_notes WHERE id = :'note_id'
), history AS (
  SELECT * FROM public.note_versions WHERE note_id = :'note_id'
), domain_audit AS (
  SELECT user_id, patient_id, action, procedure_name, details::jsonb AS detail
  FROM public.audit_log
  WHERE resource_type = 'clinical_note' AND resource_id = :'note_id'
    AND success IS TRUE AND timestamp::timestamptz >= :'run_started_at'::timestamptz
    AND action IN ('cosign', 'amend')
), checks AS (
  SELECT
    (SELECT count(*) FROM current_note) AS note_count,
    (SELECT coalesce(bool_and(
      patient_id = :'patient_id' AND provider_id = :'author_id'
      AND template_type = 'progress' AND status = 'amended' AND version = 2
      AND signed_by = :'author_id' AND cosigned_by = :'cosigner_id'
      AND signed_at = :'signed_at' AND cosigned_at = :'cosigned_at'
      AND created_at::timestamptz >= :'run_started_at'::timestamptz
      AND length(sections) > 0
    ), false) FROM current_note) AS current_matches,
    (SELECT count(*) FROM history) AS history_count,
    (SELECT count(*) = 4
      AND count(*) FILTER (WHERE lifecycle_event = 'draft' AND saved_by = :'author_id') = 1
      AND count(*) FILTER (WHERE lifecycle_event = 'signed' AND saved_by = :'author_id') = 1
      AND count(*) FILTER (WHERE lifecycle_event = 'cosigned' AND saved_by = :'cosigner_id') = 1
      AND count(*) FILTER (WHERE lifecycle_event = 'amended' AND saved_by = :'author_id') = 1
      AND coalesce(bool_and(version = 1 AND length(sections) > 0
        AND saved_at::timestamptz >= :'run_started_at'::timestamptz), false)
      FROM history) AS history_matches,
    (SELECT count(*) FROM domain_audit WHERE action = 'cosign') AS cosign_audit_count,
    (SELECT count(*) FROM domain_audit WHERE action = 'amend') AS amend_audit_count,
    (SELECT coalesce(bool_and(
      patient_id = :'patient_id' AND user_id = :'cosigner_id'
      AND procedure_name = 'clinicalNotes.cosign'
      AND detail ->> 'cosigned_by' = :'cosigner_id'
    ), false) FROM domain_audit WHERE action = 'cosign') AS cosign_audit_matches,
    (SELECT coalesce(bool_and(
      patient_id = :'patient_id' AND user_id = :'author_id'
      AND procedure_name = 'clinicalNotes.amend'
      AND detail ->> 'amended_by' = :'author_id'
      AND detail ->> 'reason' = :'amendment_reason'
      AND detail ->> 'old_status' = 'cosigned' AND detail ->> 'new_status' = 'amended'
      AND detail ->> 'previous_version' = '1' AND detail ->> 'new_version' = '2'
    ), false) FROM domain_audit WHERE action = 'amend') AS amend_audit_matches,
    (SELECT count(*) FROM public.failed_clinical_events
      WHERE patient_id = :'patient_id'
        AND event_payload -> 'data' ->> 'resourceId' = :'note_id') AS note_outbox_count
)
SELECT to_jsonb(checks) AS cbnl_report,
  note_count = 1 AND current_matches AND history_count = 4 AND history_matches
  AND cosign_audit_count = 1 AND amend_audit_count = 1
  AND cosign_audit_matches AND amend_audit_matches
  AND note_outbox_count = 0 AS cbnl_pass
FROM checks
\gset
\echo :cbnl_report
\if :cbnl_pass
COMMIT;
\echo CBNL_OBSERVER_OK
\else
DO $$ BEGIN RAISE EXCEPTION 'CBNL_OBSERVATIONS_INCOMPLETE'; END; $$;
\endif
