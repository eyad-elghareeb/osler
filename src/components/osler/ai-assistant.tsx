"use client";

import { useEscapeLayer } from "@/lib/osler/escape-stack";
import { useModalFocus } from "@/lib/osler/use-modal-focus";
import * as React from "react";
import { m as Motion, AnimatePresence } from "framer-motion";
import {
  Bot,
  Send,
  Sparkles,
  User as UserIcon,
  Trash2,
  X,
  Settings,
  ChevronDown,
  ChevronUp,
  AlertCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { readLocal, writeLocal, removeLocal } from "@/lib/osler/local";
import { choiceLetter } from "@/lib/osler/i18n";
import { usePlatform } from "@/hooks/use-platform";
import { useI18n } from "@/components/osler/i18n-provider";
import {
  useResizableSidebar,
  SidebarResizeHandle,
} from "@/hooks/use-resizable-sidebar";
import { useSwipeBackDismiss } from "@/hooks/use-swipe-back-dismiss";
import { GEMINI_CLOUD_SYNCED_FLAG } from "@/lib/osler/cloud";
import { randomId } from "@/lib/osler/random";
import { Combobox } from "@/components/osler/combobox";
import { ThinkingStatus } from "@/components/osler/thinking-status";
import { StreamingMarkdown } from "@/components/osler/streaming-markdown";
import { MOTION_TRANSITION, MOTION_SPRING } from "@/lib/osler/motion";

import { GEMINI_MODELS as MODELS, DEFAULT_GEMINI_MODEL, modelDescriptor } from "@/lib/osler/gemini-models";
import { geminiRequest, hasGeminiAccess } from "@/lib/osler/gemini-transport";
import { getConfig } from "@/lib/osler/config";
import { InstanceChatRefusal, instanceAiReady, streamInstanceChat } from "@/lib/osler/ai-instance";

const STORAGE_KEYS = {
  apiKey: "osler_gemini_api_key",
  model: "osler_gemini_model",
  maxWait: "osler_gemini_max_wait",
} as const;

interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
  timestamp: number;
}

const STORAGE_KEY = "osler-ai-chat-v1";

const SUGGESTIONS = [
  "Explain the difference between systolic and diastolic heart failure.",
  "What are the indications for IV thrombolysis in ischemic stroke?",
  "Walk me through the GOLD classification for COPD.",
  "How do I interpret an arterial blood gas?",
  "What's the workup for suspected pulmonary embolism?",
  "Compare asthma vs COPD pathophysiology.",
  "What are the complications of cirrhosis?",
  "How do I manage acute STEMI?",
];

interface AiAssistantProps {
  open?: boolean;
  onClose?: () => void;
  /**
   * Who owns the chrome. "standalone" (default) renders the panel's own
   * header with title and close. "window" is for a host window that already
   * carries the title and the close button (the UrWorld tool window): the
   * internal header collapses to a compact context bar so the title and
   * the close control are never duplicated inside it.
   */
  chrome?: "standalone" | "window";
  questionContext?: {
    stem: string;
    choices?: string[];
    correct?: number;
    engine: string;
    submitted: boolean;
    /** Declared language of the pack — so option letters match the session. */
    lang?: string;
  };
}

function buildSystemPrompt(): string {
  return [
    "You are a medical quiz tutor and study assistant for USMLE prep.",
    "",
    "Your purpose is to help students understand medical concepts, clarify doubts, and deepen their knowledge through clear, focused explanations.",
    "",
    "Rules:",
    "- Answer in 1-3 short sentences or a few bullet points.",
    "- Be direct and concise. No introductions, no conclusions, no fluff.",
    "- When explaining concepts, reference the specific question context provided.",
    "- If you need more information to give a precise answer, ask a focused follow-up question.",
    "- Always maintain an encouraging, educational tone.",
    "- Use clear language appropriate for medical students.",
    "- Reply in the same language the student writes in (Arabic, English, or a natural mix); clinical terms may stay in English.",
    "",
    "Scope:",
    "- Focus on medical and health sciences education.",
    "- For questions outside this scope, politely redirect to the question at hand.",
  ].join("\n");
}

function buildUserPrompt(context: NonNullable<AiAssistantProps["questionContext"]>, userQuery: string): string {
  let ctx = "## Current Question\n" + (context.stem || "");
  if (context.choices?.length) {
    context.choices.forEach((opt, i) => {
      ctx += "\n" + choiceLetter(i, context.lang) + ". " + opt;
    });
    const correctIdx = context.correct ?? -1;
    if (context.submitted && correctIdx >= 0 && context.choices[correctIdx]) {
      ctx += "\n\nCorrect answer: " + choiceLetter(correctIdx, context.lang) + ". " + context.choices[correctIdx];
    }
  }
  ctx += "\n\n## My Question\n" + userQuery;
  return ctx;
}

export function AiAssistant({
  open,
  onClose,
  chrome = "standalone",
  questionContext,
}: AiAssistantProps) {
  const inWindow = chrome === "window";
  const { t, rtl } = useI18n();
  const platform = usePlatform();
  const resizable = useResizableSidebar({
    storageKey: "osler-ai-assistant-width",
    defaultWidth: 384,
    minWidth: 320,
    maxWidth: 640,
    disabled: platform.isPhone,
  });
  const [messages, setMessages] = React.useState<Message[]>(() => loadChat());
  const [input, setInput] = React.useState("");
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [showSettings, setShowSettings] = React.useState(false);
  const [showContext, setShowContext] = React.useState(false);

  const [apiKey, setApiKey] = React.useState("");
  const [model, setModel] = React.useState<string>(DEFAULT_GEMINI_MODEL);
  const [maxWait, setMaxWait] = React.useState("30");

  const scrollRef = React.useRef<HTMLDivElement>(null);
  const inputRef = React.useRef<HTMLTextAreaElement>(null);

  // ── Swipe-to-dismiss (mirrors Settings NavigationStack pattern) ──────
  // Only meaningful in overlay mode (when `open`/`onClose` are provided).
  // The hook returns {} when disabled, so the embedded-mode render path is
  // unaffected. We still MUST call it unconditionally to satisfy the Rules
  // of Hooks.
  const isOverlay = open !== undefined && !!onClose;
  const isPhone = platform.isPhone;
  // Disable swipe while the inner settings panel is open so the user
  // doesn't lose their API-key form mid-edit.
  const modalRef = useModalFocus<HTMLDivElement>(isOverlay && !!open && isPhone, {
    initialFocus: "container",
    restoreFocus: !open,
  });
  useEscapeLayer(isOverlay && !!open, () => {
    if (showSettings) setShowSettings(false);
    else onClose?.();
    return true;
  }, modalRef);
  const dismissProps = useSwipeBackDismiss({
    onDismiss: () => onClose?.(),
    direction: isPhone ? "vertical" : "horizontal",
    rtl,
    disabled: !isOverlay || showSettings,
  });

  React.useEffect(() => {
    setApiKey(readLocal(STORAGE_KEYS.apiKey) ?? "");
    setModel(readLocal(STORAGE_KEYS.model) ?? (getConfig().defaults.ai.model || DEFAULT_GEMINI_MODEL));
    setMaxWait(readLocal(STORAGE_KEYS.maxWait) ?? "30");
    // The conversation is kept on this device and nowhere else, so it is read
    // back here. Before this it was written and never restored, which is a
    // history that exists only until the panel closes.
    try {
      const saved = readLocal(STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          const restored = parsed
            .filter((m) => m && typeof m.content === "string" && (m.role === "user" || m.role === "assistant"))
            .slice(-60)
            .map((m) => ({
              id: typeof m.id === "string" ? m.id : randomId(),
              role: m.role as "user" | "assistant",
              content: m.content,
              timestamp: typeof m.timestamp === "number" ? m.timestamp : Date.now(),
            }));
          if (restored.length) setMessages(restored);
        }
      }
    } catch {
      // A corrupted entry is dropped rather than shown: a bad history is worse
      // than none.
      removeLocal(STORAGE_KEY);
    }
  }, []);

  // Persist (trailing-throttled): every streamed token updates `messages`,
  // and a synchronous JSON write per token main-thread-hitches the stream.
  // Writes land 1.2s after the last change instead.
  const lastPersistAt = React.useRef(0);
  const persistTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  React.useEffect(() => {
    if (typeof window === "undefined") return;
    const snapshot = messages;
    const write = () => {
      persistTimer.current = null;
      lastPersistAt.current = Date.now();
      // A refused write costs the history, not the panel: the next open starts
      // from an empty conversation rather than from a stale one.
      writeLocal(STORAGE_KEY, JSON.stringify(snapshot));
    };
    if (persistTimer.current) clearTimeout(persistTimer.current);
    if (Date.now() - lastPersistAt.current > 2000) write();
    else persistTimer.current = setTimeout(write, 1200);
    return () => {
      if (persistTimer.current) clearTimeout(persistTimer.current);
    };
  }, [messages]);

  // Auto-scroll: instant while streaming (a smooth scroll re-triggered per
  // token chases its own tail and lags behind the growing bubble), smooth
  // for discrete sends.
  React.useEffect(() => {
    const el = scrollRef.current;
    // Nothing to scroll to in the empty state, and scrolling anyway parks
    // a short window at the suggestions with the tutor heading clipped
    // above the fold.
    if (!el || messages.length === 0) return;
    if (loading) {
      el.scrollTop = el.scrollHeight;
    } else {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    }
    // `open` is a dependency because a restored conversation opens at the top:
    // the newest turn, the one being answered, would be off screen.
  }, [messages, loading, open]);

  // Initialize welcome message on open / question change
  React.useEffect(() => {
    if (open) {
      // Seed the welcome line only when there is nothing to show. Reopening
      // the panel used to replace the conversation with it.
      setMessages((prev) =>
        prev.length
          ? prev
          : [
              {
                id: randomId(),
                role: "assistant",
                content: t("ai.chatCleared"),
                timestamp: Date.now(),
              },
            ],
      );
      setError(null);
      // No autofocus on phone: it opens the keyboard over the panel and
      // defeats the container-focus modal contract.
      if (!isPhone) setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 150);
    }
  }, [open, questionContext?.stem]);

  /** A blocked or full store must not leave the panel showing a key it never
   *  kept: the writes are best-effort, the "configured" state is not. */
  const persistPref = (write: () => boolean): boolean => {
    if (write()) {
      setError(null);
      return true;
    }
    setError(t("ai.error.storageRefused"));
    return false;
  };

  const saveApiKey = (key: string) => {
    const wrote = persistPref(() => {
      // A locally-entered key isn't a cloud-synced copy — clear the
      // reconciliation flag so a future cloud removal doesn't wipe it.
      return writeLocal(STORAGE_KEYS.apiKey, key) && removeLocal(GEMINI_CLOUD_SYNCED_FLAG);
    });
    if (wrote) setApiKey(key);
  };
  const saveModel = (m: string) => {
    if (persistPref(() => writeLocal(STORAGE_KEYS.model, m))) setModel(m);
  };
  const saveMaxWait = (w: string) => {
    if (persistPref(() => writeLocal(STORAGE_KEYS.maxWait, w))) setMaxWait(w);
  };

  const send = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || loading) return;
    // Two ways in, and the instance's is preferred when it exists: the key stays
    // on the server, the instance's caps and ledger apply, and the student never
    // holds a provider secret. The direct Gemini path remains for an instance
    // that has no AI configured.
    const viaInstance = await instanceAiReady();
    // A signed-in user's key lives on their account and is used server-side, so
    // "no key in localStorage" no longer means "cannot ask".
    if (!viaInstance && !hasGeminiAccess(apiKey)) {
      setError(t("ai.error.noKey"));
      setShowSettings(true);
      return;
    }

    setInput("");
    setError(null);
    setLoading(true);

    const userMsg: Message = {
      id: randomId(),
      role: "user",
      content: trimmed,
      timestamp: Date.now(),
    };
    // The assistant reply is appended immediately and grows in place as
    // SSE tokens arrive — the answer writes itself instead of spawning.
    const assistantId = randomId();
    setMessages((m) => [
      ...m,
      userMsg,
      { id: assistantId, role: "assistant", content: "", timestamp: Date.now() },
    ]);

    let streamed = "";
    const paintStreamed = () =>
      setMessages((prev) =>
        prev.map((m) => (m.id === assistantId ? { ...m, content: streamed } : m))
      );

    try {
      const chatMessages = messages.map((m) => ({
        role: m.role === "user" ? "user" : "model",
        parts: [{ text: m.content }],
      }));
      chatMessages.push({
        role: "user",
        parts: [
          {
            text: questionContext
              ? buildUserPrompt(questionContext, trimmed)
              : trimmed,
          },
        ],
      });

      const controller = new AbortController();
      const timeoutMs = parseInt(maxWait) * 1000 || 30000;
      // Idle timeout — reset on every chunk so a long healthy stream is
      // never cut off; maxWait now bounds silence, not total duration.
      let timeoutId = setTimeout(() => controller.abort(), timeoutMs);
      const resetIdleTimeout = () => {
        clearTimeout(timeoutId);
        timeoutId = setTimeout(() => controller.abort(), timeoutMs);
      };

      if (viaInstance) {
        // The tutor feature as the instance configures it: model, temperature
        // and output cap are the server's, and the answer streams back the same
        // way it does from Google.
        await streamInstanceChat({
          feature: "tutor",
          signal: controller.signal,
          messages: [
            { role: "system", content: buildSystemPrompt() },
            ...messages
              .filter((m) => m.content && m.content.trim())
              .map((m) => ({ role: m.role === "user" ? "user" : "assistant", content: m.content })),
            {
              role: "user",
              content: questionContext ? buildUserPrompt(questionContext, trimmed) : trimmed,
            },
          ],
          onDelta: (piece) => {
            streamed += piece;
            resetIdleTimeout();
            paintStreamed();
          },
        });
        clearTimeout(timeoutId);
        if (!streamed.trim()) throw new Error(t("ai.error.noResponse"));
        return;
      }

      const res = await geminiRequest({
        endpoint: "streamGenerateContent",
        feature: "tutor",
        model,
        localKey: apiKey,
        signal: controller.signal,
        body: {
          systemInstruction: { parts: [{ text: buildSystemPrompt() }] },
          contents: chatMessages,
          generationConfig: { temperature: 0.3, maxOutputTokens: 1024 },
        },
      });

      if (!res.ok) {
        clearTimeout(timeoutId);
        const errBody = await res.text().catch(() => "");
        throw new Error(errBody || `HTTP ${res.status}`);
      }
      if (!res.body) throw new Error(t("ai.error.noResponse"));

      // Same SSE contract as the OSCE studio (mirrors js-genai's
      // processStreamResponse): data:-prefixed JSON events, mid-stream
      // {"error": ...} chunks surface their message, final event may lack
      // a trailing newline so the buffer is flushed after the loop.
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      const handleDataLine = (line: string) => {
        if (!line.startsWith("data:")) return;
        const json = line.slice(5).trim();
        if (!json) return;
        let chunk: {
          error?: { message?: string };
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        try {
          chunk = JSON.parse(json);
        } catch {
          return;
        }
        if (chunk && typeof chunk === "object" && chunk.error) {
          throw new Error(chunk.error.message || "Gemini stream error");
        }
        const parts = chunk?.candidates?.[0]?.content?.parts;
        const piece = Array.isArray(parts)
          ? parts.map((p) => p.text ?? "").join("")
          : "";
        if (piece) {
          streamed += piece;
          paintStreamed();
        }
      };
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          resetIdleTimeout();
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split("\n");
          buf = lines.pop() ?? "";
          for (const line of lines) handleDataLine(line.trim());
        }
        for (const line of buf.split("\n")) handleDataLine(line.trim());
      } finally {
        clearTimeout(timeoutId);
        reader.releaseLock();
      }

      if (!streamed.trim()) throw new Error(t("ai.error.noResponse"));
    } catch (err: any) {
      // Drop the empty placeholder on failure; keep any partial answer.
      if (!streamed.trim()) {
        setMessages((prev) => prev.filter((m) => m.id !== assistantId));
      }
      if (err instanceof InstanceChatRefusal) {
        // A refusal the route named: the sentence says what happened and, when
        // the limit lifts on its own, when. A raw 429 tells a student nothing.
        setError(t(err.detail.key as Parameters<typeof t>[0], err.detail.params));
      } else if (err.name === "AbortError") {
        setError(t("ai.error.timeout"));
      } else {
        setError(
          err.message?.includes("API_KEY")
            ? t("ai.error.invalidKey")
            : err.message || t("ai.error.requestFailed")
        );
      }
    } finally {
      setLoading(false);
    }
  };

  const clear = () => {
    // Clearing means gone from this device, not hidden: the stored copy goes
    // with it.
    removeLocal(STORAGE_KEY);
    setMessages([
      {
        id: randomId(),
        role: "assistant",
        content: t("ai.chatCleared"),
        timestamp: Date.now(),
      },
    ]);
    setError(null);
  };

  const contextLine = questionContext
    ? t("ai.subtitle.context", { engine: questionContext.engine })
    : t("ai.subtitle.general");
  const settingsButton = (
    <button
      onClick={() => setShowSettings(!showSettings)}
      className={cn(
        "size-7 rounded-lg flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 active:scale-95 shrink-0",
        showSettings ? "bg-primary/15 text-primary-bright" : "hover:bg-muted active:bg-muted/80 text-muted-foreground",
      )}
      title={t("ai.settings")}
      aria-label={t("ai.settings")}
      aria-expanded={showSettings}
      aria-controls={showSettings ? "ai-assistant-settings" : undefined}
    >
      <Settings className="size-3.5" />
    </button>
  );

  const content = (
    <div className="flex flex-col h-full min-h-0">
      {inWindow ? (
        /* The host window owns the title and the close button, so all that
           remains here is the context line and the settings gear, on one
           compact bar. No safe-area padding: the window header above this
           bar is what meets the screen edge, and padding inside a fixed
           height is what pushed the context line under the divider. */
        <div className="h-9 flex items-center px-3 sm:px-4 gap-2 shrink-0 border-b border-border bg-card/60">
          <p className="flex-1 min-w-0 text-xs text-muted-foreground leading-tight truncate">
            {contextLine}
          </p>
          {settingsButton}
        </div>
      ) : (
        /* Header follows the in-session top-bar recipe (h-12, standard
           padding): a custom py-3/padding-grown header stood taller than
           every other session bar and left a visible step at the panel top.
           No safe-pt inside the fixed height either: both overlay roots
           already own the top inset (the phone root pads by it, the docked
           root starts below the session bar that carries it), so folding
           it in here again shrank the content box and pushed the context
           line across the header's bottom border on notched devices. */
        <div className="h-12 flex items-center px-3 sm:px-4 gap-2 shrink-0 border-b border-border bg-card/60 backdrop-blur-md">
          <div className="size-8 rounded-full bg-primary/15 text-primary flex items-center justify-center shrink-0">
            <Bot className="size-4" />
          </div>
          <div className="flex-1 min-w-0">
            <h3 className="text-sm font-semibold leading-tight truncate">{t("ai.title")}</h3>
            <p className="text-2xs text-muted-foreground leading-tight truncate">
              {contextLine}
            </p>
          </div>
          <div className="flex items-center gap-1">
            {settingsButton}
            {onClose && (
              <button
                onClick={onClose}
                className="size-7 rounded-lg hover:bg-muted active:bg-muted/80 flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 active:scale-95"
                title={t("common.close")}
                aria-label={t("common.close")}
              >
                <X className="size-4" />
              </button>
            )}
          </div>
          {messages.length > 0 && !onClose && (
            <Button variant="ghost" size="sm" onClick={clear}>
              <Trash2 className="size-3.5" />
              <span className="hidden sm:inline">{t("ai.clear")}</span>
            </Button>
          )}
        </div>
      )}

      {/* Settings panel */}
      <AnimatePresence>
        {showSettings && (
          <Motion.div
            id="ai-assistant-settings"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            className="overflow-hidden border-b border-border"
          >
            <div className="p-4 space-y-3 bg-muted/30">
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-muted-foreground">{t("ai.apiKey")}</label>
                <div className="flex gap-2">
                  <input aria-label={t("ai.apiKeyPlaceholder")}
                    type="password"
                    value={apiKey}
                    onChange={(e) => saveApiKey(e.target.value)}
                    placeholder={t("ai.apiKeyPlaceholder")}
                    className="flex-1 h-8 rounded-lg border border-border bg-card px-3 text-xs outline-none focus:border-primary"
                  />
                </div>
                <p className="text-2xs text-muted-foreground">
                  {t("ai.apiKeyHint")}{" "}
                  <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener" className="text-primary underline">
                    AI Studio
                  </a>
                </p>
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-muted-foreground">{t("ai.model")}</label>
                <Combobox
                  aria-label={t("ai.model")}
                  value={model}
                  onChange={saveModel}
                  options={MODELS.map(([id, label]) => {
                    // Labels are authored as "Name (description)" — split
                    // once so the Combobox can show the description as a
                    // muted secondary line instead of one long string. The
                    // name stays Latin; the description is translated, or an
                    // Arabic picker shows English under every model.
                    const match = label.match(/^(.*?)\s*\((.*)\)$/);
                    const description = modelDescriptor(label, t);
                    return match
                      ? { value: id, label: match[1], description: description ?? match[2] }
                      : { value: id, label };
                  })}
                  placeholder={t("ai.model")}
                  searchPlaceholder={t("common.search")}
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-muted-foreground">{t("ai.maxWait")}</label>
                <select aria-label={t("ai.maxWait")}
                  value={maxWait}
                  onChange={(e) => saveMaxWait(e.target.value)}
                  className="w-full h-8 rounded-lg border border-border bg-card px-3 text-xs outline-none focus:border-primary"
                >
                  <option value="15">15 seconds</option>
                  <option value="30">30 seconds</option>
                  <option value="60">60 seconds</option>
                  <option value="120">2 minutes</option>
                </select>
              </div>
            </div>
          </Motion.div>
        )}
      </AnimatePresence>

      {/* Question context toggle */}
      {questionContext && (
        <div className="border-b border-border shrink-0">
          <button
            onClick={() => setShowContext(!showContext)}
            className="w-full flex items-center justify-between px-4 py-2 text-xs text-muted-foreground hover:bg-muted/40 transition-colors"
          >
            <span className="font-medium">{t("ai.questionContext")}</span>
            {showContext ? <ChevronUp className="size-3" /> : <ChevronDown className="size-3" />}
          </button>
          <AnimatePresence>
            {showContext && (
              <Motion.div
                initial={{ height: 0 }}
                animate={{ height: "auto" }}
                exit={{ height: 0 }}
                className="overflow-hidden"
              >
                <div className="px-4 py-2 bg-muted/20 text-xs space-y-1 max-h-28 overflow-y-auto">
                  <p className="font-medium text-foreground">{questionContext.stem?.slice(0, 200)}</p>
                  {questionContext.choices?.map((opt, i) => {
                    const letter = choiceLetter(i, questionContext.lang);
                    const isCorrect = questionContext.submitted && questionContext.correct != null && i === questionContext.correct;
                    return (
                      <p key={i} className={`ps-2 ${isCorrect ? "text-primary-bright font-medium" : "text-muted-foreground"}`}>
                        {letter}. {opt} {isCorrect ? "✓" : ""}
                      </p>
                    );
                  })}
                </div>
              </Motion.div>
            )}
          </AnimatePresence>
        </div>
      )}

      {/* Messages */}
      <div
        ref={scrollRef}
        className="flex-1 overflow-y-auto osler-scroll px-4 md:px-6 py-4 flex flex-col gap-3"
      >
        {messages.length === 0 ? (
          <EmptyState onSuggestion={(s) => send(s)} />
        ) : (
          messages.map((m, i) => (
            <ChatBubble
              key={m.id}
              msg={m}
              isStreaming={loading && m.role === "assistant" && i === messages.length - 1}
            />
          ))
        )}
        {/* The pending reply's orb renders inside its own bubble
            (see ChatBubble) — no separate status row here. */}
        {error && (
          <div className="flex items-start gap-2 px-3 py-2 rounded-lg bg-destructive/10 border border-destructive/20 text-destructive text-xs">
            <AlertCircle className="size-3.5 shrink-0 mt-0.5" />
            <p>{error}</p>
          </div>
        )}
      </div>

      {/* Input */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          send(input);
        }}
        className="border-t border-border bg-card p-3 md:p-4 shrink-0 pb-[min(max(var(--osler-keyboard-height,0px),env(safe-area-inset-bottom,0px),0.75rem),calc(var(--osler-keyboard-height,0px)+2.5rem))]"
      >
        <div className="flex items-end gap-2">
          <textarea
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                send(input);
              }
            }}
            aria-label={t("ai.inputLabel")}
            placeholder={t("ai.inputPlaceholder")}
            rows={1}
            enterKeyHint="send"
            className="flex-1 resize-none max-h-32 bg-card border border-border rounded-lg px-3 py-2 text-sm outline-none focus:border-primary transition-colors"
            style={{ minHeight: "40px" }}
          />
          <Button
            type="submit"
            disabled={!input.trim() || loading}
            size="icon"
            className="size-10 shrink-0"
            aria-label={t("ai.send")}
          >
            <Send className="size-4" />
          </Button>
        </div>
        <div className="flex items-center justify-between mt-1.5">
          <p className="text-2xs text-muted-foreground hidden sm:block">
            {t("ai.enterHint")}
          </p>
          <button
            type="button"
            onClick={clear}
            className="text-2xs text-muted-foreground hover:text-foreground transition-colors"
          >
            {t("ai.clearChat")}
          </button>
        </div>
      </form>
    </div>
  );

  if (isOverlay) {
    return (
      <AnimatePresence>
        {open && (
          <Motion.div
            ref={modalRef}
            role="dialog"
            aria-modal={isPhone ? true : false}
            aria-label={t("ai.title")}
            tabIndex={-1}
            initial={isPhone ? { y: "100%", opacity: 0 } : { x: rtl ? -360 : 360, opacity: 0 }}
            animate={isPhone ? { y: 0, opacity: 1 } : { x: 0, opacity: 1 }}
            exit={isPhone ? { y: "100%", opacity: 0 } : { x: rtl ? -360 : 360, opacity: 0 }}
            transition={isPhone ? MOTION_SPRING.snappy : MOTION_SPRING.soft}
            {...dismissProps}
            className={isPhone
              // Phone overlay owns side insets (header owns the top inset,
              // composer owns the bottom one).
              ? "fixed inset-0 z-50 bg-card flex flex-col safe-px safe-pt"
              // Docked root starts below the grown session header (3rem +
              // top inset); no bottom inset here, the composer owns it.
              : "fixed end-0 top-[calc(3rem+var(--osler-top-inset,0px))] bottom-0 z-50 border-s border-border bg-card shadow-e4 flex flex-col"
            }
            style={
              isPhone
                ? undefined
                : { width: resizable.width ? `${resizable.width}px` : "24rem" }
            }
          >
            {!isPhone && (
              <SidebarResizeHandle
                onPointerDown={resizable.onHandlePointerDown}
                active={resizable.isResizing}
                ariaLabel={t("sidebar.resize")}
              />
            )}
            {content}
          </Motion.div>
        )}
      </AnimatePresence>
    );
  }

  return content;
}

function EmptyState({ onSuggestion }: { onSuggestion: (s: string) => void }) {
  const { t } = useI18n();
  return (
    <Motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      // min-h-full, not h-full: when the suggestions wrap taller than the
      // message area (Arabic, short windows) the block grows and scrolls
      // instead of centring its overflow past the top edge, which clipped
      // the icon and title out of reach.
      className="flex flex-col items-center justify-center min-h-full shrink-0 text-center py-8"
    >
      <div className="w-14 h-14 rounded-full bg-primary/15 text-primary flex items-center justify-center mb-3">
        <Sparkles className="size-7" />
      </div>
      <h3 className="text-base font-semibold mb-1">{t("ai.emptyTitle")}</h3>
      <p className="text-xs text-muted-foreground max-w-xs mb-5">
        {t("ai.emptyDesc")}
      </p>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 w-full max-w-lg">
        {SUGGESTIONS.map((s) => (
          <button
            key={s}
            type="button"
            onClick={() => onSuggestion(s)}
            className="text-start text-xs px-3 py-2.5 rounded-md border border-border bg-card hover:border-primary/40 hover:bg-primary/5 transition-colors"
          >
            {s}
          </button>
        ))}
      </div>
    </Motion.div>
  );
}

/**
 * Memoized: every streamed token re-renders the message list, and settled
 * bubbles keep stable `msg` identity (the updater maps over the array and
 * replaces only the growing message) — so they bail out here instead of
 * re-running markdown + reveal on every token.
 */
const ChatBubble = React.memo(function ChatBubble({ msg, isStreaming }: { msg: Message; isStreaming?: boolean }) {
  const { t } = useI18n();
  const isUser = msg.role === "user";
  // Only messages that arrived live get the streaming-word reveal
  // (transitions.dev P30); history from storage renders static. The latch
  // keeps the animation running until it catches the final word even after
  // `loading` flips false — matching the previous typewriter behaviour.
  const everStreamedRef = React.useRef(isStreaming === true);
  if (isStreaming) everStreamedRef.current = true;
  const animate = !isUser && everStreamedRef.current;
  return (
    <Motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={MOTION_TRANSITION.quick}
      className={cn(
        "flex flex-col gap-1 max-w-[85%]",
        isUser ? "self-end items-end" : "self-start"
      )}
    >
      {/* Speaker label — mirrors the OSCE conversation bubbles */}
      <div
        className={cn(
          "text-2xs font-semibold uppercase tracking-wider flex items-center gap-1",
          isUser ? "text-muted-foreground" : "text-primary/70"
        )}
      >
        {isUser ? <UserIcon className="size-2.5" /> : <Bot className="size-2.5" />}
        {isUser ? t("ai.label.you") : t("ai.title")}
      </div>
      <div
        className={cn(
          "px-3.5 py-2.5 rounded-2xl text-sm leading-relaxed",
          isUser
            ? "bg-primary/10 border border-primary/20 text-foreground rounded-se-sm"
            : "bg-card border border-border text-foreground rounded-ss-sm shadow-e1"
        )}
      >
        {/* Pending reply: the orb + status live INSIDE this bubble — a
            second bubble below would duplicate the speaker label. */}
        {isUser ? (
          <p>{msg.content}</p>
        ) : !msg.content && isStreaming ? (
          <ThinkingStatus
            phases={[
              { label: t("ai.orb.thinking"), state: "working" },
              { label: t("ai.orb.searching"), state: "searching" },
              { label: t("ai.orb.composing"), state: "composing" },
              { label: t("ai.orb.reviewing"), state: "solving" },
            ]}
          />
        ) : (
          <StreamingMarkdown text={msg.content} animate={animate} />
        )}
      </div>
    </Motion.div>
  );
});

function loadChat(): Message[] {
  if (typeof window === "undefined") return [];
  const raw = readLocal(STORAGE_KEY);
  if (!raw) return [];
  try {
    return JSON.parse(raw) as Message[];
  } catch {
    return [];
  }
}
