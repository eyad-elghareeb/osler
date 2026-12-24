"use client";

import { createContext, useContext } from "react";
import type { AdminIdentity } from "@/components/osler/admin/admin-api";

const AdminContext = createContext<AdminIdentity | null>(null);

export function AdminProvider({
  identity,
  children,
}: {
  identity: AdminIdentity;
  children: React.ReactNode;
}) {
  return (
    <AdminContext.Provider value={identity}>{children}</AdminContext.Provider>
  );
}

/** The identity when inside AdminShell, null outside it — for surfaces
 *  (the deferred-section gate) that must degrade to their default behaviour
 *  rather than throw when mounted without the shell. */
export function useAdminIdentityOptional(): AdminIdentity | null {
  return useContext(AdminContext);
}

export function useAdminIdentity(): AdminIdentity {
  const ctx = useContext(AdminContext);
  if (!ctx) {
    throw new Error("useAdminIdentity must be used within AdminShell");
  }
  return ctx;
}
