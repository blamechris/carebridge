"use client";

import { useRef, useState } from "react";
import { modalOverlay, modalCard, btnGhost, inputBase } from "./styles";
import { useModalFocusTrap } from "@/lib/use-modal-focus-trap";

export interface CancelAppointmentModalProps {
  appointmentId: string;
  heading?: string;
  confirmLabel?: string;
  isCancelling?: boolean;
  onConfirm: (payload: { appointmentId: string; reason: string }) => void;
  onClose: () => void;
}

export function CancelAppointmentModal({
  appointmentId,
  heading = "Cancel appointment",
  confirmLabel = "Confirm cancel",
  isCancelling = false,
  onConfirm,
  onClose,
}: CancelAppointmentModalProps) {
  const [reason, setReason] = useState("");
  const trimmed = reason.trim();
  const isValid = trimmed.length > 0;
  const canSubmit = isValid && !isCancelling;
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap(true, dialogRef, onClose);

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    onConfirm({ appointmentId, reason: trimmed });
  }

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      style={modalOverlay}
      role="dialog"
      aria-modal="true"
      aria-labelledby="cancel-appt-heading"
    >
      <form role="form" aria-label={heading} onSubmit={handleSubmit} style={modalCard}>
        <h2 id="cancel-appt-heading" style={{ margin: "0 0 0.5rem", fontSize: "1.1rem" }}>{heading}</h2>
        <p style={{ margin: "0 0 1rem", color: "#bbb", fontSize: "0.85rem" }}>
          Please tell your care team why you&rsquo;re cancelling. This helps them follow up if you still need care.
        </p>
        <label htmlFor="cancel-reason" style={{ display: "block", marginBottom: 6, fontSize: "0.8rem", color: "#999" }}>
          Reason (required)
        </label>
        <textarea id="cancel-reason" value={reason} onChange={(e) => setReason(e.target.value)}
          readOnly={isCancelling} rows={4} style={{ ...inputBase, width: "100%", resize: "vertical" }}
          placeholder="e.g., Scheduling conflict, feeling better, travel" />
        {isCancelling && <p role="status">Cancelling appointment…</p>}
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: "1rem" }}>
          <button type="button" tabIndex={0} onClick={onClose} style={btnGhost}>Close</button>
          <button type="submit" tabIndex={0} disabled={!isValid} aria-disabled={!canSubmit} style={{
            padding: "8px 16px",
            backgroundColor: canSubmit ? "#ef4444" : "#333",
            border: "none", borderRadius: 6,
            color: canSubmit ? "#fff" : "#666",
            cursor: canSubmit ? "pointer" : "not-allowed",
            fontSize: "0.85rem",
          }}>
            {confirmLabel}
          </button>
        </div>
      </form>
    </div>
  );
}
