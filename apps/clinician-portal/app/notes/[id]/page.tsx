"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useRef, useState, type FormEvent } from "react";
import {
  ROLE_PERMISSIONS,
  type ClinicalNote,
  type NoteField,
  type NoteLifecycleEvent,
  type NoteSection,
} from "@carebridge/shared-types";
import { NoteFieldInput } from "@/components/note-field-input";
import { trpc } from "@/lib/trpc";
import { AuthGuard } from "@/lib/auth-guard";
import { useAuth } from "@/lib/auth";

const archiveEventLabels: Record<NoteLifecycleEvent, string> = {
  draft: "Draft snapshot",
  signed: "Before signing",
  cosigned: "Before cosigning",
  amended: "Before amendment",
  unknown: "Unknown event",
};

function isUnavailableNoteError(error: {
  data?: { code?: string; httpStatus?: number } | null;
  meta?: Record<string, unknown>;
} | null): boolean {
  const code = error?.data?.code;
  const response = error?.meta?.response;
  const responseStatus = response instanceof Response ? response.status : undefined;
  return code === "UNAUTHORIZED" || code === "FORBIDDEN" || code === "NOT_FOUND" ||
    [error?.data?.httpStatus, responseStatus].some((status) =>
      status === 401 || status === 403 || status === 404,
    );
}

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

function renderFieldValue(field: NoteField): string {
  const v = field.value;
  if (v === null || v === undefined || v === "") return "—";
  if (Array.isArray(v)) return v.length === 0 ? "—" : v.join(", ");
  if (typeof v === "boolean") return v ? "Yes" : "No";
  return String(v);
}

function SectionView({ section }: { section: NoteSection }) {
  return (
    <div className="detail-card" style={{ marginBottom: 16 }}>
      <div className="detail-card-title">{section.label}</div>
      {section.fields.map((field) => (
        <div
          key={field.key}
          className="detail-row"
          style={{ alignItems: "flex-start", flexDirection: "column", gap: 4 }}
        >
          <span className="detail-label">{field.label}</span>
          <span
            className="detail-value"
            style={{ whiteSpace: "pre-wrap", color: "var(--text-primary)" }}
          >
            {renderFieldValue(field)}
          </span>
        </div>
      ))}
      {section.free_text && (
        <div className="detail-row" style={{ flexDirection: "column", gap: 4 }}>
          <span className="detail-label">Additional Notes</span>
          <span className="detail-value" style={{ whiteSpace: "pre-wrap" }}>
            {section.free_text}
          </span>
        </div>
      )}
    </div>
  );
}

function AmendmentForm({
  note,
  isPending,
  conflict,
  refreshFailed,
  error,
  onCancel,
  onSave,
}: {
  note: ClinicalNote;
  isPending: boolean;
  conflict: boolean;
  refreshFailed: boolean;
  error?: string;
  onCancel: () => void;
  onSave: (sections: NoteSection[], reason: string, expectedVersion: number) => void;
}) {
  const [sections, setSections] = useState(note.sections);
  const [baseVersion] = useState(note.version);
  const [reason, setReason] = useState("");
  const noteChanged = !isPending && note.version !== baseVersion;
  const canSave = !isPending && !noteChanged && !conflict && !refreshFailed &&
    reason.trim().length > 0;

  function updateSection(index: number, update: (section: NoteSection) => NoteSection) {
    setSections((current) =>
      current.map((section, sectionIndex) =>
        sectionIndex === index ? update(section) : section,
      ),
    );
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave) return;
    onSave(sections, reason.trim(), baseVersion);
  }

  return (
    <form aria-labelledby="amend-note-heading" onSubmit={submit}>
      <h2 id="amend-note-heading" className="detail-card-title">
        Amend Current Note
      </h2>
      <fieldset disabled={isPending} style={{ border: 0, padding: 0, minWidth: 0 }}>
        {sections.map((section, sectionIndex) => (
          <section
            key={section.key}
            aria-label={section.label}
            className="detail-card"
            style={{ marginBottom: 16 }}
          >
            <h3 className="detail-card-title">{section.label}</h3>
            {section.fields.map((field, fieldIndex) => (
              <div
                key={field.key}
                className="detail-row"
                style={{ flexDirection: "column", gap: 4 }}
              >
                <NoteFieldInput
                  field={field}
                  onChange={(value) =>
                    updateSection(sectionIndex, (current) => ({
                      ...current,
                      fields: current.fields.map((entry, index) =>
                        index === fieldIndex ? { ...entry, value, source: "modified" } : entry,
                      ),
                    }))
                  }
                />
              </div>
            ))}
            <label
              className="detail-row detail-label"
              style={{ flexDirection: "column", gap: 4 }}
            >
              Additional Notes
              <textarea
                className="search-input"
                value={section.free_text ?? ""}
                maxLength={50000}
                onChange={(event) => {
                  const freeText = event.target.value;
                  updateSection(sectionIndex, (current) => ({ ...current, free_text: freeText }));
                }}
              />
            </label>
          </section>
        ))}
        <div className="detail-card" style={{ marginBottom: 16 }}>
          <label
            className="detail-row detail-label"
            style={{ flexDirection: "column", gap: 4 }}
          >
            Amendment Reason (required)
            <textarea
              className="search-input"
              value={reason}
              required
              maxLength={2000}
              onChange={(event) => setReason(event.target.value)}
            />
          </label>
          <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={!canSave}
            >
              {isPending ? "Saving Amendment..." : "Save Amendment"}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel}>
              Cancel
            </button>
          </div>
          {(noteChanged || error) && (
            <p role="alert" style={{ color: "var(--critical)", marginTop: 8 }}>
              {noteChanged
                ? "The note has a newer version. Cancel and reopen the amendment to use it."
                : error}
            </p>
          )}
        </div>
      </fieldset>
    </form>
  );
}

function NoteDetailContent({ noteId }: { noteId: string }) {
  const { user } = useAuth();
  const [isEditing, setIsEditing] = useState(false);
  const actionInFlight = useRef(false);

  const utils = trpc.useUtils();
  const noteQuery = trpc.notes.getById.useQuery({ id: noteId });
  const patientQuery = trpc.patients.getById.useQuery(
    { id: noteQuery.data?.note.patient_id ?? "" },
    { enabled: !!noteQuery.data?.note.patient_id },
  );

  async function refreshNote() {
    const patientId = noteQuery.data?.note.patient_id;
    await Promise.all([
      utils.notes.getById.invalidate({ id: noteId }),
      patientId ? utils.notes.getByPatient.invalidate({ patientId }) : undefined,
    ]);
  }

  const signMutation = trpc.notes.sign.useMutation({ onSuccess: refreshNote });
  const cosignMutation = trpc.notes.cosign.useMutation({ onSuccess: refreshNote });
  const amendMutation = trpc.notes.amend.useMutation({
    onError: async (error) => {
      if (error.data?.code === "CONFLICT") {
        await noteQuery.refetch();
      }
    },
    onSuccess: async () => {
      await refreshNote();
      setIsEditing(false);
    },
  });

  if (noteQuery.isLoading) {
    return <div style={{ padding: 24, color: "var(--text-muted)" }}>Loading note...</div>;
  }

  if (!noteQuery.data || isUnavailableNoteError(noteQuery.error)) {
    return (
      <div style={{ padding: 24, color: "var(--critical)" }}>
        Failed to load note, or note not found.
      </div>
    );
  }

  const { note, versions } = noteQuery.data;
  const patient = patientQuery.data;
  const canManageNote = !!user && ROLE_PERMISSIONS[user.role]?.includes("sign:notes");
  const isDraft = note.status === "draft";
  const showAmendment = isEditing && canManageNote && !isDraft;
  const isPending =
    signMutation.isPending || cosignMutation.isPending || amendMutation.isPending;
  const refreshFailed = noteQuery.isError;
  const noteActionDisabled = !canManageNote || isPending || refreshFailed;
  const mutationError = signMutation.error?.message ?? cosignMutation.error?.message;

  async function runAction(action: () => Promise<unknown>) {
    if (noteActionDisabled || actionInFlight.current) return;
    actionInFlight.current = true;
    try {
      await action();
    } catch {
      // The mutation error is shown beside its controls.
    } finally {
      actionInFlight.current = false;
    }
  }

  function handleSign() {
    if (actionInFlight.current) return;
    if (!confirm("Sign this note? Signed notes become part of the permanent record.")) {
      return;
    }
    // The gateway wrapper derives the signer from ctx.user.id on the server
    // side to prevent signature spoofing, so `signed_by` is no longer part
    // of the input. See fix(notes) in PR #372.
    void runAction(() => signMutation.mutateAsync({ noteId }));
  }

  function handleCosign() {
    if (actionInFlight.current) return;
    if (!confirm("Cosign this note? The cosignature becomes part of the permanent record.")) {
      return;
    }
    void runAction(() => cosignMutation.mutateAsync({ noteId }));
  }

  return (
    <>
      <div style={{ marginBottom: 8 }}>
        <Link href="/notes" style={{ fontSize: 12, color: "var(--text-muted)" }}>
          &larr; Back to Notes
        </Link>
      </div>

      <div className="page-header">
        <h1 className="page-title" style={{ textTransform: "uppercase" }}>
          {note.template_type} Note
        </h1>
        <p className="page-subtitle">
          {patient ? (
            <>
              Patient: <Link href={`/patients/${note.patient_id}`}>{patient.name}</Link>
              {patient.mrn ? ` (${patient.mrn})` : ""}
            </>
          ) : (
            `Patient: ${note.patient_id}`
          )}
        </p>
      </div>

      {refreshFailed && (
        <div className="detail-card" style={{ marginBottom: 16 }}>
          <p role="status">Could not refresh the note. Retry to load the latest version.</p>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={noteQuery.isFetching}
            onClick={() => void noteQuery.refetch()}
          >
            {noteQuery.isFetching ? "Refreshing note..." : "Retry note refresh"}
          </button>
        </div>
      )}

      <div className="detail-card" style={{ marginBottom: 16 }}>
        <div className="detail-card-title">Note Metadata</div>
        <div className="detail-row">
          <span className="detail-label">Status</span>
          <span className="detail-value">
            <span
              className={
                note.status === "signed" || note.status === "cosigned"
                  ? "badge badge-success"
                  : "badge"
              }
            >
              {note.status.toUpperCase()}
            </span>
          </span>
        </div>
        <div className="detail-row">
          <span className="detail-label">Current Version</span>
          <span className="detail-value">v{note.version}</span>
        </div>
        <div className="detail-row">
          <span className="detail-label">Author</span>
          <span className="detail-value" style={{ fontFamily: "monospace", fontSize: 12 }}>
            {note.provider_id}
          </span>
        </div>
        <div className="detail-row">
          <span className="detail-label">Created</span>
          <span className="detail-value">{formatDate(note.created_at)}</span>
        </div>
        {note.signed_at && (
          <div className="detail-row">
            <span className="detail-label">Signed</span>
            <span className="detail-value">
              {formatDate(note.signed_at)}
              {note.signed_by ? ` by ${note.signed_by}` : ""}
            </span>
          </div>
        )}
        {note.cosigned_at && (
          <div className="detail-row">
            <span className="detail-label">Cosigned</span>
            <span className="detail-value">
              {formatDate(note.cosigned_at)}
              {note.cosigned_by ? ` by ${note.cosigned_by}` : ""}
            </span>
          </div>
        )}
        <div style={{ marginTop: 12, display: "flex", flexWrap: "wrap", gap: 8 }}>
          {isDraft && (
            <button
              className="btn btn-primary btn-sm"
              onClick={handleSign}
              disabled={noteActionDisabled}
              aria-describedby={canManageNote ? undefined : "note-action-roles"}
            >
              {signMutation.isPending ? "Signing..." : "Sign Note"}
            </button>
          )}
          {note.status === "signed" && (
            <button
              className="btn btn-primary btn-sm"
              onClick={handleCosign}
              disabled={noteActionDisabled || showAmendment}
              aria-describedby={canManageNote ? undefined : "note-action-roles"}
            >
              {cosignMutation.isPending ? "Cosigning..." : "Cosign Note"}
            </button>
          )}
          {!isDraft && (
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => {
                cosignMutation.reset();
                setIsEditing(true);
              }}
              disabled={noteActionDisabled || showAmendment}
              aria-describedby={canManageNote ? undefined : "note-action-roles"}
            >
              Amend Note
            </button>
          )}
        </div>
        {!canManageNote && (
          <p id="note-action-roles" style={{ marginTop: 8, color: "var(--text-muted)", fontSize: 12 }}>
            Signing, cosigning, and amending notes require a physician, specialist, or administrator.
          </p>
        )}
        {mutationError && (
          <p role="alert" style={{ color: "var(--critical)", fontSize: 12, marginTop: 8 }}>
            {mutationError}
          </p>
        )}
      </div>

      {showAmendment ? (
        <AmendmentForm
          note={note}
          isPending={amendMutation.isPending}
          conflict={amendMutation.error?.data?.code === "CONFLICT"}
          refreshFailed={refreshFailed}
          error={amendMutation.error?.message}
          onCancel={() => {
            amendMutation.reset();
            setIsEditing(false);
          }}
          onSave={(sections, reason, expectedVersion) => {
            void runAction(() => amendMutation.mutateAsync({
              noteId,
              sections,
              reason,
              expectedVersion,
            }));
          }}
        />
      ) : (
        <section aria-labelledby="current-note-heading">
          <h2 id="current-note-heading" className="detail-card-title">Current Note</h2>
          {note.sections.map((section) => (
            <SectionView key={section.key} section={section} />
          ))}
        </section>
      )}

      {versions.length > 0 && (
        <section className="detail-card" aria-labelledby="version-history-heading">
          <h2 id="version-history-heading" className="detail-card-title">Version History</h2>
          {versions.map((v) => (
            <details
              key={`${v.version}-${v.lifecycle_event}-${v.saved_at}`}
              className="list-item"
            >
              <summary style={{ cursor: "pointer" }}>
                Archived <span>v{v.version}</span> · {archiveEventLabels[v.lifecycle_event]}
                <span className="detail-label">
                  {" · "}{formatDate(v.saved_at)} · {v.saved_by}
                </span>
              </summary>
              <div style={{ marginTop: 8 }}>
                {v.sections.map((section) => (
                  <SectionView key={section.key} section={section} />
                ))}
              </div>
            </details>
          ))}
        </section>
      )}
    </>
  );
}

export default function NoteDetailPage() {
  const { id } = useParams<{ id: string }>();
  return (
    <AuthGuard>
      <NoteDetailContent key={id} noteId={id} />
    </AuthGuard>
  );
}
