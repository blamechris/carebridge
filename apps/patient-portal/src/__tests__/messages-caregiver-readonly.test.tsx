import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { FetchStatus, QueryStatus } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PatientMessagesPage from "../../app/messages/page";

const patient = { id: "patient-record-1" };
const conversation = {
  id: "conversation-1",
  subject: "Follow-up visit",
  updated_at: "2026-11-01T09:00:00Z",
};
const message = {
  id: "message-1",
  sender_id: "provider-1",
  body: "Your follow-up visit has been scheduled.",
  created_at: "2026-11-01T09:00:00Z",
};
const caregiverUser = { id: "caregiver-1", role: "family_caregiver" };
const patientUser = { id: "patient-1", role: "patient" };
const primary = { provider_id: "provider-1", role: "primary", specialty: "General" };
const specialist = { provider_id: "provider-2", role: "specialist", specialty: "Neurology" };
const authState = {
  user: caregiverUser as typeof caregiverUser | null,
  hydrated: true,
  verifying: false,
  isAuthenticated: true,
};
const patientRecordState = {
  patient: patient as typeof patient | null,
  isLoading: false,
  isUnlinked: false,
};
let conversations = [conversation];

const push = vi.fn();
const replace = vi.fn();
const listConversations = vi.fn(() => ({ data: conversations, isLoading: false }));
const refetchRecipients = vi.fn();
const recipientLookup: {
  data: Array<typeof primary> | undefined;
  status: QueryStatus;
  fetchStatus: FetchStatus;
} = { data: [primary], status: "success", fetchStatus: "idle" };
const listRecipients = vi.fn((_input: undefined, _options: { enabled: boolean }) => ({
  ...recipientLookup,
  refetch: refetchRecipients,
}));
const listMessages = vi.fn((input: { conversationId: string }, options: { enabled: boolean }) => ({
  data: options.enabled && input.conversationId === conversation.id ? [message] : [],
  isLoading: false,
}));
const createConversation = vi.fn();
const sendMessage = vi.fn();
const invalidateConversations = vi.fn();
const invalidateMessages = vi.fn();
const checkDelivery = vi.fn();
const cacheMessages = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace }),
}));

vi.mock("@carebridge/portal-shared/auth", () => ({
  useAuth: () => authState,
}));

vi.mock("@/lib/use-my-patient", () => ({
  useMyPatientRecord: () => patientRecordState,
}));

vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({
      client: { messaging: { listMessages: { query: checkDelivery } } },
      messaging: {
        listConversations: { invalidate: invalidateConversations },
        listMessages: { invalidate: invalidateMessages, setData: cacheMessages },
      },
    }),
    messaging: {
      listConversations: { useQuery: () => listConversations() },
      listRecipients: {
        useQuery: (...args: Parameters<typeof listRecipients>) => listRecipients(...args),
      },
      listMessages: {
        useQuery: (...args: Parameters<typeof listMessages>) => listMessages(...args),
      },
      createConversation: {
        useMutation: () => ({ mutateAsync: createConversation }),
      },
      sendMessage: {
        useMutation: () => ({ mutate: sendMessage, mutateAsync: sendMessage, isPending: false }),
      },
    },
  },
}));

describe("PatientMessagesPage", () => {
  beforeEach(() => {
    Object.assign(authState, {
      user: caregiverUser,
      hydrated: true,
      verifying: false,
      isAuthenticated: true,
    });
    Object.assign(patientRecordState, { patient, isLoading: false, isUnlinked: false });
    Object.assign(recipientLookup, { data: [primary], status: "success", fetchStatus: "idle" });
    conversations = [conversation];
    vi.clearAllMocks();
    createConversation.mockReset().mockResolvedValue({ id: "new-conversation" });
    sendMessage.mockReset().mockResolvedValue({ id: "new-message" });
    checkDelivery.mockReset().mockResolvedValue([]);
  });

  afterEach(cleanup);

  it("waits for the verified caregiver session before reading messages on direct navigation", () => {
    Object.assign(authState, { user: null, hydrated: false, isAuthenticated: false });
    const { rerender } = render(<PatientMessagesPage />);

    expect(screen.getByText("Loading...")).toBeInTheDocument();
    expect(listConversations).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();

    Object.assign(authState, { hydrated: true, verifying: true });
    rerender(<PatientMessagesPage />);

    expect(listConversations).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();

    Object.assign(authState, { user: caregiverUser, verifying: false, isAuthenticated: true });
    rerender(<PatientMessagesPage />);

    expect(screen.getByRole("button", { name: /follow-up visit/i })).toBeInTheDocument();
    expect(screen.getByRole("note")).toHaveTextContent(/read-only for family caregivers/i);
  });

  it("lets caregivers read permitted threads without compose or reply controls", () => {
    recipientLookup.fetchStatus = "paused";
    render(<PatientMessagesPage />);

    expect(listRecipients).toHaveBeenLastCalledWith(undefined, { enabled: false });
    expect(screen.queryByRole("button", { name: /new message/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /follow-up visit/i }));

    expect(listMessages).toHaveBeenLastCalledWith(
      { conversationId: conversation.id, limit: 50 },
      { enabled: true },
    );
    expect(screen.getByText(message.body)).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: /reply/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^send/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(createConversation).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it.each([
    { state: "linked", patient, isLoading: false },
    { state: "loading", patient: null, isLoading: true },
    { state: "unlinked", patient: null, isLoading: false },
  ])("shows a read-only empty state for a $state caregiver record", ({ patient, isLoading }) => {
    Object.assign(patientRecordState, { patient, isLoading });
    conversations = [];
    render(<PatientMessagesPage />);

    expect(screen.getByRole("note")).toHaveTextContent(/read-only for family caregivers/i);
    expect(screen.getByText("No messages yet.")).toBeInTheDocument();
    expect(screen.queryByText(/use "new message"/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /new message/i })).not.toBeInTheDocument();
  });

  it("lets patients compose a conversation and send the initial message", async () => {
    authState.user = patientUser;
    conversations = [];
    render(<PatientMessagesPage />);

    expect(listRecipients).toHaveBeenLastCalledWith(undefined, { enabled: true });
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
    expect(screen.getByText(/use "new message"/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /new message/i }));
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "provider-1" } });
    fireEvent.change(screen.getByLabelText("Subject"), { target: { value: " Visit question " } });
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: " What should I bring? " } });
    fireEvent.click(screen.getByRole("button", { name: /send message/i }));

    expect(createConversation).toHaveBeenCalledExactlyOnceWith({
      patientId: patient.id,
      subject: "Visit question",
      participantIds: ["provider-1"],
    });
    await waitFor(() => expect(screen.queryByRole("heading", { name: /new message to care team/i })).not.toBeInTheDocument());
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith({
      conversationId: "new-conversation",
      body: "What should I bring?",
    });
  });

  it("keeps the draft through both pending steps and resends to the created conversation", async () => {
    authState.user = patientUser;
    let finishCreate!: (result: { id: string }) => void;
    let rejectSend!: (error: Error) => void;
    let finishCheck!: (messages: Array<typeof message>) => void;
    createConversation.mockReturnValueOnce(new Promise<{ id: string }>((resolve) => {
      finishCreate = resolve;
    }));
    sendMessage.mockReturnValueOnce(new Promise<never>((_resolve, reject) => {
      rejectSend = reject;
    }));
    checkDelivery.mockReturnValueOnce(new Promise<Array<typeof message>>((resolve) => {
      finishCheck = resolve;
    }));
    render(<PatientMessagesPage />);
    fireEvent.click(screen.getByRole("button", { name: /follow-up visit/i }));
    fireEvent.change(screen.getByRole("textbox", { name: /reply/i }), {
      target: { value: "Draft for the other thread" },
    });

    fireEvent.click(screen.getByRole("button", { name: /new message/i }));
    const recipient = screen.getByLabelText("To");
    const subject = screen.getByLabelText("Subject");
    const body = screen.getByLabelText("Message");
    const send = screen.getByRole("button", { name: /send message/i });
    fireEvent.change(recipient, { target: { value: primary.provider_id } });
    fireEvent.change(subject, { target: { value: "Visit question" } });
    fireEvent.change(body, { target: { value: "What should I bring?" } });

    fireEvent.click(send);
    expect(send).toBeDisabled();
    expect(body).toHaveAttribute("readonly");
    fireEvent.click(send);
    expect(createConversation).toHaveBeenCalledTimes(1);
    expect(sendMessage).not.toHaveBeenCalled();

    await act(async () => finishCreate({ id: "new-conversation" }));
    expect(send).toBeDisabled();
    expect(body).toHaveValue("What should I bring?");
    expect(screen.getByRole("button", { name: /discard draft/i })).toBeDisabled();
    fireEvent.click(send);
    expect(sendMessage).toHaveBeenCalledTimes(1);

    conversations = [...conversations, { ...conversation, id: "new-conversation", subject: "Visit question" }];
    await act(async () => rejectSend(new Error("synthetic delivery failure")));
    expect(checkDelivery).toHaveBeenCalledExactlyOnceWith({
      conversationId: "new-conversation",
      limit: 50,
    });
    expect(screen.getByRole("button", { name: /checking delivery/i })).toBeDisabled();
    expect(screen.queryByRole("button", { name: /send message/i })).not.toBeInTheDocument();
    expect(body).toHaveValue("What should I bring?");
    expect(sendMessage).toHaveBeenCalledTimes(1);

    const providerMessage = { ...message, body: "What should I bring?" };
    await act(async () => finishCheck([providerMessage]));
    expect(screen.getByRole("alert")).toHaveTextContent(/couldn.t find your message.*resend your draft/i);
    expect(recipient).toHaveValue(primary.provider_id);
    expect(recipient).toBeDisabled();
    expect(subject).toHaveValue("Visit question");
    expect(subject).toHaveAttribute("readonly");
    expect(body).toHaveValue("What should I bring?");
    expect(body).not.toHaveAttribute("readonly");
    expect(listMessages).toHaveBeenLastCalledWith(
      { conversationId: "new-conversation", limit: 50 },
      { enabled: true },
    );
    expect(screen.queryByRole("textbox", { name: /reply/i })).not.toBeInTheDocument();
    expect(invalidateConversations).toHaveBeenCalledTimes(1);
    expect(cacheMessages).toHaveBeenCalledExactlyOnceWith(
      { conversationId: "new-conversation", limit: 50 },
      [providerMessage],
    );

    fireEvent.click(send);
    await waitFor(() => expect(body).not.toBeInTheDocument());
    expect(createConversation).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage).toHaveBeenNthCalledWith(2, {
      conversationId: "new-conversation",
      body: "What should I bring?",
    });
    fireEvent.click(screen.getByRole("button", { name: /follow-up visit/i }));
    expect(screen.getByRole("textbox", { name: /reply/i })).toHaveValue("Draft for the other thread");
  });

  it("checks again after a read failure and recognizes an already saved first message", async () => {
    authState.user = patientUser;
    const savedMessage = { ...message, sender_id: patientUser.id, body: "Where should I go?" };
    sendMessage.mockRejectedValueOnce(new Error("synthetic response failure after insert"));
    checkDelivery
      .mockRejectedValueOnce(new Error("synthetic read failure"))
      .mockResolvedValueOnce([savedMessage]);
    render(<PatientMessagesPage />);
    fireEvent.click(screen.getByRole("button", { name: /new message/i }));
    fireEvent.change(screen.getByLabelText("To"), { target: { value: primary.provider_id } });
    fireEvent.change(screen.getByLabelText("Subject"), { target: { value: "Visit question" } });
    const body = screen.getByLabelText("Message");
    fireEvent.change(body, { target: { value: "Where should I go?" } });
    fireEvent.click(screen.getByRole("button", { name: /send message/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/couldn.t confirm delivery.*check delivery again/i);
    expect(body).toHaveValue("Where should I go?");
    expect(body).toHaveAttribute("readonly");
    expect(screen.queryByRole("button", { name: /send message/i })).not.toBeInTheDocument();
    expect(cacheMessages).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Check Delivery" }));
    await waitFor(() => expect(body).not.toBeInTheDocument());
    expect(checkDelivery).toHaveBeenCalledTimes(2);
    expect(checkDelivery).toHaveBeenLastCalledWith({ conversationId: "new-conversation", limit: 50 });
    expect(cacheMessages).toHaveBeenCalledExactlyOnceWith(
      { conversationId: "new-conversation", limit: 50 },
      [savedMessage],
    );
    expect(createConversation).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: /new message/i })).toBeInTheDocument();
  });

  it("keeps the fields editable when conversation creation fails", async () => {
    authState.user = patientUser;
    createConversation.mockRejectedValueOnce(new Error("synthetic create failure"));
    render(<PatientMessagesPage />);
    fireEvent.click(screen.getByRole("button", { name: /new message/i }));
    const recipient = screen.getByLabelText("To");
    const subject = screen.getByLabelText("Subject");
    const body = screen.getByLabelText("Message");
    fireEvent.change(recipient, { target: { value: primary.provider_id } });
    fireEvent.change(subject, { target: { value: "Visit question" } });
    fireEvent.change(body, { target: { value: "Where should I go?" } });
    fireEvent.click(screen.getByRole("button", { name: /send message/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/failed to create conversation.*draft/i);
    expect(recipient).toBeEnabled();
    expect(subject).not.toHaveAttribute("readonly");
    expect(body).toHaveValue("Where should I go?");
    expect(sendMessage).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /send message/i }));
    await waitFor(() => expect(body).not.toBeInTheDocument());
    expect(createConversation).toHaveBeenCalledTimes(2);
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith({
      conversationId: "new-conversation",
      body: "Where should I go?",
    });
  });

  it("distinguishes loading and an empty care team lookup in the composer", () => {
    authState.user = patientUser;
    Object.assign(recipientLookup, { data: undefined, status: "pending", fetchStatus: "fetching" });
    const { rerender } = render(<PatientMessagesPage />);
    fireEvent.click(screen.getByRole("button", { name: /new message/i }));

    expect(screen.getByRole("status")).toHaveTextContent(/loading your care team/i);
    expect(screen.queryByText(/no care team members/i)).not.toBeInTheDocument();
    expect(screen.getByLabelText("To")).toBeDisabled();
    expect(screen.getByRole("button", { name: /send message/i })).toBeDisabled();

    Object.assign(recipientLookup, { data: [], status: "success", fetchStatus: "idle" });
    rerender(<PatientMessagesPage />);

    expect(screen.getByRole("status")).toHaveTextContent(/no care team members.*contact your care team/i);
    expect(screen.queryByRole("button", { name: /try again/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /send message/i })).toBeDisabled();
  });

  it("explains a first recipient lookup paused before any data is available", () => {
    authState.user = patientUser;
    Object.assign(recipientLookup, { data: undefined, status: "pending", fetchStatus: "paused" });
    render(<PatientMessagesPage />);
    fireEvent.click(screen.getByRole("button", { name: /new message/i }));

    expect(screen.getByRole("status")).toHaveTextContent(/waiting for a connection.*automatically.*back online/i);
    expect(screen.queryByRole("button", { name: /try again/i })).not.toBeInTheDocument();
    expect(screen.getByLabelText("To")).toBeDisabled();
    expect(screen.getByRole("button", { name: /send message/i })).toBeDisabled();
  });

  it("keeps a compose draft through a paused refresh with cached recipients", () => {
    authState.user = patientUser;
    const { rerender } = render(<PatientMessagesPage />);
    fireEvent.click(screen.getByRole("button", { name: /new message/i }));
    const recipient = screen.getByLabelText("To");
    const subject = screen.getByLabelText("Subject");
    const body = screen.getByLabelText("Message");
    const send = screen.getByRole("button", { name: /send message/i });
    fireEvent.change(recipient, { target: { value: primary.provider_id } });
    fireEvent.change(subject, { target: { value: "Visit question" } });
    fireEvent.change(body, { target: { value: "What should I bring?" } });
    expect(send).toBeEnabled();

    recipientLookup.fetchStatus = "paused";
    rerender(<PatientMessagesPage />);
    expect(screen.getByRole("status")).toHaveTextContent(/waiting for a connection/i);
    expect(recipient).toBeDisabled();
    expect(send).toBeDisabled();
    fireEvent.click(send);
    expect(createConversation).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();

    recipientLookup.fetchStatus = "fetching";
    rerender(<PatientMessagesPage />);
    expect(screen.getByRole("status")).toHaveTextContent(/loading your care team/i);
    expect(send).toBeDisabled();

    recipientLookup.fetchStatus = "idle";
    rerender(<PatientMessagesPage />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(recipient).toHaveValue(primary.provider_id);
    expect(subject).toHaveValue("Visit question");
    expect(body).toHaveValue("What should I bring?");
    expect(send).toBeEnabled();
    expect(createConversation).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("keeps the draft and requires a current eligible recipient after a failed lookup", async () => {
    authState.user = patientUser;
    const { rerender } = render(<PatientMessagesPage />);
    fireEvent.click(screen.getByRole("button", { name: /new message/i }));
    const recipient = screen.getByLabelText("To");
    const send = screen.getByRole("button", { name: /send message/i });
    fireEvent.change(recipient, { target: { value: primary.provider_id } });
    fireEvent.change(screen.getByLabelText("Subject"), { target: { value: "Visit question" } });
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "What should I bring?" } });
    expect(send).toBeEnabled();

    recipientLookup.fetchStatus = "fetching";
    rerender(<PatientMessagesPage />);
    expect(screen.getByRole("status")).toHaveTextContent(/loading your care team/i);
    expect(send).toBeDisabled();

    Object.assign(recipientLookup, { status: "error", fetchStatus: "idle" });
    rerender(<PatientMessagesPage />);
    expect(screen.getByRole("alert")).toHaveTextContent(/couldn.t load your care team/i);
    expect(screen.queryByText(/no care team members/i)).not.toBeInTheDocument();
    expect(send).toBeDisabled();
    fireEvent.click(send);
    expect(createConversation).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    expect(refetchRecipients).toHaveBeenCalledExactlyOnceWith();

    Object.assign(recipientLookup, { data: [specialist], status: "success" });
    rerender(<PatientMessagesPage />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Subject")).toHaveValue("Visit question");
    expect(screen.getByLabelText("Message")).toHaveValue("What should I bring?");
    expect(recipient).toHaveValue("");
    expect(send).toBeDisabled();

    fireEvent.change(recipient, { target: { value: specialist.provider_id } });
    expect(send).toBeEnabled();
    fireEvent.click(send);
    expect(createConversation).toHaveBeenCalledExactlyOnceWith({
      patientId: patient.id,
      subject: "Visit question",
      participantIds: [specialist.provider_id],
    });
    await waitFor(() => expect(screen.queryByLabelText("Message")).not.toBeInTheDocument());
  });

  it("keeps the recipient lookup and compose sending disabled for unlinked patients", () => {
    authState.user = patientUser;
    Object.assign(patientRecordState, { patient: null, isUnlinked: true });
    recipientLookup.fetchStatus = "paused";
    render(<PatientMessagesPage />);
    fireEvent.click(screen.getByRole("button", { name: /new message/i }));

    expect(listRecipients).toHaveBeenLastCalledWith(undefined, { enabled: false });
    expect(screen.getByText(/account is not linked/i)).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.getByLabelText("To")).toBeDisabled();
    expect(screen.getByRole("button", { name: /send message/i })).toBeDisabled();
    expect(createConversation).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("lets patients reply to an existing conversation after a care team lookup failure", () => {
    authState.user = patientUser;
    recipientLookup.status = "error";
    render(<PatientMessagesPage />);

    fireEvent.click(screen.getByRole("button", { name: /follow-up visit/i }));
    fireEvent.change(screen.getByRole("textbox", { name: /reply/i }), {
      target: { value: " Thank you. " },
    });
    fireEvent.click(screen.getByRole("button", { name: /^send$/i }));

    expect(sendMessage).toHaveBeenCalledExactlyOnceWith({
      conversationId: conversation.id,
      body: "Thank you.",
    });
  });
});
