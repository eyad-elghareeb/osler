"use client";

/**
 * The admin assistant's conversation, held above the admin routes.
 *
 * It lives in the admin layout, not in a page, so moving between admin pages
 * does not remount it and the conversation survives the navigation. It is held
 * in memory for the session on purpose: the conversation carries tool output -
 * ticket bodies, user rows - and that does not belong in a browser store
 * without the owner deciding it should. A reload starts fresh, and the window
 * says so.
 *
 * Admin-only twice over: the window renders nothing unless the signed-in user
 * is an admin, and the route refuses anyone else regardless of what the browser
 * sends.
 */

import * as React from "react";
import { aiApi } from "@/components/osler/admin/admin-api";
import { useAdminIdentity } from "@/components/osler/admin/admin-context";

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
}

interface AssistantState {
  messages: AssistantMessage[];
  proposal: AssistantProposal | null;
  busy: boolean;
  error: string | null;
  open: boolean;
  collapsed: boolean;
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
  const isAdmin = identity.user.role === "admin";
  const [messages, setMessages] = React.useState<AssistantMessage[]>([]);
  const [proposal, setProposal] = React.useState<AssistantProposal | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [open, setOpen] = React.useState(false);
  const [collapsed, setCollapsed] = React.useState(false);

  const send = React.useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed || busy || !isAdmin) return;
      setError(null);
      setBusy(true);
      const userMessage: AssistantMessage = { id: newId(), role: "user", content: trimmed };
      const history = [...messages, userMessage];
      setMessages(history);
      try {
        const result = await aiApi.assistant(
          history.map((message) => ({ role: message.role, content: message.content })),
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
      }
    },
    [busy, isAdmin, messages],
  );

  const confirm = React.useCallback(async () => {
    if (!proposal || busy) return;
    setBusy(true);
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
  }, []);

  const value: AssistantState = {
    messages,
    proposal,
    busy,
    error,
    open,
    collapsed,
    send,
    confirm,
    cancel,
    setOpen,
    setCollapsed,
    clear,
  };

  return <AssistantContext.Provider value={value}>{children}</AssistantContext.Provider>;
}
