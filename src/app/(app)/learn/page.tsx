"use client";

import * as React from "react";
import { Learn } from "@/components/osler/learn";
import { RouteReady } from "@/components/osler/route-ready";

export default function LearnPage() {
  return (
    <>
      <RouteReady />
      <Learn />
    </>
  );
}
