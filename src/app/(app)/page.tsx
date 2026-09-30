"use client";

import * as React from "react";
import { Dashboard } from "@/components/osler/dashboard";
import { RouteReady } from "@/components/osler/route-ready";
import { useOslerSession } from "@/lib/osler/session-context";

export default function DashboardPage() {
  const { username } = useOslerSession();

  return (
    <>
      <RouteReady />
      <Dashboard username={username || "User"} />
    </>
  );
}
