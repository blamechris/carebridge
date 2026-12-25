/**
 * @vitest-environment jsdom
 *
 * BookAppointmentModal wizard: provider -> type -> slot -> confirm.
 */
import React from "react";
import { describe, it, expect, afterEach, vi } from "vitest";
import { render, cleanup, screen, fireEvent } from "@testing-library/react";

import {
  BookAppointmentModal, type CareTeamProvider, type SlotOption,
} from "@/components/appointments/book-appointment-modal";

const careTeam: CareTeamProvider[] = [
  { provider_id: "prov-smith", name: "Dr. Smith", specialty: "Hematology", role: "primary" },
  { provider_id: "prov-jones", name: "Dr. Jones", specialty: "Radiology", role: "specialist" },
];

const slots: SlotOption[] = [
  { start: "2026-04-20T15:00:00.000Z", end: "2026-04-20T15:30:00.000Z", available: true },
  { start: "2026-04-20T15:30:00.000Z", end: "2026-04-20T16:00:00.000Z", available: false },
  { start: "2026-04-20T16:00:00.000Z", end: "2026-04-20T16:30:00.000Z", available: true },
];

function renderModal(over: Partial<React.ComponentProps<typeof BookAppointmentModal>> = {}) {
  const props = {
    careTeam,
    onLoadSlots: vi.fn().mockResolvedValue(slots),
    onConfirm: vi.fn(),
    onClose: vi.fn(),
    ...over,
  };
  render(<BookAppointmentModal {...props} />);
  return props;
}

describe("BookAppointmentModal", () => {
  afterEach(() => cleanup());

  it("starts on provider selection; refuses to advance without a provider", () => {
    renderModal();
    expect(screen.getByRole("heading", { name: /select provider/i })).toBeDefined();
    expect(screen.getByText("Dr. Smith")).toBeDefined();
    const next = screen.getByRole("button", { name: /next/i }) as HTMLButtonElement;
    expect(next.disabled).toBe(true);
  });

  it("advances through the wizard and loads slots for the chosen provider + date", async () => {
    const { onLoadSlots } = renderModal();

    fireEvent.click(screen.getByLabelText(/dr\. smith/i));
    fireEvent.click(screen.getByRole("button", { name: /next/i }));
    expect(screen.getByRole("heading", { name: /appointment type/i })).toBeDefined();

    fireEvent.click(screen.getByLabelText(/follow-up/i));
    fireEvent.click(screen.getByRole("button", { name: /next/i }));
    expect(screen.getByRole("heading", { name: /select a time/i })).toBeDefined();

    fireEvent.change(screen.getByLabelText(/date/i), { target: { value: "2026-04-20" } });
    expect(onLoadSlots).toHaveBeenCalledWith({ providerId: "prov-smith", date: "2026-04-20" });
  });

  it("disables unavailable slots", async () => {
    renderModal();
    fireEvent.click(screen.getByLabelText(/dr\. smith/i));
    fireEvent.click(screen.getByRole("button", { name: /next/i }));
    fireEvent.click(screen.getByLabelText(/follow-up/i));
    fireEvent.click(screen.getByRole("button", { name: /next/i }));
    fireEvent.change(screen.getByLabelText(/date/i), { target: { value: "2026-04-20" } });

    await screen.findByTestId("slot-option-2026-04-20T15:00:00.000Z");
    const taken = screen.getByTestId("slot-option-2026-04-20T15:30:00.000Z") as HTMLButtonElement;
    expect(taken.disabled).toBe(true);
    expect(screen.queryByText(/no slots available/i)).toBeNull();
  });

  it("emits the tRPC-ready payload on confirm", async () => {
    const { onConfirm } = renderModal();

    fireEvent.click(screen.getByLabelText(/dr\. smith/i));
    fireEvent.click(screen.getByRole("button", { name: /next/i }));
    fireEvent.click(screen.getByLabelText(/follow-up/i));
    fireEvent.click(screen.getByRole("button", { name: /next/i }));
    fireEvent.change(screen.getByLabelText(/date/i), { target: { value: "2026-04-20" } });

    fireEvent.click(await screen.findByTestId("slot-option-2026-04-20T15:00:00.000Z"));
    fireEvent.click(screen.getByRole("button", { name: /next/i }));
    expect(screen.getByRole("heading", { name: /confirm booking/i })).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: /confirm/i }));
    expect(onConfirm).toHaveBeenCalledWith({
      providerId: "prov-smith",
      appointmentType: "follow_up",
      startTime: "2026-04-20T15:00:00.000Z",
      endTime: "2026-04-20T15:30:00.000Z",
    });
  });

  it("requires the same time to be reselected after changing providers", async () => {
    const sharedSlot = slots[0];
    const onLoadSlots = vi.fn().mockResolvedValue([sharedSlot]);
    const { onConfirm } = renderModal({ onLoadSlots });

    fireEvent.click(screen.getByLabelText(/dr\. smith/i));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.click(screen.getByLabelText(/follow-up/i));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.change(screen.getByLabelText(/date/i), { target: { value: "2026-04-20" } });
    fireEvent.click(await screen.findByTestId(`slot-option-${sharedSlot.start}`));

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(screen.getByLabelText(/dr\. jones/i));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));

    const newSlot = await screen.findByTestId(`slot-option-${sharedSlot.start}`);
    expect(onLoadSlots).toHaveBeenLastCalledWith({ providerId: "prov-jones", date: "2026-04-20" });
    const next = screen.getByRole("button", { name: "Next" }) as HTMLButtonElement;
    expect(next.disabled).toBe(true);

    fireEvent.click(newSlot);
    fireEvent.click(next);
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(onConfirm).toHaveBeenCalledWith({
      providerId: "prov-jones",
      appointmentType: "follow_up",
      startTime: sharedSlot.start,
      endTime: sharedSlot.end,
    });
  });

  it("shows empty-state when no slots available", async () => {
    renderModal({ onLoadSlots: vi.fn().mockResolvedValue([]) });

    fireEvent.click(screen.getByLabelText(/dr\. smith/i));
    fireEvent.click(screen.getByRole("button", { name: /next/i }));
    fireEvent.click(screen.getByLabelText(/follow-up/i));
    fireEvent.click(screen.getByRole("button", { name: /next/i }));
    fireEvent.change(screen.getByLabelText(/date/i), { target: { value: "2026-04-20" } });

    await screen.findByText(/no slots available/i);
  });

  it("prompts for another date when every returned time is unavailable", async () => {
    const allUnavailable = slots.map((slot) => ({ ...slot, available: false }));
    const laterSlots: SlotOption[] = [{
      start: "2026-04-21T15:00:00.000Z",
      end: "2026-04-21T15:30:00.000Z",
      available: true,
    }];
    const onLoadSlots = vi.fn()
      .mockResolvedValueOnce(allUnavailable)
      .mockResolvedValueOnce(laterSlots);
    renderModal({ onLoadSlots });

    fireEvent.click(screen.getByLabelText(/dr\. smith/i));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.click(screen.getByLabelText(/follow-up/i));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    const dateInput = screen.getByLabelText(/date/i);
    fireEvent.change(dateInput, { target: { value: "2026-04-20" } });

    const message = await screen.findByText("No slots available for this date. Try another day.");
    expect(screen.getByRole("status")).toContainElement(message);
    expect(screen.queryAllByTestId(/^slot-option-/)).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();

    fireEvent.change(dateInput, { target: { value: "2026-04-21" } });

    const laterSlot = await screen.findByTestId(`slot-option-${laterSlots[0].start}`);
    expect(screen.queryByText(/no slots available/i)).toBeNull();
    expect(onLoadSlots).toHaveBeenLastCalledWith({ providerId: "prov-smith", date: "2026-04-21" });
    fireEvent.click(laterSlot);
    expect(screen.getByRole("button", { name: "Next" })).toBeEnabled();
  });

  it("shows an availability error and retries the same provider and date", async () => {
    const onLoadSlots = vi.fn()
      .mockRejectedValueOnce(new Error("synthetic availability failure"))
      .mockResolvedValueOnce(slots);
    renderModal({ onLoadSlots });

    fireEvent.click(screen.getByLabelText(/dr\. smith/i));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.click(screen.getByLabelText(/follow-up/i));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    const dateInput = screen.getByLabelText(/date/i);
    fireEvent.change(dateInput, { target: { value: "2026-04-20" } });

    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load available times.");
    expect(screen.queryByText(/no slots available/i)).toBeNull();
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();

    const retry = screen.getByRole("button", { name: /try again/i });
    retry.focus();
    fireEvent.click(retry);
    expect(document.activeElement).toBe(dateInput);
    const slot = await screen.findByTestId("slot-option-2026-04-20T15:00:00.000Z");

    expect(onLoadSlots).toHaveBeenCalledTimes(2);
    expect(onLoadSlots).toHaveBeenLastCalledWith({ providerId: "prov-smith", date: "2026-04-20" });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(slot);
    expect(screen.getByRole("button", { name: "Next" })).toBeEnabled();
  });
});
