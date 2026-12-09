"use client";

/**
 * AppointmentsPageInner — pure coordinator component.
 *
 * Data + mutation side-effects are injected as props so the component is
 * fully testable without tRPC. The page shell wires these to tRPC procs.
 *
 * Reschedule flow (#892): the coordinator collects the cancel reason AND
 * the new slot via the book wizard, then invokes the single-call
 * `onReschedule` prop which maps to the atomic
 * `scheduling.appointments.reschedule` tRPC procedure. This replaces the
 * previous cancel→book split that could leave the patient without an
 * appointment if the second call failed.
 */

import { useMemo, useRef, useState } from "react";
import { AppointmentList, type AppointmentRow } from "./appointment-list";
import {
  BookAppointmentModal, type BookPayload,
  type CareTeamProvider, type SlotOption,
} from "./book-appointment-modal";
import { CancelAppointmentModal } from "./cancel-appointment-modal";
import { AppointmentDetailView } from "./appointment-detail-view";

export interface ReschedulePayload {
  appointmentId: string;
  newStartTime: string;
  newEndTime: string;
  reason: string;
}

export interface AppointmentsPageInnerProps {
  patientId: string;
  appointments: AppointmentRow[];
  careTeam: CareTeamProvider[];
  onLoadSlots: (args: { providerId: string; date: string }) => Promise<SlotOption[]>;
  onBook: (args: BookPayload & { patientId: string }) => Promise<void>;
  onCancel: (args: { appointmentId: string; reason: string }) => Promise<void>;
  /**
   * Atomic reschedule (cancel old + book new in one transaction). When
   * omitted, the coordinator falls back to the legacy two-call flow so
   * existing callers keep working during rollout.
   */
  onReschedule?: (args: ReschedulePayload) => Promise<void>;
}

type Mode =
  | { kind: "idle" }
  | { kind: "book" }
  | { kind: "cancel" | "detail"; appointmentId: string }
  | { kind: "reschedule"; appointmentId: string; phase: "reason"; reason?: never }
  | { kind: "reschedule"; appointmentId: string; phase: "slot"; reason: string };

export function AppointmentsPageInner({
  patientId, appointments, careTeam, onLoadSlots, onBook, onCancel, onReschedule,
}: AppointmentsPageInnerProps) {
  const [mode, setMode] = useState<Mode>({ kind: "idle" });
  const [error, setError] = useState<string | null>(null);
  const [isConfirming, setIsConfirming] = useState(false);
  const confirmationInFlight = useRef(false);
  const [isCancelling, setIsCancelling] = useState(false);
  const cancellationInFlight = useRef(false);
  const showBookingModal = mode.kind === "book" ||
    (mode.kind === "reschedule" && mode.phase === "slot");

  const providerMap = useMemo(() => {
    const map: Record<string, string> = {};
    for (const p of careTeam) map[p.provider_id] = p.name;
    return map;
  }, [careTeam]);

  const activeAppointment = mode.kind !== "idle" && mode.kind !== "book"
    ? appointments.find((a) => a.id === mode.appointmentId) ?? null
    : null;

  const showCancellationModal = activeAppointment !== null && (mode.kind === "cancel" ||
    (mode.kind === "reschedule" && mode.phase === "reason"));

  async function handleCancelConfirm(args: { appointmentId: string; reason: string }) {
    if (cancellationInFlight.current) return;
    setError(null);

    // The atomic flow collects a reason here and sends it with the new slot.
    if (mode.kind === "reschedule" && onReschedule) {
      setMode({
        kind: "reschedule",
        appointmentId: args.appointmentId,
        phase: "slot",
        reason: args.reason,
      });
      return;
    }

    cancellationInFlight.current = true;
    setIsCancelling(true);
    try {
      await onCancel(args);
      setMode((currentMode) => {
        if (currentMode === mode) {
          return mode.kind === "reschedule" ? { kind: "book" } : { kind: "idle" };
        }
        // A reopened form for this appointment can no longer change it.
        const actsOnCancelledAppointment =
          (currentMode.kind === "cancel" || currentMode.kind === "reschedule") &&
          currentMode.appointmentId === args.appointmentId;
        return actsOnCancelledAppointment ? { kind: "idle" } : currentMode;
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to cancel appointment");
    } finally {
      cancellationInFlight.current = false;
      setIsCancelling(false);
    }
  }

  async function handleBookConfirm(payload: BookPayload) {
    if (confirmationInFlight.current) return;
    confirmationInFlight.current = true;
    setIsConfirming(true);
    setError(null);

    const isReschedule = mode.kind === "reschedule" && mode.phase === "slot" && onReschedule !== undefined;
    try {
      if (isReschedule) {
        await onReschedule({
          appointmentId: mode.appointmentId,
          newStartTime: payload.startTime,
          newEndTime: payload.endTime,
          reason: mode.reason,
        });
      } else {
        await onBook({ ...payload, patientId });
      }
      // The patient may have dismissed this wizard and opened another dialog.
      setMode((currentMode) => currentMode === mode ? { kind: "idle" } : currentMode);
    } catch (e) {
      const fallback = isReschedule ? "Failed to reschedule appointment" : "Failed to book appointment";
      setError(e instanceof Error ? e.message : fallback);
    } finally {
      confirmationInFlight.current = false;
      setIsConfirming(false);
    }
  }

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "1.25rem" }}>
        <h2 style={{ margin: 0, fontSize: "1.25rem" }}>My appointments</h2>
        <button type="button" onClick={() => setMode({ kind: "book" })} style={{
          padding: "8px 16px", backgroundColor: "#2563eb", border: "none",
          borderRadius: 6, color: "#fff", cursor: "pointer", fontSize: "0.85rem",
        }}>
          Book appointment
        </button>
      </div>

      {isConfirming && !showBookingModal && <p role="status">Saving appointment…</p>}
      {isCancelling && !showCancellationModal && <p role="status">Cancelling appointment…</p>}

      {error && (
        <div role="alert" style={{
          backgroundColor: "#7f1d1d", border: "1px solid #ef4444", borderRadius: 8,
          padding: "0.75rem 1rem", color: "#fca5a5", marginBottom: "1rem", fontSize: "0.85rem",
        }}>
          {error}
        </div>
      )}

      <AppointmentList
        appointments={appointments}
        providerMap={providerMap}
        onCancel={(id) => setMode({ kind: "cancel", appointmentId: id })}
        onReschedule={(id) =>
          setMode({ kind: "reschedule", appointmentId: id, phase: "reason" })
        }
        onViewDetail={(id) => setMode({ kind: "detail", appointmentId: id })}
      />

      {/* Book flow (standalone) AND reschedule slot picker both use the
          BookAppointmentModal; handleBookConfirm branches on `mode` to run
          either the `create` or the atomic `reschedule` call. */}
      {showBookingModal && (
        <BookAppointmentModal
          careTeam={careTeam}
          onLoadSlots={onLoadSlots}
          onConfirm={handleBookConfirm}
          isConfirming={isConfirming}
          onClose={() => setMode({ kind: "idle" })}
        />
      )}

      {showCancellationModal && activeAppointment && (
        <CancelAppointmentModal
          appointmentId={activeAppointment.id}
          heading={
            mode.kind === "reschedule" ? "Reschedule appointment" : "Cancel appointment"
          }
          confirmLabel={
            mode.kind === "reschedule" ? "Continue" : "Confirm cancel"
          }
          onConfirm={handleCancelConfirm}
          isCancelling={isCancelling}
          onClose={() => setMode({ kind: "idle" })}
        />
      )}

      {mode.kind === "detail" && activeAppointment && (
        <AppointmentDetailView appointment={activeAppointment}
          providerName={providerMap[activeAppointment.provider_id] ?? "Provider"}
          onClose={() => setMode({ kind: "idle" })} />
      )}
    </div>
  );
}
