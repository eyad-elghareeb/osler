"use client";

/**
 * ExamsAdmin — the /admin/exams panel.
 *
 * Surfaces in one route:
 *  1. the exam list (schedule state, attempts, avg score, release state,
 *     pending-grading badge, gradebook CSV export)
 *  2. the create/edit dialogs (attempts policy, window, release policy,
 *     scheduled release, release emails)
 *  3. the manual GRADING QUEUE — every submitted attempt with written
 *     answers awaiting a teacher's score (+ feedback), gradable inline
 *  4. the per-exam scores drill-in: who tried, per-question analytics (from
 *     the precomputed stats table), one-attempt detail with the answer key,
 *     per-exam CSV export
 *
 * Conversion ("make this a normal quiz/bank pack") is a two-call chain:
 * convertExam() rewrites the pack + flips its content type, then the standard
 * publishDirect() flow lands it in the student QBank — the same publish the
 * Content Studio uses.
 */

import {
  ArrowLeft,
  ArrowRight,
  BarChart3,
  CalendarClock,
  CheckCircle2,
  ChevronRight,
  ClipboardCheck,
  Clock,
  Download,
  FileSpreadsheet,
  FileJson,
  Eye,
  FileBadge,
  Folder,
  FolderPlus,
  Hourglass,
  Lock,
  LockOpen,
  Mail,
  Megaphone,
  MoreVertical,
  Pencil,
  PlayCircle,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings2,
  Sparkles,
  Trash2,
  Trophy,
  Medal,
  Share2,
  Upload,
  Users,
  X,
} from "lucide-react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";





import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";




import type { StringKey } from "@/lib/osler/i18n";
import {
  EmptyState,
  LoadingState,
  MetricBar,
  SectionHeading,
  StatTile,
} from "@/components/osler/ui-primitives";
import { Stagger, StaggerItem } from "@/components/osler/motion-primitives";



import { specFromExamTop3, type CardSpec } from "@/lib/osler/cards";

import {
  errText,
  type AdminExam,
  type AdminExamConfig,
  type AdminExamScores,
  type AdminExamAttemptRow,
  type AdminExamGradingEntry,
  type AdminGradingWrittenItem,
  type AdminExamFolder,
  type ContentObject,
} from "@/components/osler/admin/admin-api";
import { folderChildren, folderSubtreeIds } from "@/lib/osler/exam-folders";


export const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

export function fmtDate(ts: number | null, locale: string): string {
  if (ts == null) return "—";
  return new Date(ts).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
}

export function fmtMinutes(ms: number | null): string {
  if (ms == null) return "—";
  const m = Math.round(ms / 60000);
  return `${m}m`;
}

/** datetime-local input value ⇄ epoch ms. */
export function toLocalInput(ts: number | null): string {
  if (ts == null) return "";
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
export function fromLocalInput(value: string): number | null {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/** Trigger a browser download for a bearer-authed CSV fetched as a Blob. */
export async function downloadCsv(fetchBlob: () => Promise<Blob>, filename: string, onError: (message: string) => void): Promise<void> {
  try {
    const blob = await fetchBlob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (err) {
    onError(errText(err));
  }
}

/** Folder tree → flat options ordered parent-first with breadcrumb-style
 *  paths ("Neuro / Block 1") and a nesting depth for indentation. When an
 *  exclusion root is given, its whole subtree is dropped (prevents moving a
 *  folder into itself and the edit dialogs offering it as its own parent). */
export function flattenFolderOptions(
  folders: AdminExamFolder[],
  excludeSubtreeOf?: string | null,
): { id: string; path: string; depth: number }[] {
  const excluded = excludeSubtreeOf ? new Set(folderSubtreeIds(folders, excludeSubtreeOf)) : null;
  const out: { id: string; path: string; depth: number }[] = [];
  const walk = (parentId: string | null, prefix: string, depth: number) => {
    for (const f of folderChildren(folders, parentId)) {
      if (excluded?.has(f.id)) continue;
      const path = prefix ? `${prefix} / ${f.name}` : f.name;
      out.push({ id: f.id, path, depth });
      walk(f.id, path, depth + 1);
    }
  };
  walk(null, "", 0);
  return out;
}

/* ═════════════════════════════ Root ═════════════════════════════════════ */


