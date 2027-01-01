"use client";

/**
 * First-party plugin pages that are real host-rendered surfaces
 * instead of declarative manifest blocks. This registry is the one
 * universal connection point: each entry is a gate component owned by
 * the plugin's own folder (page shape, install check and settings all
 * live there); the host route (plugin-page.tsx) only looks the
 * declared plugin/page id up here and hands over its generic page as
 * the fallback for a not-installed or disabled plugin. Community
 * plugins never appear here — no third-party code runs in the page.
 */

import type * as React from "react";
import {
  CALCULATOR_PAGE_ID, CALCULATOR_PLUGIN_ID,
} from "@plugins/calculator/src/calculator";
import { CalculatorPageGate } from "@plugins/calculator/src/page";

export type FirstPartyPluginPage = React.ComponentType<{
  fallback: React.ReactNode;
}>;

export const FIRST_PARTY_PLUGIN_PAGES: Readonly<Record<string, FirstPartyPluginPage>> = {
  [`${CALCULATOR_PLUGIN_ID}:${CALCULATOR_PAGE_ID}`]: CalculatorPageGate,
};
