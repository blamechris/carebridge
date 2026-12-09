"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AuthGuard } from "@carebridge/portal-shared/auth-guard";
import { CareTeamRecipientNotice } from "@/components/care-team-recipient-notice";
import { useAuth } from "@/lib/auth";
import { trpc } from "@/lib/trpc";
import { useCareTeamRecipients } from "@/lib/use-care-team-recipients";
import { useMyPatientRecord } from "@/lib/use-my-patient";

function formatRelative(iso: string): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return iso;
  const diff = Date.now() - then;
  const min = Math.floor(diff / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

type ComposeConversation = {
  id: string;
  unconfirmed?: { senderId: string; body: string };
};

const composeErrorMessages = {
  create: "Failed to create conversation. Your draft is still here. Please try again.",
  missing: "We couldn’t find your message in the conversation. You can resend your draft.",
  check: "We couldn’t confirm delivery. Check delivery again before resending.",
};

function PatientMessagesContent() {
  const { user } = useAuth();
  const isReadOnly = user?.role === "family_caregiver";
  const router = useRouter();
  const utils = trpc.useUtils();

  const { patient: myRecord, isUnlinked } = useMyPatientRecord();

  const conversationsQuery = trpc.messaging.listConversations.useQuery(
    undefined,
    { enabled: !!user },
  );

  const { recipients, status: recipientStatus, refetch: retryRecipients } =
    useCareTeamRecipients(!!myRecord && user?.role === "patient");

  const [selectedConvoId, setSelectedConvoId] = useState<string | null>(null);
  const [replyDraft, setReplyDraft] = useState<{ conversationId: string; text: string } | null>(null);
  const [showCompose, setShowCompose] = useState(false);
  const [composeSubject, setComposeSubject] = useState("");
  const [composeBody, setComposeBody] = useState("");
  const [composeRecipient, setComposeRecipient] = useState("");
  const [composeConversation, setComposeConversation] = useState<ComposeConversation | null>(null);
  const [composeError, setComposeError] = useState<keyof typeof composeErrorMessages | null>(null);
  const [isSendingCompose, setIsSendingCompose] = useState(false);
  const composeInFlight = useRef(false);

  const messagesQuery = trpc.messaging.listMessages.useQuery(
    { conversationId: selectedConvoId ?? "", limit: 50 },
    { enabled: !!selectedConvoId && !!user },
  );

  const sendMutation = trpc.messaging.sendMessage.useMutation({
    onSuccess: (_data, input) => {
      setReplyDraft((draft) => draft?.conversationId === input.conversationId && draft.text.trim() === input.body
        ? null
        : draft);
      utils.messaging.listMessages.invalidate();
      utils.messaging.listConversations.invalidate();
    },
  });
  const createConvoMutation = trpc.messaging.createConversation.useMutation();
  const sendInitialMessageMutation = trpc.messaging.sendMessage.useMutation();

  if (!user) return null;

  const conversations = conversationsQuery.data ?? [];
  const messages = messagesQuery.data ?? [];
  const replyText = replyDraft?.conversationId === selectedConvoId ? replyDraft.text : "";
  const isComposeOpen = !isReadOnly && showCompose;
  const hasCreatedConversation = composeConversation !== null;
  const needsDeliveryCheck = composeConversation?.unconfirmed !== undefined;
  const hasSelectedRecipient = recipients.some((recipient) => recipient.provider_id === composeRecipient);
  const isRecipientLocked = isSendingCompose || hasCreatedConversation;
  const canSubmitCompose = !isSendingCompose && (
    needsDeliveryCheck ||
    (!!myRecord && !!composeBody.trim() &&
      (hasCreatedConversation || (hasSelectedRecipient && !!composeSubject.trim())))
  );

  function discardComposeDraft() {
    setShowCompose(false);
    setComposeSubject("");
    setComposeBody("");
    setComposeRecipient("");
    setComposeConversation(null);
    setComposeError(null);
  }

  function handleSend() {
    if (!selectedConvoId || !user || isReadOnly || !replyText.trim()) return;
    sendMutation.mutate({
      conversationId: selectedConvoId,
      body: replyText.trim(),
    });
  }

  function toggleCompose() {
    if (composeInFlight.current) return;
    if (hasCreatedConversation) {
      discardComposeDraft();
    } else {
      setShowCompose(!showCompose);
    }
  }

  async function checkComposeDelivery(conversationId: string, attempt: NonNullable<ComposeConversation["unconfirmed"]>) {
    setComposeConversation({ id: conversationId, unconfirmed: attempt });
    const input = { conversationId, limit: 50 };
    try {
      // A failed send response may follow a successful insert. Check the server directly.
      const currentMessages = await utils.client.messaging.listMessages.query(input);
      utils.messaging.listMessages.setData(input, currentMessages);
      if (currentMessages.some((message) => message.sender_id === attempt.senderId && message.body === attempt.body)) {
        discardComposeDraft();
      } else {
        setComposeConversation({ id: conversationId });
        setComposeError("missing");
      }
    } catch {
      setComposeError("check");
    }
  }

  async function handleCompose() {
    if (!user || isReadOnly || !canSubmitCompose || composeInFlight.current) return;
    composeInFlight.current = true;
    setIsSendingCompose(true);
    setComposeError(null);

    let conversationId = composeConversation?.id;
    const attempt = composeConversation?.unconfirmed ?? { senderId: user.id, body: composeBody.trim() };
    try {
      if (composeConversation?.unconfirmed) {
        await checkComposeDelivery(composeConversation.id, attempt);
        return;
      }
      if (conversationId === undefined && myRecord) {
        const created = await createConvoMutation.mutateAsync({
          patientId: myRecord.id,
          subject: composeSubject.trim(),
          participantIds: [composeRecipient],
        });
        conversationId = created.id;
        setComposeConversation({ id: conversationId });
      }
      if (conversationId === undefined) return;

      await sendInitialMessageMutation.mutateAsync({ conversationId, body: attempt.body });
      void utils.messaging.listMessages.invalidate({ conversationId, limit: 50 });
      discardComposeDraft();
    } catch {
      if (conversationId === undefined) {
        setComposeError("create");
      } else {
        await checkComposeDelivery(conversationId, attempt);
      }
    } finally {
      if (conversationId !== undefined) {
        setSelectedConvoId(conversationId);
        void utils.messaging.listConversations.invalidate();
      }
      composeInFlight.current = false;
      setIsSendingCompose(false);
    }
  }

  const inputStyle = {
    width: "100%",
    padding: "8px 12px",
    backgroundColor: "#222",
    border: "1px solid #444",
    borderRadius: 6,
    color: "#ededed",
    fontSize: "0.85rem",
  };

  return (
    <div style={{ maxWidth: 800, margin: "0 auto" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "1.5rem" }}>
        <h2 style={{ margin: 0 }}>Messages</h2>
        <div style={{ display: "flex", gap: 8 }}>
          {!isReadOnly && (
            <button
              onClick={toggleCompose}
              disabled={isSendingCompose}
              style={{
                padding: "6px 14px",
                backgroundColor: "#2563eb",
                border: "none",
                borderRadius: 6,
                color: "#fff",
                cursor: "pointer",
                fontSize: "0.8rem",
              }}
            >
              {!isComposeOpen ? "New Message" : hasCreatedConversation ? "Discard Draft" : "Cancel"}
            </button>
          )}
          <button
            onClick={() => router.push("/")}
            style={{ background: "none", border: "1px solid #444", color: "#999", padding: "6px 14px", borderRadius: 6, cursor: "pointer", fontSize: "0.8rem" }}
          >
            Dashboard
          </button>
        </div>
      </div>

      {isReadOnly && (
        <p role="note" style={{ color: "#999", fontSize: "0.85rem" }}>
          Messages are read-only for family caregivers.
        </p>
      )}

      {isUnlinked && (
        <p style={{ color: "#ef4444" }}>
          Your account is not linked to a patient record. Please contact your care team.
        </p>
      )}

      {/* Compose new message */}
      {isComposeOpen && (
        <div style={{ backgroundColor: "#1a1a1a", border: "1px solid #2a2a2a", borderRadius: 8, padding: "1.25rem", marginBottom: "1.5rem" }}>
          <h3 style={{ margin: "0 0 1rem", fontSize: "0.95rem" }}>New Message to Care Team</h3>

          {!hasCreatedConversation && (
            <CareTeamRecipientNotice status={recipientStatus} onRetry={retryRecipients} />
          )}

          {composeError && (
            <p role="alert" style={{ color: "#ef4444" }}>
              {composeErrorMessages[composeError]}
            </p>
          )}

          <div style={{ marginBottom: "0.75rem" }}>
            <label htmlFor="compose-recipient" style={{ display: "block", marginBottom: 4, fontSize: "0.8rem", color: "#999" }}>To</label>
            <select
              id="compose-recipient"
              value={hasCreatedConversation || hasSelectedRecipient ? composeRecipient : ""}
              disabled={recipients.length === 0 || isRecipientLocked}
              onChange={(e) => setComposeRecipient(e.target.value)}
              style={{ ...inputStyle, cursor: recipients.length && !isRecipientLocked ? "pointer" : "not-allowed" }}
            >
              <option value="">Select care team member...</option>
              {hasCreatedConversation && !hasSelectedRecipient && (
                <option value={composeRecipient}>Selected care team member</option>
              )}
              {recipients.map((member) => (
                <option key={member.provider_id} value={member.provider_id}>
                  {member.role} — {member.specialty ?? "General"}
                </option>
              ))}
            </select>
          </div>

          <div style={{ marginBottom: "0.75rem" }}>
            <label htmlFor="compose-subject" style={{ display: "block", marginBottom: 4, fontSize: "0.8rem", color: "#999" }}>Subject</label>
            <input
              id="compose-subject"
              type="text"
              value={composeSubject}
              readOnly={isSendingCompose || hasCreatedConversation}
              onChange={(e) => setComposeSubject(e.target.value)}
              placeholder="What is this about?"
              style={inputStyle}
            />
          </div>

          <div style={{ marginBottom: "0.75rem" }}>
            <label htmlFor="compose-body" style={{ display: "block", marginBottom: 4, fontSize: "0.8rem", color: "#999" }}>Message</label>
            <textarea
              id="compose-body"
              value={composeBody}
              readOnly={isSendingCompose || needsDeliveryCheck}
              onChange={(e) => setComposeBody(e.target.value)}
              placeholder="Type your message..."
              rows={4}
              style={{ ...inputStyle, resize: "vertical" }}
            />
          </div>

          <button
            onClick={handleCompose}
            disabled={!canSubmitCompose}
            style={{
              padding: "8px 16px",
              backgroundColor: canSubmitCompose ? "#2563eb" : "#333",
              border: "none",
              borderRadius: 6,
              color: canSubmitCompose ? "#fff" : "#666",
              cursor: canSubmitCompose ? "pointer" : "not-allowed",
              fontSize: "0.85rem",
            }}
          >
            {needsDeliveryCheck
              ? isSendingCompose ? "Checking Delivery..." : "Check Delivery"
              : isSendingCompose ? "Sending..." : "Send Message"}
          </button>
        </div>
      )}

      {/* Conversation list */}
      {conversationsQuery.isError && (
        <p role="alert" style={{ color: "#ef4444" }}>Failed to load conversations. Please try refreshing.</p>
      )}

      {!isReadOnly && sendMutation.isError && (
        <div role="alert" style={{ backgroundColor: "#ef444420", border: "1px solid #ef4444", borderRadius: 8, padding: "0.75rem", marginBottom: "1rem", color: "#ef4444" }}>
          Failed to send message. Please try again.
        </div>
      )}

      {conversationsQuery.isLoading && <p style={{ color: "#999" }}>Loading conversations...</p>}

      {conversations.length === 0 && !conversationsQuery.isLoading && !isComposeOpen && (
        <p style={{ color: "#999", fontSize: "0.85rem" }}>
          No messages yet.
          {!isReadOnly && <> Use &quot;New Message&quot; to contact your care team.</>}
        </p>
      )}

      {conversations.map((convo) => (
        <div key={convo.id}>
          <button
            onClick={() => setSelectedConvoId(selectedConvoId === convo.id ? null : convo.id)}
            style={{
              display: "block",
              width: "100%",
              padding: "12px 16px",
              backgroundColor: selectedConvoId === convo.id ? "#1e3a5f" : "#1a1a1a",
              border: "1px solid #2a2a2a",
              borderRadius: selectedConvoId === convo.id ? "8px 8px 0 0" : 8,
              color: "#ededed",
              textAlign: "left",
              cursor: "pointer",
              marginBottom: selectedConvoId === convo.id ? 0 : 8,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between" }}>
              <span style={{ fontWeight: 600, fontSize: "0.85rem" }}>{convo.subject}</span>
              <span style={{ fontSize: "0.75rem", color: "#666" }}>{formatRelative(convo.updated_at)}</span>
            </div>
          </button>

          {/* Expanded thread */}
          {selectedConvoId === convo.id && (
            <div style={{
              backgroundColor: "#111",
              border: "1px solid #2a2a2a",
              borderTop: "none",
              borderRadius: "0 0 8px 8px",
              padding: 12,
              marginBottom: 8,
            }}>
              {messagesQuery.isLoading && <p style={{ color: "#999", fontSize: "0.85rem" }}>Loading...</p>}

              <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 12, maxHeight: 300, overflowY: "auto" }}>
                {[...messages].reverse().map((msg) => {
                  const isMe = msg.sender_id === user?.id;
                  return (
                    <div
                      key={msg.id}
                      style={{
                        alignSelf: isMe ? "flex-end" : "flex-start",
                        maxWidth: "80%",
                        padding: "8px 12px",
                        borderRadius: 10,
                        backgroundColor: isMe ? "#2563eb" : "#222",
                        fontSize: "0.85rem",
                      }}
                    >
                      {msg.body}
                      <div style={{ fontSize: "0.7rem", color: isMe ? "rgba(255,255,255,0.5)" : "#666", marginTop: 2, textAlign: "right" }}>
                        {formatRelative(msg.created_at)}
                      </div>
                    </div>
                  );
                })}
              </div>

              {!isReadOnly && composeConversation?.id !== convo.id && (
                <div style={{ display: "flex", gap: 8 }}>
                  <input
                    type="text"
                    value={replyText}
                    onChange={(e) => setReplyDraft({ conversationId: convo.id, text: e.target.value })}
                    onKeyDown={(e) => e.key === "Enter" && handleSend()}
                    placeholder="Reply..."
                    aria-label="Reply to conversation"
                    style={{ ...inputStyle, flex: 1 }}
                  />
                  <button
                    onClick={handleSend}
                    disabled={!replyText.trim() || sendMutation.isPending}
                    style={{
                      padding: "8px 16px",
                      backgroundColor: replyText.trim() ? "#2563eb" : "#333",
                      border: "none",
                      borderRadius: 6,
                      color: replyText.trim() ? "#fff" : "#666",
                      cursor: replyText.trim() ? "pointer" : "not-allowed",
                      fontSize: "0.85rem",
                    }}
                  >
                    Send
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

export default function PatientMessagesPage() {
  return (
    <AuthGuard>
      <PatientMessagesContent />
    </AuthGuard>
  );
}
