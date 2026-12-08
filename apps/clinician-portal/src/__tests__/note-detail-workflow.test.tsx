import { useState, type ReactNode } from "react";
import type {
  AmendNoteInput,
  ClinicalNote,
  NoteSection,
  NoteVersion,
  UserRole,
} from "@carebridge/shared-types";
import { QueryClient, QueryClientProvider, useMutation } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import NoteDetailPage from "../../app/notes/[id]/page";

const originalSections: NoteSection[] = [
  {
    key: "plan",
    label: "Plan",
    fields: [
      {
        key: "follow_up",
        label: "Follow-up",
        field_type: "textarea",
        source: "new_entry",
        value: "Original follow-up plan",
      },
      {
        key: "disposition",
        label: "Disposition",
        field_type: "select",
        source: "carried_forward",
        value: "Home",
        options: ["Home", "Observation"],
      },
    ],
    free_text: "Original additional notes",
  },
];

const signedNote: ClinicalNote = {
  id: "note-1",
  patient_id: "patient-1",
  provider_id: "first-physician",
  template_type: "soap",
  status: "signed",
  version: 1,
  sections: originalSections,
  created_at: "2026-11-26T09:00:00.000Z",
  signed_at: "2026-11-26T09:15:00.000Z",
  signed_by: "first-physician",
};

const cosignedNote: ClinicalNote = {
  ...signedNote,
  status: "cosigned",
  cosigned_at: "2026-11-26T10:00:00.000Z",
  cosigned_by: "second-physician",
};

let currentRole: UserRole;
let detail: { note: ClinicalNote; versions: NoteVersion[] };
const sign = vi.fn<(input: { noteId: string }) => Promise<void>>();
const cosign = vi.fn<(input: { noteId: string }) => Promise<void>>();
const amend = vi.fn<(input: AmendNoteInput) => Promise<void>>();
const invalidateDetail = vi.fn<(input: { id: string }) => Promise<void>>();
const refetchDetail = vi.fn<() => Promise<typeof detail>>();
const invalidateList = vi.fn<(input: { patientId: string }) => Promise<void>>();

function useMockNoteQuery() {
  const [error, setError] = useState<Error | null>(null);
  const [isFetching, setIsFetching] = useState(false);

  return {
    data: detail,
    isLoading: false,
    isError: error !== null,
    error,
    isFetching,
    async refetch() {
      setIsFetching(true);
      try {
        detail = await refetchDetail();
        setError(null);
      } catch (failure) {
        setError(failure as Error);
      } finally {
        setIsFetching(false);
      }
    },
  };
}

function mockMutation<Input>(mutationFn: (input: Input) => Promise<void>) {
  return {
    useMutation: (handlers: {
      onSuccess: () => Promise<void>;
      onError?: (error: Error) => Promise<void>;
    }) => useMutation({ mutationFn, ...handlers }),
  };
}

vi.mock("@/lib/auth-guard", () => ({
  AuthGuard: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock("@/lib/auth", () => ({
  useAuth: () => ({
    user: {
      id: currentRole === "nurse" ? "nurse-1" : "second-physician",
      role: currentRole,
    },
  }),
}));

vi.mock("next/navigation", () => ({
  useParams: () => ({ id: "note-1" }),
}));

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({
      notes: {
        getById: { invalidate: invalidateDetail },
        getByPatient: { invalidate: invalidateList },
      },
    }),
    notes: {
      getById: {
        useQuery: useMockNoteQuery,
      },
      get sign() { return mockMutation(sign); },
      get cosign() { return mockMutation(cosign); },
      get amend() { return mockMutation(amend); },
    },
    patients: {
      getById: { useQuery: () => ({ data: { name: "Synthetic Patient" } }) },
    },
  },
}));

function renderDetail() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <NoteDetailPage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  currentRole = "physician";
  detail = { note: signedNote, versions: [] };
  vi.spyOn(window, "confirm").mockReturnValue(true);
  sign.mockReset().mockResolvedValue(undefined);
  cosign.mockReset().mockResolvedValue(undefined);
  amend.mockReset().mockResolvedValue(undefined);
  invalidateDetail.mockReset().mockResolvedValue(undefined);
  refetchDetail.mockReset().mockImplementation(async () => detail);
  invalidateList.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Note detail workflow", () => {
  it("allows a second physician to cosign and refreshes the note and list", async () => {
    let finishCosign!: () => void;
    cosign.mockReturnValueOnce(new Promise<void>((resolve) => {
      finishCosign = resolve;
    }));
    invalidateDetail.mockImplementationOnce(async () => {
      detail = { note: cosignedNote, versions: [] };
    });
    renderDetail();

    fireEvent.click(screen.getByRole("button", { name: "Cosign Note" }));

    const pendingButton = await screen.findByRole("button", { name: "Cosigning..." });
    expect(pendingButton).toBeDisabled();
    expect(screen.getByRole("button", { name: "Amend Note" })).toBeDisabled();
    expect(cosign).toHaveBeenCalledTimes(1);
    expect(cosign.mock.calls[0]?.[0]).toEqual({ noteId: signedNote.id });

    finishCosign();

    expect(await screen.findByText("COSIGNED", { selector: ".badge" })).toBeVisible();
    expect(screen.getByText(/by second-physician/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Cosign Note" })).toBeNull();
    expect(invalidateDetail).toHaveBeenCalledWith({ id: signedNote.id });
    expect(invalidateList).toHaveBeenCalledWith({ patientId: signedNote.patient_id });
  });

  it.each([
    { field: "Follow-up", key: "follow_up", previousValue: "Original follow-up plan", newValue: "Updated follow-up plan" },
    { field: "Disposition", key: "disposition", previousValue: "Home", newValue: "Observation" },
  ])("updates $field provenance while preserving the original note archive", async ({
    field, key, previousValue, newValue,
  }) => {
    const originalSnapshot = structuredClone(originalSections);
    detail = { note: cosignedNote, versions: [] };
    amend.mockImplementationOnce(async ({ sections }) => {
      detail = {
        note: { ...cosignedNote, status: "amended", version: 2, sections },
        versions: [{
          note_id: cosignedNote.id,
          version: 1,
          sections: originalSections,
          saved_at: "2026-11-26T11:00:00.000Z",
          saved_by: "second-physician",
          lifecycle_event: "amended",
        }],
      };
    });
    renderDetail();

    fireEvent.click(screen.getByRole("button", { name: "Amend Note" }));
    const form = within(screen.getByRole("form", { name: "Amend Current Note" }));
    const reason = form.getByLabelText(/Amendment Reason/);
    const save = form.getByRole("button", { name: "Save Amendment" });
    expect(form.getByLabelText("Follow-up")).toHaveValue("Original follow-up plan");
    expect(form.getByLabelText("Disposition")).toHaveValue("Home");
    expect(form.getByLabelText("Additional Notes")).toHaveValue("Original additional notes");
    expect(reason).toBeRequired();
    fireEvent.change(reason, { target: { value: "   " } });
    expect(save).toBeDisabled();

    fireEvent.change(form.getByLabelText(field), { target: { value: newValue } });
    fireEvent.change(reason, { target: { value: "  Correct the care plan.  " } });
    fireEvent.click(save);

    expect(await screen.findByText("AMENDED", { selector: ".badge" })).toBeVisible();
    await waitFor(() => expect(screen.queryByRole("form")).toBeNull());
    expect(amend).toHaveBeenCalledTimes(1);
    expect(amend.mock.calls[0]?.[0]).toEqual({
      noteId: cosignedNote.id,
      expectedVersion: cosignedNote.version,
      reason: "Correct the care plan.",
      sections: originalSnapshot.map((section) => ({
        ...section,
        fields: section.fields.map((entry) =>
          entry.key === key ? { ...entry, value: newValue, source: "modified" } : entry,
        ),
      })),
    });
    expect(originalSections).toEqual(originalSnapshot);
    expect(invalidateDetail).toHaveBeenCalledWith({ id: cosignedNote.id });
    expect(screen.getByText("v2")).toBeVisible();
    const current = within(screen.getByRole("region", { name: "Current Note" }));
    expect(current.getByText(newValue)).toBeVisible();
    expect(current.queryByText(previousValue)).toBeNull();

    const history = within(screen.getByRole("region", { name: "Version History" }));
    const archiveSummary = history.getByText("Before amendment", { selector: "summary", exact: false });
    expect(within(archiveSummary).getByText("v1")).toBeVisible();
    expect(history.getByText(previousValue)).not.toBeVisible();
    fireEvent.click(archiveSummary);
    expect(history.getByText(previousValue)).toBeVisible();
    expect(history.getByText("Original additional notes")).toBeVisible();
    expect(history.queryByText(newValue)).toBeNull();
  });

  it("shows amendment failures and keeps the form available for correction or retry", async () => {
    amend.mockRejectedValueOnce(new Error("Could not save the amendment. Try again."));
    renderDetail();

    fireEvent.click(screen.getByRole("button", { name: "Amend Note" }));
    const followUp = screen.getByLabelText("Follow-up");
    const reason = screen.getByLabelText(/Amendment Reason/);
    fireEvent.change(followUp, { target: { value: "Updated follow-up plan" } });
    fireEvent.change(reason, { target: { value: "Clarify the plan." } });
    fireEvent.click(screen.getByRole("button", { name: "Save Amendment" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Could not save the amendment.");
    expect(followUp).toHaveValue("Updated follow-up plan");
    expect(reason).toHaveValue("Clarify the plan.");
    expect(screen.getByRole("button", { name: "Save Amendment" })).toBeEnabled();
    expect(invalidateDetail).not.toHaveBeenCalled();
  });

  it("preserves a stale draft when refresh fails and reopens against the retried note", async () => {
    const latest = originalSections[0]!;
    const newerVersion = signedNote.version + 1;
    const newestSections = [{
      ...latest,
      fields: [
        { ...latest.fields[0]!, value: "Follow-up recorded by another clinician" },
        latest.fields[1]!,
      ],
    }];
    let finishRetry!: (result: typeof detail) => void;
    refetchDetail
      .mockRejectedValueOnce(new Error("Network connection lost"))
      .mockReturnValueOnce(new Promise<typeof detail>((resolve) => {
        finishRetry = resolve;
      }));
    amend.mockRejectedValueOnce(Object.assign(new Error("This note has a newer version."), {
      data: { code: "CONFLICT" },
    }));
    renderDetail();

    fireEvent.click(screen.getByRole("button", { name: "Amend Note" }));
    fireEvent.change(screen.getByLabelText("Follow-up"), { target: { value: "My draft follow-up" } });
    fireEvent.change(screen.getByLabelText(/Amendment Reason/), { target: { value: "My draft reason" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Amendment" }));

    expect(await screen.findByRole("status")).toHaveTextContent("Could not refresh the note");
    expect(await screen.findByRole("alert")).toHaveTextContent(/newer version/);
    expect(refetchDetail).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("Follow-up")).toHaveValue("My draft follow-up");
    expect(screen.getByLabelText(/Amendment Reason/)).toHaveValue("My draft reason");
    expect(screen.getByRole("button", { name: "Save Amendment" })).toBeDisabled();
    expect(amend.mock.calls[0]?.[0]).toEqual(expect.objectContaining({
      expectedVersion: signedNote.version,
    }));

    fireEvent.click(screen.getByRole("button", { name: "Retry note refresh" }));
    expect(screen.getByRole("button", { name: "Refreshing note..." })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save Amendment" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Amend Note" })).toBeDisabled();
    expect(refetchDetail).toHaveBeenCalledTimes(2);
    expect(invalidateDetail).not.toHaveBeenCalled();
    expect(invalidateList).not.toHaveBeenCalled();

    finishRetry({
      note: { ...signedNote, status: "amended", version: newerVersion, sections: newestSections },
      versions: [],
    });
    expect(await screen.findByText(`v${newerVersion}`)).toBeVisible();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByLabelText("Follow-up")).toHaveValue("My draft follow-up");
    expect(screen.getByLabelText(/Amendment Reason/)).toHaveValue("My draft reason");
    expect(screen.getByRole("button", { name: "Save Amendment" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Amend Note" }));
    expect(screen.getByLabelText("Follow-up")).toHaveValue("Follow-up recorded by another clinician");
    fireEvent.change(screen.getByLabelText(/Amendment Reason/), {
      target: { value: "Clarify the updated follow-up" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Amendment" }));

    await waitFor(() => expect(amend.mock.calls[1]?.[0]).toEqual(expect.objectContaining({
      expectedVersion: newerVersion,
      sections: newestSections,
    })));
  });

  it("explains the disabled cosign and amend actions when a nurse reads a signed note", () => {
    currentRole = "nurse";
    renderDetail();

    const cosignButton = screen.getByRole("button", { name: "Cosign Note" });
    expect(cosignButton).toBeDisabled();
    expect(cosignButton).toHaveAccessibleDescription(/require a physician, specialist, or administrator/);
    expect(screen.getByRole("button", { name: "Amend Note" })).toBeDisabled();
    expect(screen.getByText("Original follow-up plan")).toBeVisible();
  });
});
