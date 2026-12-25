import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import LabsPage from "../../app/labs/page";

const patient = { id: "synthetic-patient" };
const examplePanel = {
  panel: { id: "synthetic-panel", panel_name: "Example lab panel", collected_at: null },
  results: [],
};
const patientRecord = {
  patient: patient as typeof patient | null,
  isLoading: false,
  isError: false,
  isUnlinked: false,
};
const labQuery = {
  data: undefined as (typeof examplePanel)[] | undefined,
  isLoading: false,
  isError: false,
  isPending: true,
  isSuccess: false,
  fetchStatus: "idle" as "idle" | "fetching" | "paused",
};

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ user: { role: "patient" } }) }));
vi.mock("@/lib/use-my-patient", () => ({ useMyPatientRecord: () => patientRecord }));
vi.mock("@/lib/trpc", () => ({
  trpc: { clinicalData: { labs: { getByPatient: { useQuery: () => labQuery } } } },
}));

beforeEach(() => {
  Object.assign(patientRecord, { patient, isLoading: false, isError: false, isUnlinked: false });
  Object.assign(labQuery, {
    data: undefined,
    isLoading: false,
    isError: false,
    isPending: true,
    isSuccess: false,
    fetchStatus: "idle",
  });
});

afterEach(cleanup);

const emptyMessage = "No lab results available.";

it("distinguishes patient record loading and failure from an empty lab result", () => {
  Object.assign(patientRecord, { patient: null, isLoading: true });
  const { rerender } = render(<LabsPage />);

  expect(screen.getByRole("status")).toHaveTextContent("Loading your patient record...");
  expect(screen.queryByText(emptyMessage)).not.toBeInTheDocument();

  Object.assign(patientRecord, { isLoading: false, isError: true });
  rerender(<LabsPage />);
  expect(screen.getByRole("alert")).toHaveTextContent("Failed to load your patient record.");
  expect(screen.queryByText(emptyMessage)).not.toBeInTheDocument();
});

it("shows the account notice without implying an unlinked patient has no results", () => {
  Object.assign(patientRecord, { patient: null, isUnlinked: true });
  render(<LabsPage />);

  expect(screen.getByText(/your account is not linked/i)).toBeInTheDocument();
  expect(screen.queryByText(emptyMessage)).not.toBeInTheDocument();
});

it("shows an empty result only after the lab request succeeds", () => {
  Object.assign(labQuery, { isLoading: true, fetchStatus: "fetching" });
  const { rerender } = render(<LabsPage />);

  expect(screen.getByRole("status")).toHaveTextContent("Loading lab results...");
  expect(screen.queryByText(emptyMessage)).not.toBeInTheDocument();

  Object.assign(labQuery, { isLoading: false, fetchStatus: "paused" });
  rerender(<LabsPage />);
  expect(screen.getByRole("status")).toHaveTextContent(/waiting for a connection/i);
  expect(screen.queryByText(emptyMessage)).not.toBeInTheDocument();

  Object.assign(labQuery, { isPending: false, isError: true, fetchStatus: "idle" });
  rerender(<LabsPage />);
  expect(screen.getByRole("alert")).toHaveTextContent("Failed to load lab results.");
  expect(screen.queryByText(emptyMessage)).not.toBeInTheDocument();

  Object.assign(labQuery, { data: [], isError: false, isSuccess: true });
  rerender(<LabsPage />);
  expect(screen.getByRole("status")).toHaveTextContent(emptyMessage);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("retains previously loaded panels if a refresh fails", () => {
  Object.assign(labQuery, { data: [examplePanel], isPending: false, isError: true });
  render(<LabsPage />);

  expect(screen.getByRole("heading", { name: "Example lab panel" })).toBeInTheDocument();
  expect(screen.getByRole("alert")).toHaveTextContent("Showing previously loaded results.");
  expect(screen.queryByText(emptyMessage)).not.toBeInTheDocument();
});
