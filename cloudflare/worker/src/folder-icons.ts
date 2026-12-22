/**
 * The curated folder-icon vocabulary, server side.
 *
 * This is the allowlist the Worker enforces (config writes, manifest
 * stamping, the MCP tools) and the catalogue `list_folder_icons` hands an
 * agent. The shapes live in the app (`src/lib/osler/folder-icons.ts`); this
 * file carries only what the server needs to validate a name and explain it.
 *
 * The two lists must agree name for name — `folder-icons.test.ts` imports
 * both and fails the suite if they drift. They are duplicated rather than
 * shared because the app module imports lucide-react components, which must
 * never enter the Worker bundle.
 *
 * Renaming an entry is a migration: the name is what the config stores, what
 * the manifest carries, and what an agent has already chosen.
 */

export type FolderIconGroup = "body" | "medicine" | "study" | "general";

export interface FolderIconDef {
  name: string;
  group: FolderIconGroup;
  useFor: string;
}

export const FOLDER_ICON_GROUPS: readonly FolderIconGroup[] = ["body", "medicine", "study", "general"];

export const FOLDER_ICONS: readonly FolderIconDef[] = [
  { name: "heart", group: "body", useFor: "Cardiology, the heart itself, cardiac anatomy" },
  { name: "heart-pulse", group: "body", useFor: "ECG, vitals, cardiovascular physiology, chest pain" },
  { name: "brain", group: "body", useFor: "Neurology, psychiatry, neuroanatomy" },
  { name: "bone", group: "body", useFor: "Orthopaedics, fractures, musculoskeletal, rheumatology" },
  { name: "eye", group: "body", useFor: "Ophthalmology, vision, eye examination" },
  { name: "ear", group: "body", useFor: "ENT, hearing, otoscopy" },
  { name: "baby", group: "body", useFor: "Paediatrics, neonatology, obstetrics" },
  { name: "dna", group: "body", useFor: "Genetics, molecular biology, inheritance" },

  { name: "stethoscope", group: "medicine", useFor: "Clinical examination, internal medicine, general practice" },
  { name: "microscope", group: "medicine", useFor: "Histology, pathology, haematology slides" },
  { name: "flask", group: "medicine", useFor: "Biochemistry, chemistry, laboratory work" },
  { name: "test-tube", group: "medicine", useFor: "Labs, investigations, sample results" },
  { name: "pill", group: "medicine", useFor: "Pharmacology, drugs, therapeutics" },
  { name: "syringe", group: "medicine", useFor: "Vaccines, injections, anaesthesia" },
  { name: "thermometer", group: "medicine", useFor: "Fever, infection, temperature and vital signs" },
  { name: "bandage", group: "medicine", useFor: "Surgery, wounds, dressings, trauma" },
  { name: "hospital", group: "medicine", useFor: "Clinical rotations, wards, hospital practice" },
  { name: "droplet", group: "medicine", useFor: "Fluids, electrolytes, blood, nephrology" },
  { name: "virus", group: "medicine", useFor: "Microbiology, infectious disease, immunology" },

  { name: "book", group: "study", useFor: "Books, reading material, a subject's main shelf" },
  { name: "notebook", group: "study", useFor: "Notes, written summaries, lecture write-ups" },
  { name: "pencil", group: "study", useFor: "Practice, drafts, written papers" },
  { name: "highlighter", group: "study", useFor: "Annotated material, key points, revision" },
  { name: "bookmark", group: "study", useFor: "Saved material, a shortlist, exam-focus folders" },
  { name: "graduation-cap", group: "study", useFor: "Finals, board review, graduating year" },
  { name: "calendar", group: "study", useFor: "Schedules, timetables, term-by-term plans" },
  { name: "clock", group: "study", useFor: "Timed practice, past papers, exam seasons" },
  { name: "target", group: "study", useFor: "High-yield material, goals, targeted revision" },
  { name: "trophy", group: "study", useFor: "Achievements, top scores, completed sets" },
  { name: "lightbulb", group: "study", useFor: "Concepts, key ideas, explainers" },
  { name: "chart", group: "study", useFor: "Statistics, epidemiology, results and trends" },

  { name: "star", group: "general", useFor: "Favourites, featured content" },
  { name: "flag", group: "general", useFor: "Milestones, flagged material, a marked folder" },
  { name: "archive", group: "general", useFor: "Old material, retired exams, reference only" },
  { name: "briefcase", group: "general", useFor: "Professional material, career, applications" },
  { name: "globe", group: "general", useFor: "Global health, international guidelines" },
  { name: "map", group: "general", useFor: "Overviews, curricula, roadmaps" },
  { name: "compass", group: "general", useFor: "Orientation, study plans, direction" },
  { name: "gift", group: "general", useFor: "Bonus material, extras, free content" },
  { name: "leaf", group: "general", useFor: "Wellness, lifestyle, nutrition, public health" },
  { name: "flame", group: "general", useFor: "Intensive courses, crash revision, urgent sets" },
  { name: "shield", group: "general", useFor: "Safety, ethics, patient safety, guidelines" },
  { name: "key", group: "general", useFor: "Answer keys, unlocking material, essentials" },
  { name: "users", group: "general", useFor: "Cohorts, group work, shared material" },
  { name: "message", group: "general", useFor: "Communication skills, OSCE stations, interviews" },
];

export const FOLDER_ICON_NAMES: readonly string[] = FOLDER_ICONS.map((icon) => icon.name);

const FOLDER_ICON_SET = new Set(FOLDER_ICON_NAMES);

/** True when `name` is a curated id — the only values a config may store. */
export function isFolderIconName(name: unknown): name is string {
  return typeof name === "string" && FOLDER_ICON_SET.has(name);
}
