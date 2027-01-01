export interface LocalizedText { en: string; ar: string }

export interface PluginAction {
  id: string;
  slot: string;
  label: LocalizedText;
  description?: LocalizedText;
  kind: "page" | "link" | "webhook" | "anki-export" | "widget" | "progress";
  target?: string;
  destructive?: boolean;
  pluginId?: string;
  /** Joined client-side from the install record in surfaces.ts (the
   *  server action list carries no attribution): who owns this action,
   *  what the student consented to, and which surfaces they left on —
   *  so host UI can attribute and re-check before offering it. */
  pluginName?: LocalizedText;
  pluginPermissions?: string[];
  pluginSurfaces?: PluginSurfaceToggles;
  networkDomains?: string[];
}

export interface PluginPageBlock {
  type: "text" | "link" | "list";
  title?: LocalizedText;
  body?: LocalizedText;
  href?: string;
  items?: LocalizedText[];
}

export interface PluginPage {
  id: string;
  path: string;
  label: LocalizedText;
  description?: LocalizedText;
  blocks: PluginPageBlock[];
  navigation?: boolean;
  pluginId?: string;
}

export interface PluginSearchItem {
  id: string;
  label: LocalizedText;
  description?: LocalizedText;
  keywords?: { en: string[]; ar: string[] };
  actionId: string;
  pluginId?: string;
  pluginName?: LocalizedText;
}

export interface PluginDashboardCard {
  id: string;
  title: LocalizedText;
  body?: LocalizedText;
  items?: LocalizedText[];
  actionId?: string;
  source?: "progress-summary";
  pluginId?: string;
  pluginName?: LocalizedText;
}

export interface OklchToken { l: number; c: number; h: number }

export interface PluginQuizTheme {
  id: string;
  label: LocalizedText;
  description?: LocalizedText;
  base: "osler" | "urworld";
  tokens: {
    background?: OklchToken; surface?: OklchToken; text?: OklchToken; mutedText?: OklchToken;
    accent?: OklchToken; border?: OklchToken; correct?: OklchToken; incorrect?: OklchToken;
  };
  layout: {
    density: "compact" | "comfortable" | "spacious";
    choices: "stacked" | "grid";
    width: "narrow" | "standard" | "wide";
    header: "standard" | "minimal" | "prominent";
    font: "system" | "serif" | "sans" | "mono";
    radius: "none" | "small" | "medium" | "large";
  };
  pluginId?: string;
  pluginName?: LocalizedText;
}

export interface PluginSurfaceToggles {
  search: boolean; contextMenu: boolean; dashboard: boolean;
  navigation: boolean; quizTheme: boolean;
}

export interface PluginNavigationPage {
  pluginId: string;
  pluginName: LocalizedText;
  pageId: string;
  label: LocalizedText;
  description?: LocalizedText;
}

export interface PluginSettingField {
  key: string;
  type: "text" | "number" | "boolean" | "select" | "secret";
  label: LocalizedText;
  description?: LocalizedText;
  default?: string | number | boolean;
  options?: Array<{ value: string; label: LocalizedText }>;
  min?: number;
  max?: number;
  step?: number;
}

export interface PluginManifest {
  id: string;
  version: string;
  apiVersion: number;
  name: LocalizedText;
  description: LocalizedText;
  author: string;
  license: string;
  homepage?: string;
  repository?: string;
  trust: "first-party" | "reviewed" | "community";
  defaultInstalled?: boolean;
  permissions: string[];
  networkDomains: string[];
  offline: { mode: string };
  storageQuotaBytes: number;
  contributes: {
    actions: PluginAction[];
    pages: PluginPage[];
    exporters: string[];
    settings: PluginSettingField[];
    webhookEvents: string[];
    searchItems: PluginSearchItem[];
    dashboardCards: PluginDashboardCard[];
    quizThemes: PluginQuizTheme[];
  };
}

export interface PluginInstall {
  id: string;
  pluginId: string;
  sourceId: string;
  sourceUrl: string | null;
  version: string;
  manifest: PluginManifest | null;
  manifestHash: string;
  permissions: string[];
  settings: Record<string, unknown>;
  secretSet: string[];
  enabled: boolean;
  effectiveEnabled: boolean;
  revoked: boolean;
  trustAllowed: boolean;
  /** Stored manifest failed validation: quarantined, fail-closed. */
  manifestError?: string | null;
  sourceMissing?: boolean;
  pendingUpdate: {
    version: string;
    hash: string;
    addedPermissions: string[];
    reasons: string[];
    manifest: PluginManifest;
  } | null;
  surfaces: PluginSurfaceToggles;
  localFileName: string | null;
  installedAt: number;
  updatedAt: number;
}

export interface PluginSource { id: string; url: string; name: string; official: boolean }

export interface AnkiLimits {
  enabled: boolean;
  timezone: string;
  freeDaily: number;
  freeBatch: number;
  paidDaily: number;
  paidBatch: number;
  batchBytes: number;
  imageBytes: number;
  imagesPerCard: number;
  cardTextBytes: number;
}

export interface PluginsState {
  ok: boolean;
  enabled: boolean;
  allowedTrust: string[];
  anki: AnkiLimits;
  sources: PluginSource[];
  installs: PluginInstall[];
  actions: PluginAction[];
  pages: PluginPage[];
  searchItems: PluginSearchItem[];
  dashboardCards: PluginDashboardCard[];
  navigationPages: PluginNavigationPage[];
  quizThemes: PluginQuizTheme[];
  extensionPoints: string[];
  permissions: string[];
  events: string[];
}

export interface CatalogEntry {
  sourceKind?: "local";
  fileName?: string;
  packageFiles?: Array<{ path: string; bytes: number }>;
  updateReasons?: string[];
  addedPermissions?: string[];
  trustAllowed?: boolean;
  revoked?: boolean;
  existingInstall?: {
    sourceId: string; sourceUrl: string | null; version: string;
    enabled: boolean; sameSource: boolean;
  } | null;
  pluginId: string;
  version: string;
  sourceId: string;
  trust: string;
  manifest: PluginManifest;
  manifestHash: string;
}

export type AnkiRef =
  | { kind: "question"; uid: string; path?: string; id: string }
  | { kind: "flashcard"; uid: string; path?: string; id: string }
  | { kind: "bank-question"; bankId: string; id: string };

export interface AnkiMediaDescriptor {
  filename: string;
  key: string;
  bytes: number;
  hash: string;
  contentType: string;
  alt?: string;
}

export interface AnkiNote {
  identity: string;
  guidSeed: string;
  model: "mcq" | "written" | "basic" | "cloze";
  fields: string[];
  tags: string[];
  defaultDeck: string;
  category: "free" | "paid";
  title: string;
  sourceUrl: string;
  contentHash: string;
  media: AnkiMediaDescriptor[];
  bytes: number;
  clozeOrds?: number[];
}

export interface AnkiModelDef {
  id: number;
  name: string;
  fields: string[];
  css: string;
  templates: Array<{ name: string; qfmt: string; afmt: string }>;
}

export interface AnkiUsage {
  day: string;
  resetAt: number;
  freeUsed: number;
  paidUsed: number;
  freeHeld: number;
  paidHeld: number;
  freeRemaining: number;
  paidRemaining: number;
}

export interface AnkiPreview {
  ok: boolean;
  count: number;
  freeCount: number;
  paidCount: number;
  bytes: number;
  excluded: Array<{ ref: unknown; reason: string }>;
  batches: Array<{ refs: AnkiRef[]; freeCount: number; paidCount: number; bytes: number }>;
  limits: AnkiLimits;
  usage: AnkiUsage;
  decks: string[];
  notesMeta: Array<{
    identity: string; title: string; model: string; category: string;
    defaultDeck: string; contentHash: string;
  }>;
  refusal?: string | null;
}

export interface AnkiReservation extends AnkiPreview {
  reservationId: string;
  expiresAt: number;
  notes: AnkiNote[];
  models: { mcq: AnkiModelDef; written: AnkiModelDef };
}

export interface AnkiStatus {
  ok: boolean;
  pluginsEnabled: boolean;
  enabled: boolean;
  installed: boolean;
  limits: AnkiLimits;
  usage: AnkiUsage | null;
  models: { mcq: AnkiModelDef; written: AnkiModelDef };
}
