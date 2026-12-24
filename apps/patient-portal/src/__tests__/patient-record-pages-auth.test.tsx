import type { ComponentType } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import NotesPage from "../../app/notes/page";
import HealthInfoPage from "../../app/health-info/page";
import HealthSummaryPage from "../../app/health-summary/page";

// Direct loads and full reloads start with no restored user. These pages must
// wait for the shared session check instead of redirecting a signed-in patient
// to /login before the session is restored.

const { state, replace, push, usePatientRecord } = vi.hoisted(() => ({
  state: { hydrated: false, verifying: true, isAuthenticated: false, user: null as unknown },
  replace: vi.fn(),
  push: vi.fn(),
  usePatientRecord: vi.fn(() => ({ patient: null, isLoading: true, isUnlinked: false })),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace, push }),
}));

vi.mock("@carebridge/portal-shared/auth", () => ({
  useAuth: () => state,
}));

vi.mock("@/lib/use-my-patient", () => ({
  useMyPatientRecord: usePatientRecord,
}));

vi.mock("@/lib/trpc", () => {
  const query = { useQuery: () => ({ data: [], isLoading: false, isError: false }) };
  return {
    trpc: {
      notes: { getByPatient: query },
      patients: {
        diagnoses: { getByPatient: query },
        allergies: { getByPatient: query },
        careTeam: { getByPatient: query },
      },
      clinicalData: { medications: { getByPatient: query } },
    },
  };
});

const pages: Array<[string, ComponentType, string]> = [
  ["notes", NotesPage, "My Clinical Notes"],
  ["health-info", HealthInfoPage, "Health Info for You"],
  ["health-summary", HealthSummaryPage, "My Health Summary"],
];

describe.each(pages)("/%s direct load", (_route, Page, heading) => {
  beforeEach(() => {
    state.hydrated = false;
    state.verifying = true;
    state.isAuthenticated = false;
    state.user = null;
    replace.mockClear();
    push.mockClear();
    usePatientRecord.mockClear();
  });

  afterEach(() => cleanup());

  it("waits for the session check, then renders for a signed-in patient", () => {
    const { rerender } = render(<Page />);

    expect(screen.getByText("Loading...")).toBeInTheDocument();
    expect(usePatientRecord).not.toHaveBeenCalled();

    state.hydrated = true;
    rerender(<Page />);
    expect(screen.getByText("Loading...")).toBeInTheDocument();

    state.verifying = false;
    state.isAuthenticated = true;
    state.user = { id: "synthetic-patient-user", role: "patient" };
    rerender(<Page />);

    expect(screen.getByRole("heading", { name: heading })).toBeInTheDocument();
    expect(usePatientRecord).toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });

  it("redirects to /login once the session check finds no session", () => {
    state.hydrated = true;
    state.verifying = false;
    render(<Page />);

    expect(replace).toHaveBeenCalledWith("/login");
    expect(usePatientRecord).not.toHaveBeenCalled();
    expect(screen.queryByRole("heading", { name: heading })).toBeNull();
  });
});
