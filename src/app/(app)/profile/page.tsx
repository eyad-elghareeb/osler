"use client";

import * as React from "react";
import { Profile } from "@/components/osler/profile";
import { RouteReady } from "@/components/osler/route-ready";
import { useOslerSession } from "@/lib/osler/session-context";

export default function ProfilePage() {
  const { username } = useOslerSession();

  return (
    <>
      <RouteReady />
      <Profile username={username || "User"} />
    </>
  );
}
