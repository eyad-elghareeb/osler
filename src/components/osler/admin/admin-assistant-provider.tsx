"use client";

/**
 * The admin assistant's conversation, held above the admin routes.
 *
 * It lives in the admin layout, not in a page, so moving between admin pages
 * does not remount it and the conversation survives the navigation. The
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
}

interface AssistantState {
  messages: AssistantMessage[];
  proposal: AssistantProposal | null;
  busy: boolean;
  /** What the running turn is doing - thinking, or the tool it is executing -
   *  so the waiting line names it instead of spinning. Null when idle. */
  activity: AssistantActivity | null;
  error: string | null;
  open: boolean;
  collapsed: boolean;
  /** True until the stored conversation has been read, so the composer can
   *  wait rather than race the restore. */
  restoring: boolean;
  send: (text: string) => Promise<void>;
  confirm: () => Promise<void>;
  cancel: () => void;
  setOpen: (open: boolean) => void;
  setCollapsed: (collapsed: boolean) => void;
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

export function AdminAssistantProvider({ children }: { children: React.ReactNode }) {
  // Read from the shell rather than passed in: the provider sits inside
  // AdminShell in the layout, which is what keeps it alive across pages.
  const identity = useAdminIdentity();
  const isAdmin = isAdminRole(identity.user.role);
  const [messages, setMessages] = React.useState<AssistantMessage[]>([]);
  const [proposal, setProposal] = React.useState<AssistantProposal | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [activity, setActivity] = React.useState<AssistantActivity | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [open, setOpen] = React.useState(false);
  const [collapsed, setCollapsed] = React.useState(false);
  const [restoring, setRestoring] = React.useState(false);
  // Saving is only allowed once the stored conversation has been read: writing
  // before that would replace a real history with the empty state.
  const loaded = React.useRef(false);
  // What is already on the server. Mounting must not write anything: a page
  // load is not a change, and a save per load is a write per load.
  const lastSaved = React.useRef<string>("[]");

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

  const send = React.useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      // A waiting proposal must be confirmed or cancelled first: a new turn
      // would strand its token and bury the card under a fresh exchange.
      if (!trimmed || busy || !isAdmin || restoring || proposal) return;
      setError(null);
      setBusy(true);
      // Thinking from the first moment, before the stream's first line: the
      // line never sits on a label from the turn before.
      setActivity({ phase: "thinking" });
      const userMessage: AssistantMessage = { id: newId(), role: "user", content: trimmed };
      const history = [...messages, userMessage];
      setMessages(history);
      try {
        const result = await aiApi.assistant(
          history.map((message) => ({ role: message.role, content: message.content })),
          setActivity,
        );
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
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
        setActivity(null);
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
    try {
      const result = await aiApi.assistantConfirm(proposal.token);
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
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      setActivity(null);
    }
  }, [busy, proposal]);

  const cancel = React.useCallback(() => {
    if (!proposal) return;
    setMessages((prev) => [
      ...prev,
      { id: newId(), role: "assistant", content: `Cancelled: ${proposal.tool} was not run.` },
    ]);
    setProposal(null);
  }, [proposal]);

  const clear = React.useCallback(() => {
    setMessages([]);
    setProposal(null);
    setError(null);
    // Clearing deletes the stored row now. A failure here leaves the screen
    // clear and the row to the retention pass, so it is not surfaced as an
    // error the admin has to act on.
    void aiApi.clearAssistantConversation().catch(() => undefined);
  }, []);

  const value: AssistantState = {
    messages,
    proposal,
    busy,
    activity,
    error,
    open,
    collapsed,
    restoring,
    send,
    confirm,
    cancel,
    setOpen,
    setCollapsed,
    clear,
  };

  return <AssistantContext.Provider value={value}>{children}</AssistantContext.Provider>;
}
