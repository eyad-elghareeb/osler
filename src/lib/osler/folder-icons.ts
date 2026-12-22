"use client";

/**
 * Folder icons — the curated set an admin (or an agent over MCP) assigns to a
 * content folder so it stops looking like the packs inside it.
 *
 * Why a curated set and not uploads: a folder icon is a navigation landmark,
 * not decoration. Forty hand-made SVG uploads would give every instance a
 * different visual language, break the theme's contrast rules, and leave the
 * student app rendering whatever happened to be uploaded. The set below is the
 * whole vocabulary — a folder that needs a picture the set lacks means the set
 * grows in one commit, not that an instance grows a sticker.
 *
 * Why the names are words: an MCP client (an AI agent) picks an icon by
 * reading `list_folder_icons` and choosing. `icon-17` gives it nothing to
 * reason with; `heart-pulse` says what it means. The name is the API — it is
 * stored in the config, carried on the manifest node, and matched here, so
 * renaming one is a migration, not a rename.
 *
 * The shapes deliberately avoid the engine icons a pack already uses
 * (ClipboardCheck, BookOpen, Layers, PenTool, Activity, Video, FileBadge):
 * a folder must never read as a pack.
 */

import {
  Archive,
  Baby,
  Bandage,
  Book,
  Bookmark,
  Bone,
  Brain,
  Briefcase,
  Calendar,
  ChartColumn,
  Clock,
  Compass,
  Dna,
  Droplet,
  Ear,
  Eye,
  Flag,
  Flame,
  FlaskConical,
  Gift,
  Globe,
  GraduationCap,
  Heart,
  HeartPulse,
  Highlighter,
  Hospital,
  Key,
  Leaf,
  Lightbulb,
  Map,
  MessageSquare,
  Microscope,
  NotebookPen,
  Pencil,
  Pill,
  Shield,
  Star,
  Stethoscope,
  Syringe,
  Target,
  TestTube,
  Thermometer,
  Trophy,
  Users,
  Biohazard,
  type LucideIcon,
} from "lucide-react";

export {
  FOLDER_ICONS,
  FOLDER_ICON_GROUPS,
  FOLDER_ICON_NAMES,
  isFolderIconName,
  type FolderIconDef,
  type FolderIconGroup,
} from "./folder-icon-names";


/** The component behind each name. Kept separate from the data so the MCP
 *  allowlist and the picker cannot drift into different vocabularies. */
export const FOLDER_ICON_COMPONENTS: Record<string, LucideIcon> = {
  heart: Heart,
  "heart-pulse": HeartPulse,
  brain: Brain,
  bone: Bone,
  eye: Eye,
  ear: Ear,
  baby: Baby,
  dna: Dna,
  stethoscope: Stethoscope,
  microscope: Microscope,
  flask: FlaskConical,
  "test-tube": TestTube,
  pill: Pill,
  syringe: Syringe,
  thermometer: Thermometer,
  bandage: Bandage,
  hospital: Hospital,
  droplet: Droplet,
  // Named for the subject, not the glyph: lucide has no "virus" shape, and
  // Biohazard is what the set draws for infectious disease.
  virus: Biohazard,
  book: Book,
  notebook: NotebookPen,
  pencil: Pencil,
  highlighter: Highlighter,
  bookmark: Bookmark,
  "graduation-cap": GraduationCap,
  calendar: Calendar,
  clock: Clock,
  target: Target,
  trophy: Trophy,
  lightbulb: Lightbulb,
  chart: ChartColumn,
  star: Star,
  flag: Flag,
  archive: Archive,
  briefcase: Briefcase,
  globe: Globe,
  map: Map,
  compass: Compass,
  gift: Gift,
  leaf: Leaf,
  flame: Flame,
  shield: Shield,
  key: Key,
  users: Users,
  message: MessageSquare,
};

/**
 * The component for a stored icon name, or null when the name is missing or
 * unknown. Callers fall back to their own default (a plain folder) — an icon
 * removed from the set in a later release must never blank a folder.
 */
export function folderIconComponent(name: string | null | undefined): LucideIcon | null {
  if (!name) return null;
  return FOLDER_ICON_COMPONENTS[name] ?? null;
}
