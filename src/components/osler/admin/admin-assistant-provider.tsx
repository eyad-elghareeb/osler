"use client";

/**
 * The admin assistant's conversation, held above the admin routes.
 *
 * It lives in the admin shell, not in a page, so moving between admin pages
 * does not remount it and the conversation survives the navigation.
 * Switching batch workspace resets it in place (window closed, proposal
 * and undo dropped, in-flight turns ignored) so nothing from the old
 * batch can render or act inside the new one — without remounting the
 * shell around it, which a keyed provider would do on every switch and
 * on the workspace's first resolve. The
 * conversation itself is kept in the database, one row per admin: it carries
 * tool output - ticket bodies, user rows - so it belongs where the instance
 * already keeps admin data, not in a browser store, and only the admin who had
 * it can read it back. A row is dropped 30 days after its last change, and
 * clearing deletes it immediately.
 *
 * Admin-only twice over: the window renders nothing unless the signed-in user
 * is an admin, and the route refuses anyone else regardless of what the browser
 * sends.
 */

import { isAdminRole } from "@/lib/osler/roles";
import * as React from "react";
import { aiApi } from "@/components/osler/admin/admin-api";
import { useAdminIdentity } from "@/components/osler/admin/admin-context";
import {
  parseAssistantPreview,
  type AssistantActivity,
  type AssistantPreview,
  parseUndoProposal,
  type AssistantUndoProposal,
} from "@/components/osler/admin/admin-assistant-protocol";

export interface AssistantMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  /** Tools this turn used, in order. */
  tools?: Array<{ name: string; kind: "read" | "write"; ok: boolean }>;
}

export interface AssistantProposal {
  token: string;
  tool: string;
  args: Record<string, unknown>;
  summary: string;
  call: { name: string; arguments: Record<string, unknown> };
  /** Before/after preview for the card, or null from an older worker. */
  preview: AssistantPreview | null;
  /** Set when this proposal is the inverse of an executed action: the card
   *  says so, and confirming it is the same signed confirmation as always. */
  undoOf?: string;
  expiresAt?: number;
}

interface AssistantState {
  messages: AssistantMessage[];
  proposal: AssistantProposal | null;
  /** The inverse of the last executed reversible action, offered but not
   *  opened: the Undo button turns it into the proposal card, and only
   *  confirming that card runs anything. Null when the last action had no
   *  safe inverse, or the offer expired or was dismissed. */
  undo: AssistantUndoProposal | null;
  busy: boolean;
  /** What the running turn is doing - thinking, or the tool it is executing -
   *  so the waiting line names it instead of spinning. Null when idle. */
  activity: AssistantActivity | null;
  error: string | null;
  open: boolean;
  /** True until the stored conversation has been read, so the composer can
   *  wait rather than race the restore. */
  restoring: boolean;
  send: (text: string) => Promise<void>;
  confirm: () => Promise<void>;
  cancel: () => void;
  /** Open the undo offer as the proposal card. Runs nothing by itself. */
  requestUndo: () => void;
  dismissUndo: () => void;
  setOpen: (open: boolean) => void;
  clear: () => void;
}

const AssistantContext = React.createContext<AssistantState | null>(null);

export function useAdminAssistant(): AssistantState {
  const ctx = React.useContext(AssistantContext);
  if (!ctx) throw new Error("useAdminAssistant must be used within AdminAssistantProvider");
  return ctx;
}

function newId(): string {
  return `m-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function AdminAssistantProvider({
  children,
  workspaceKey,
}: {
  children: React.ReactNode;
  /** The batch workspace the shell is showing; a change resets the
   *  assistant (see the header note). */
  workspaceKey: string;
}) {
  // Read from the shell rather than passed in: the provider sits inside
  // AdminShell's AdminProvider, which is what keeps it alive across pages.
  const identity = useAdminIdentity();
  const isAdmin = identity.capabilities.manageInstance ?? isAdminRole(identity.user.role);
  const [messages, setMessages] = React.useState<AssistantMessage[]>([]);
  const [proposal, setProposal] = React.useState<AssistantProposal | null>(null);
  const [undo, setUndo] = React.useState<AssistantUndoProposal | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [activity, setActivity] = React.useState<AssistantActivity | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [open, setOpen] = React.useState(false);
  const [restoring, setRestoring] = React.useState(false);
  // Saving is only allowed once the stored conversation has been read: writing
  // before that would replace a real history with the empty state.
  const loaded = React.useRef(false);
  // What is already on the server. Mounting must not write anything: a page
  // load is not a change, and a save per load is a write per load.
  const lastSaved = React.useRef<string>("[]");
  // Turns capture the generation they started in; a batch switch bumps it
  // and their results are dropped, the way a remount used to drop them.
  const generation = React.useRef(0);
  const seenWorkspace = React.useRef(workspaceKey);
  React.useEffect(() => {
    if (seenWorkspace.current === workspaceKey) return;
    seenWorkspace.current = workspaceKey;
    generation.current += 1;
    setOpen(false);
    setProposal(null);
    setUndo(null);
    setError(null);
    setActivity(null);
    setBusy(false);
  }, [workspaceKey]);

  React.useEffect(() => {
    if (!isAdmin) return;
    let cancelled = false;
    setRestoring(true);
    aiApi
      .assistantConversation()
      .then((result) => {
        if (cancelled) return;
        const restored = Array.isArray(result?.messages)
          ? (result.messages as AssistantMessage[]).filter((m) => m && typeof m.content === "string")
          : [];
        lastSaved.current = JSON.stringify(restored);
        if (restored.length) setMessages(restored);
      })
      .catch(() => {
        // An unreadable history is not worth blocking the assistant over; it
        // starts empty and the next turn saves over it.
        lastSaved.current = "[]";
      })
      .finally(() => {
        if (cancelled) return;
        loaded.current = true;
        setRestoring(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isAdmin]);

  // Persist after the turn settles, not per streamed token: the whole
  // conversation is one row.
  const persistTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  React.useEffect(() => {
    if (!isAdmin || !loaded.current) return;
    if (!messages.length) return;
    const snapshot = messages;
    if (JSON.stringify(snapshot) === lastSaved.current) return;
    if (persistTimer.current) clearTimeout(persistTimer.current);
    persistTimer.current = setTimeout(() => {
      persistTimer.current = null;
      const payload = JSON.stringify(snapshot);
      if (payload === lastSaved.current) return;
      lastSaved.current = payload;
      void aiApi.saveAssistantConversation(snapshot).catch(() => {
        // The write failed, so the server still holds the older conversation:
        // forget the claim that it is saved, or the next edit would think
        // there is nothing to send.
        lastSaved.current = "";
      });
    }, 900);
    return () => {
      if (persistTimer.current) clearTimeout(persistTimer.current);
    };
  }, [isAdmin, messages]);

  // An undo offer retires itself when its token expires: a button that can
  // only be refused is worse than no button. An already-open undo card is
  // left alone - the admin is reading it, and confirming an expired token
  // is refused by the server with its reason.
  React.useEffect(() => {
    if (!undo) return;
    const delay = undo.expiresAt - Date.now();
    if (delay <= 0) {
      setUndo(null);
      return;
    }
    const timer = setTimeout(() => setUndo(null), delay);
    return () => clearTimeout(timer);
  }, [undo]);

  const send = React.useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      // A waiting proposal must be confirmed or cancelled first: a new turn
      // would strand its token and bury the card under a fresh exchange.
      if (!trimmed || busy || !isAdmin || restoring || proposal) return;
      setError(null);
      // Moving on to a new turn retires the undo offer for the last one.
      setUndo(null);
      setBusy(true);
      // Thinking from the first moment, before the stream's first line: the
      // line never sits on a label from the turn before.
      setActivity({ phase: "thinking" });
      const gen = generation.current;
      const userMessage: AssistantMessage = { id: newId(), role: "user", content: trimmed };
      const history = [...messages, userMessage];
      setMessages(history);
      try {
        const result = await aiApi.assistant(
          history.map((message) => ({ role: message.role, content: message.content })),
          (next) => { if (gen === generation.current) setActivity(next); },
        );
        if (gen !== generation.current) return;
        if (result.kind === "content") {
          setMessages((prev) => [
            ...prev,
            { id: newId(), role: "assistant", content: result.content, tools: result.toolCalls },
          ]);
          setProposal(null);
        } else if (result.kind === "proposal") {
          setProposal({
            token: result.token,
            tool: result.tool,
            args: result.args,
            summary: result.summary,
            call: result.call,
            preview: parseAssistantPreview(result.preview),
          });
          // The card carries the summary, because the card is what the admin
          // acts on. Repeating it in a bubble above it says the same thing
          // twice and pushes the arguments further down.
          setMessages((prev) => [
            ...prev,
            { id: newId(), role: "assistant", content: "", tools: result.toolCalls ?? [] },
          ]);
        } else {
          setMessages((prev) => [
            ...prev,
            { id: newId(), role: "assistant", content: result.reason },
          ]);
          setProposal(null);
        }
      } catch (err) {
        if (gen === generation.current) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (gen === generation.current) {
          setBusy(false);
          setActivity(null);
        }
      }
    },
    [busy, isAdmin, messages, proposal, restoring],
  );

  const confirm = React.useCallback(async () => {
    if (!proposal || busy) return;
    setBusy(true);
    // The confirmed write is the one tool whose name the client already
    // knows, so its waiting line names it too.
    setActivity({ phase: "tool", tool: proposal.tool, kind: "write" });
    setError(null);
    const gen = generation.current;
    try {
      const result = await aiApi.assistantConfirm(proposal.token);
      if (gen !== generation.current) return;
      setMessages((prev) => [
        ...prev,
        {
          id: newId(),
          role: "assistant",
          content: result.ok ? result.summary : (result.error ?? "The action was not carried out."),
          tools: [{ name: proposal.tool, kind: "write", ok: result.ok }],
        },
      ]);
      setProposal(null);
      // The inverse of what just ran, when the server offered one and it
      // passes the client's own allowlist check. Confirming an undo can
      // itself earn an offer (undoing the undo); each still needs its own
      // confirmation card.
      setUndo(result.ok ? parseUndoProposal(result.undo) : null);
    } catch (err) {
      if (gen === generation.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (gen === generation.current) {
        setBusy(false);
        setActivity(null);
      }
    }
  }, [busy, proposal]);

  const cancel = React.useCallback(() => {
    if (!proposal) return;
    // Cancelling an undo card just closes it: the executed action stands,
    // and there is nothing to narrate.
    if (!proposal.undoOf) {
      setMessages((prev) => [
        ...prev,
        { id: newId(), role: "assistant", content: `Cancelled: ${proposal.tool} was not run.` },
      ]);
    }
    setProposal(null);
  }, [proposal]);

  const requestUndo = React.useCallback(() => {
    if (!undo || busy || proposal) return;
    // The button opens the confirmation card; it does not run the
    // inverse. The card shows the exact inverse call, and only its
    // Confirm spends the undo token.
    setProposal({
      token: undo.token,
      tool: undo.tool,
      args: undo.args,
      summary: undo.summary,
      call: undo.call,
      undoOf: undo.undoOf,
      expiresAt: undo.expiresAt,
      preview: null,
    });
    setUndo(null);
  }, [busy, proposal, undo]);

  const dismissUndo = React.useCallback(() => setUndo(null), []);

  const clear = React.useCallback(() => {
    setMessages([]);
    setProposal(null);
    setUndo(null);
    setError(null);
    // Clearing deletes the stored row now. A failure here leaves the screen
    // clear and the row to the retention pass, so it is not surfaced as an
    // error the admin has to act on.
    void aiApi.clearAssistantConversation().catch(() => undefined);
  }, []);

  const value: AssistantState = {
    messages,
    proposal,
    undo,
    busy,
    activity,
    error,
    open,
    restoring,
    send,
    confirm,
    cancel,
    requestUndo,
    dismissUndo,
    setOpen,
    clear,
  };

  return <AssistantContext.Provider value={value}>{children}</AssistantContext.Provider>;
}
