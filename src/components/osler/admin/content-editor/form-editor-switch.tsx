/**
 * Which structured editor a content body gets.
 *
 * The type switch, lifted out of content-editor.tsx unchanged: same props, same
 * branch order, same fallbacks. Order is behaviour here - a pack with both
 * questions and prompts must reach MixedEditor before the questions branch, and
 * a legacy body with no collection still falls forward by contentType - so the
 * branches stay in the sequence they were written in, not in a lookup table.
 */
"use client";

import { FormInput } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import type { ContentType } from "@/components/osler/admin/admin-api";
import {
  QuizEditor,
  FlashcardEditor,
  OsceEditor,
  VideoEditor,
  WrittenEditor,
  BankEditor,
  MixedEditor,
} from "@/components/osler/admin/editors/structured-editors";

export function FormEditorSwitch({
  contentType,
  parsed,
  onChange,
  readOnly,
  r2KeyBase,
  rawR2Key,
  focusId,
  twoColumn = true,
}: {
  contentType: ContentType;
  parsed: any;
  onChange: (next: any) => void;
  readOnly?: boolean;
  r2KeyBase?: string;
  rawR2Key?: string;
  focusId?: string | null;
  twoColumn?: boolean;
}) {
  const { t } = useI18n();
  // Mixed packs (MCQ questions/passages + written prompts) get the dedicated
  // MixedEditor — checked before the prompts/questions branches below, which
  // would otherwise show only half the pack.
  const hasMcq =
    (Array.isArray(parsed?.questions) && parsed.questions.length > 0) ||
    (Array.isArray(parsed?.passages) && parsed.passages.length > 0) ||
    (Array.isArray(parsed?.emqs) && parsed.emqs.length > 0);
  const hasWritten = Array.isArray(parsed?.prompts) && parsed.prompts.length > 0;
  if (hasMcq && hasWritten) {
    return <MixedEditor value={parsed} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} twoColumn={twoColumn} />;
  }
  if (Array.isArray(parsed?.stations)) {
    return <OsceEditor value={parsed} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} />;
  }
  if (Array.isArray(parsed?.videos)) {
    return <VideoEditor value={parsed} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} />;
  }
  if (Array.isArray(parsed?.cards) || Array.isArray(parsed?.decks) || Array.isArray(parsed?.subdecks) || parsed?.front != null) {
    return <FlashcardEditor value={parsed} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} />;
  }
  if (Array.isArray(parsed?.passages)) {
    // Distinguish bank vs quiz-by-passages: bank passages have `content`,
    // quiz passages have `stem`. We pass to BankEditor which handles both.
    return <BankEditor value={parsed} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} twoColumn={twoColumn} />;
  }
  if (Array.isArray(parsed?.prompts)) {
    return <WrittenEditor value={parsed} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} twoColumn={twoColumn} />;
  }
  if (Array.isArray(parsed?.questions)) {
    // Bank files may have a flat questions[] array without passages.
    // If the content type is explicitly "bank", use BankEditor;
    // otherwise use QuizEditor for regular quiz packs.
    if (contentType === "bank") {
      return <BankEditor value={parsed} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} twoColumn={twoColumn} />;
    }
    return <QuizEditor value={parsed} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} twoColumn={twoColumn} />;
  }
  if (Array.isArray(parsed?.emqs)) {
    // EMQ-only pack (no flat questions): same bank/quiz split as above.
    if (contentType === "bank") {
      return <BankEditor value={parsed} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} twoColumn={twoColumn} />;
    }
    return <QuizEditor value={parsed} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} twoColumn={twoColumn} />;
  }
  // A pack whose body predates its engine's shape (legacy `{"title"}` seeds,
  // or a freshly created pack before its first save) still gets its own
  // structured editor instead of the raw-JSON dead end: fall forward by
  // contentType, normalizing the empty collection the editor expects.
  if (contentType === "exam" || contentType === "quiz") {
    return <QuizEditor value={{ ...parsed, questions: parsed?.questions ?? [] }} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} twoColumn={twoColumn} />;
  }
  if (contentType === "bank") {
    return <BankEditor value={{ ...parsed, passages: parsed?.passages ?? [] }} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} twoColumn={twoColumn} />;
  }
  if (contentType === "written") {
    return <WrittenEditor value={{ ...parsed, prompts: parsed?.prompts ?? [] }} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} twoColumn={twoColumn} />;
  }
  if (contentType === "mixed") {
    return <MixedEditor value={{ ...parsed, questions: parsed?.questions ?? [], prompts: parsed?.prompts ?? [] }} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} twoColumn={twoColumn} />;
  }
  if (contentType === "flashcard") {
    return <FlashcardEditor value={{ ...parsed, cards: parsed?.cards ?? [] }} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} />;
  }
  if (contentType === "osce") {
    return <OsceEditor value={{ ...parsed, stations: parsed?.stations ?? [] }} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} />;
  }
  if (contentType === "video") {
    return <VideoEditor value={{ ...parsed, videos: parsed?.videos ?? [] }} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} />;
  }
  return (
    <div className="flex flex-col items-center justify-center h-full text-center p-6">
      <FormInput className="size-8 text-muted-foreground mb-2" />
      <p className="text-sm font-medium">{t("admin.content.noStructuredForm")}</p>
      <p className="text-xs text-muted-foreground mt-1 max-w-sm">
        {t("admin.content.switchToCode")}
      </p>
    </div>
  );
}
