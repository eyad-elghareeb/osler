"use client";

/**
 * مساحة الدفعة — the batch workspace state for the admin shell.
 *
 * One workspace is active at a time and it is explicit everywhere: the URL
 * (`?cohort=`), the top bar, the breadcrumb root, the page eyebrow and the
 * document title all name the same batch. There is no "all batches"
 * workspace: a page inside a workspace never silently aggregates.
 *
 * Switching is validate-then-label. The target is probed through the
 * `/c/<batch>/` seam (the Worker refuses a batch the caller's grants do
 * not cover) and only then do the URL, the label and the remounted page
 * move — a failed switch stays put with an error, and a slow probe for a
 * batch the admin has already switched away from is discarded by token.
 * On a successful switch every other search parameter is dropped and the
 * shell remounts the page subtree under the new batch key, so selection,
 * drawers, filters and badges from the old batch cannot survive into it.
 *
 * A cohort-bound admin is locked: they land in a grant batch (never the
 * membership/home/shared fallback), see a static identity chip instead of
 * a switcher, and a tampered `?cohort=` is replaced with their batch.
 */
import * as React from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { adminApi, invalidateAdminBadges, type AdminCohortsAnswer, type AdminIdentity } from "@/components/osler/admin/admin-api";
import {
  resolveWorkspaceCohort,
  setActiveWorkspaceCohort,
  workspaceCohortId,
} from "@/components/osler/admin/admin-api/cohort";
import { ADMIN_SCOPE_MISMATCH_EVENT, probeWorkspaceCohort } from "@/components/osler/admin/admin-api/transport";
import { haptic, withViewTransition } from "@/lib/osler/native";

export interface WorkspaceCohort {
  id: string;
  label: string;
  memberCount: number | null;
  semesters: Array<{ id: string; label: string }>;
}

export type WorkspaceStatus = "idle" | "loading" | "ready" | "empty" | "error";

export interface CohortWorkspace {
  status: WorkspaceStatus;
  /** Batches this admin may switch between. For a locked admin this is
   *  exactly their one batch — other batches are never listed. */
  cohorts: WorkspaceCohort[];
  selected: string | null;
  selectedEntry: WorkspaceCohort | null;
  /** Display label of the active batch (registry label, else the id). */
  label: string | null;
  isSuper: boolean;
  locked: boolean;
  switchingTo: string | null;
  /** `retryable` is false for a tampered/invalid target: retrying a
   *  batch that does not exist (or is outside the grant) can never
   *  succeed, so no dead Retry button is offered for it. */
  switchError: { target: string; retryable: boolean } | null;
  /** i18n key + params for the shell's aria-live region. */
  announcement: { key: string; cohort: string; target?: string } | null;
  scopeMismatch: boolean;
  switchTo: (target: string) => void;
  retrySwitch: () => void;
  dismissSwitchError: () => void;
  reload: () => void;
}

const CohortWorkspaceContext = React.createContext<CohortWorkspace | null>(null);

export function CohortWorkspaceProvider({
  value,
  children,
}: {
  value: CohortWorkspace;
  children: React.ReactNode;
}) {
  return <CohortWorkspaceContext.Provider value={value}>{children}</CohortWorkspaceContext.Provider>;
}

/** The workspace, or null outside the shell (surfaces that degrade). */
export function useCohortWorkspaceOptional(): CohortWorkspace | null {
  return React.useContext(CohortWorkspaceContext);
}

export function useCohortWorkspace(): CohortWorkspace {
  const ctx = React.useContext(CohortWorkspaceContext);
  if (!ctx) throw new Error("useCohortWorkspace must be used within AdminShell");
  return ctx;
}

function entriesFrom(answer: AdminCohortsAnswer): WorkspaceCohort[] {
  const registry = new Map((answer.registry ?? []).map((c) => [c.id, c]));
  const ids = answer.cohorts.filter((id) => workspaceCohortId(id));
  return ids
    .filter((id) => {
      const row = registry.get(id);
      return !row || (row.kind !== "instance" && row.status === "active");
    })
    .map((id) => {
      const row = registry.get(id);
      return {
        id,
        label: row?.label?.trim() || id,
        memberCount: row ? row.memberCount : null,
        semesters: (row?.semesters ?? [])
          .filter((s) => s.status === "active")
          .map((s) => ({ id: s.id, label: s.label?.trim() || s.slug })),
      };
    });
}

export function useCohortWorkspaceState(
  identity: AdminIdentity | null,
  enabled: boolean,
): CohortWorkspace {
  const router = useRouter();
  const pathname = usePathname() ?? "/admin";
  const searchParams = useSearchParams();
  const urlCohort = searchParams.get("cohort");

  const [status, setStatus] = React.useState<WorkspaceStatus>("idle");
  const [allCohorts, setAllCohorts] = React.useState<WorkspaceCohort[]>([]);
  const [selected, setSelected] = React.useState<string | null>(null);
  const [switchingTo, setSwitchingTo] = React.useState<string | null>(null);
  const [switchError, setSwitchError] = React.useState<{ target: string; retryable: boolean } | null>(null);
  const [announcement, setAnnouncement] = React.useState<CohortWorkspace["announcement"]>(null);
  const [scopeMismatch, setScopeMismatch] = React.useState(false);
  const [loadNonce, setLoadNonce] = React.useState(0);

  const switchToken = React.useRef(0);
  const selectedRef = React.useRef<string | null>(null);
  selectedRef.current = selected;
  const cohortsRef = React.useRef<WorkspaceCohort[]>([]);
  cohortsRef.current = allCohorts;
  /** The URL value we last wrote or adopted, so the sync effect can tell
   *  our own replace from a back/forward or a tampered link. */
  const handledUrlCohort = React.useRef<string | null>(null);

  const isSuper = identity
    ? identity.scope?.global ?? identity.capabilities.manageInstance ?? identity.capabilities.manageUsers ?? false
    : false;
  const grantBatches = React.useMemo(
    () => identity?.scope?.batches ?? [],
    [identity],
  );
  const locked = !!identity && !isSuper;
  const identityId = identity?.user.id ?? null;

  const labelOf = React.useCallback((id: string | null) => {
    if (!id) return null;
    return cohortsRef.current.find((c) => c.id === id)?.label ?? id;
  }, []);

  const replaceUrl = React.useCallback(
    (cohort: string, keepParams: boolean) => {
      // Normalise the URL the admin is actually on, read at call time -
      // never the pathname captured when this callback was created. The
      // load effect closes over the first render's callback, so a redirect
      // door (/admin/health -> analytics#health) that navigates while the
      // workspace is still loading was replaced straight back to
      // /admin/health?cohort=... and stranded on its spinner: the door's
      // effect had already fired and never fired again.
      const current = typeof window === "undefined" ? null : window.location;
      // Redirect doors (/admin/health -> analytics#health, /admin/billing
      // -> Content) leave on mount; normalising their URL races the door's
      // own replace and, winning, strands the admin on the door's spinner
      // (its effect already fired). Skip the door: the sync effect
      // normalises the landed route instead, where the param belongs.
      const here = (current ? current.pathname : pathname).replace(/\/$/, "");
      if (here === "/admin/health" || here === "/admin/billing") return;
      const params = keepParams
        ? new URLSearchParams(current ? current.search : searchParams.toString())
        : new URLSearchParams();
      params.set("cohort", cohort);
      handledUrlCohort.current = cohort;
      // Preserve the hash: /admin/health lands on analytics#health and
      // the workspace normalisation must not strip the section anchor
      // (it also churned the paint settle with a second navigation).
      const hash = current ? current.hash : "";
      const path = current ? current.pathname.replace(/\/$/, "") || "/" : pathname;
      router.replace(`${path}?${params.toString()}${hash}`, { scroll: false });
    },
    [pathname, router, searchParams],
  );

  // ── Load: resolve the landing workspace ────────────────────────────────
  React.useEffect(() => {
    if (!enabled || !identityId) {
      setStatus("idle");
      setSelected(null);
      setActiveWorkspaceCohort(null);
      return;
    }
    let cancelled = false;
    setStatus("loading");
    const requested = workspaceCohortId(urlCohort);
    // A deep link naming a batch bootstraps bound to that batch (the seam
    // validates it); a pathless load reads the registry + scope and then
    // normalises the URL. If the bound read is refused (tampered cohort
    // for a locked admin), retry pathless so the grant batch can land.
    const load = async (): Promise<AdminCohortsAnswer> => {
      if (requested) {
        try {
          return await probeWorkspaceCohort<AdminCohortsAnswer>(requested);
        } catch {
          setActiveWorkspaceCohort(null);
        }
      }
      return adminApi.cohorts();
    };
    load()
      .then((answer) => {
        if (cancelled) return;
        const entries = entriesFrom(answer);
        const scope = answer.scope;
        const global = scope?.global ?? isSuper;
        const resolved = resolveWorkspaceCohort({
          requested: urlCohort,
          cohorts: entries.map((c) => c.id),
          current: answer.current,
          global,
          grantBatches: scope?.batches?.length ? scope.batches : grantBatches,
        });
        setAllCohorts(entries);
        if (!resolved) {
          setSelected(null);
          setActiveWorkspaceCohort(null);
          setStatus("empty");
          return;
        }
        setSelected(resolved);
        setActiveWorkspaceCohort(resolved);
        setStatus("ready");
        setAnnouncement({ key: "admin.workspace.nowIn", cohort: entries.find((c) => c.id === resolved)?.label ?? resolved });
        if (urlCohort !== resolved) {
          // Absent param on a deep link: keep its other params. A param
          // naming another batch (tampered/invalid): drop everything that
          // could reference that batch's rows.
          replaceUrl(resolved, !urlCohort);
        } else {
          handledUrlCohort.current = resolved;
        }
      })
      .catch(() => {
        if (cancelled) return;
        setStatus("error");
      });
    return () => {
      cancelled = true;
    };
    // urlCohort is read once per identity/load; later URL changes are the
    // sync effect's job, not a reload.
  }, [enabled, identityId, loadNonce]);

  // ── Switch: probe first, label second ──────────────────────────────────
  const switchTo = React.useCallback(
    (targetRaw: string) => {
      const target = workspaceCohortId(targetRaw);
      const from = selectedRef.current;
      if (!target || !from || target === from) return;
      if (locked) return;
      const token = ++switchToken.current;
      setSwitchingTo(target);
      setSwitchError(null);
      setAnnouncement({ key: "admin.workspace.switching", cohort: labelOf(target) ?? target });
      probeWorkspaceCohort<AdminCohortsAnswer>(target)
        .then((answer) => {
          if (switchToken.current !== token) return; // a newer switch won
          const known = entriesFrom(answer).some((c) => c.id === target);
          if (!known) throw new Error("unknown batch");
          setSwitchingTo(null);
          haptic("success");
          setAnnouncement({ key: "admin.workspace.nowIn", cohort: labelOf(target) ?? target });
          invalidateAdminBadges();
          withViewTransition(() => {
            setSelected(target);
            setActiveWorkspaceCohort(target);
            replaceUrl(target, false);
          });
        })
        .catch(() => {
          if (switchToken.current !== token) return;
          setSwitchingTo(null);
          haptic("error");
          setSwitchError({ target, retryable: true });
          setAnnouncement({
            key: "admin.workspace.switchFailed",
            cohort: labelOf(selectedRef.current) ?? selectedRef.current ?? "",
            target: labelOf(target) ?? target,
          });
          // Stay put: if the URL already moved (back/forward adoption),
          // put it back on the batch whose data is on screen.
          if (selectedRef.current && urlCohort !== selectedRef.current) {
            replaceUrl(selectedRef.current, false);
          }
        });
    },
    [labelOf, locked, replaceUrl, urlCohort],
  );

  // ── URL sync: back/forward, bare in-app links, tampering ───────────────
  React.useEffect(() => {
    if (status !== "ready" || !selected) return;
    if (urlCohort === selected) {
      handledUrlCohort.current = selected;
      return;
    }
    if (switchingTo) return;
    if (!urlCohort) {
      // An in-app link dropped the param; the workspace did not change.
      replaceUrl(selected, true);
      return;
    }
    if (handledUrlCohort.current === urlCohort) return;
    const target = workspaceCohortId(urlCohort);
    const allowed = !!target && !locked && allCohorts.some((c) => c.id === target);
    if (allowed && target) {
      handledUrlCohort.current = urlCohort;
      switchTo(target);
    } else {
      // Tampered or invalid: never honour it, never list other batches.
      handledUrlCohort.current = urlCohort;
      haptic("error");
      setSwitchError({ target: urlCohort, retryable: false });
      setAnnouncement({
        key: "admin.workspace.switchFailed",
        cohort: labelOf(selected) ?? selected,
        target: urlCohort,
      });
      replaceUrl(selected, false);
    }
  }, [allCohorts, labelOf, locked, replaceUrl, selected, status, switchTo, switchingTo, urlCohort]);

  // ── Echo mismatch: hard-fail ────────────────────────────────────────────
  React.useEffect(() => {
    const onMismatch = () => setScopeMismatch(true);
    window.addEventListener(ADMIN_SCOPE_MISMATCH_EVENT, onMismatch);
    return () => window.removeEventListener(ADMIN_SCOPE_MISMATCH_EVENT, onMismatch);
  }, []);

  const cohorts = React.useMemo(() => {
    if (!locked) return allCohorts;
    const own = allCohorts.find((c) => c.id === selected);
    return own ? [own] : [];
  }, [allCohorts, locked, selected]);

  return {
    status,
    cohorts,
    selected,
    selectedEntry: allCohorts.find((c) => c.id === selected) ?? null,
    label: labelOf(selected),
    isSuper,
    locked,
    switchingTo,
    switchError,
    announcement,
    scopeMismatch,
    switchTo,
    retrySwitch: () => {
      if (switchError?.retryable) switchTo(switchError.target);
    },
    dismissSwitchError: () => setSwitchError(null),
    reload: () => setLoadNonce((n) => n + 1),
  };
}
