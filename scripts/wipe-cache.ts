/**
 * "Delete all local data" must actually delete what the session is holding.
 *
 * The two wipe paths each ended with a hand-written list of caches to clear,
 * and both lists were missing the folder cache and the flashcard-settings
 * cache. Nothing failed: the wipe reported success, the database was gone, and
 * the student could still read their folder names out of memory until the next
 * reload. A factory test cannot catch that — it has to be a wipe, followed by a
 * read through the same public API a screen uses.
 *
 * The IndexedDB here is the in-memory shim in ./lib/fake-idb, which implements
 * only the surface the storage layer touches.
 */
import { failReadsFor, installFakeIdb } from "./lib/fake-idb";

installFakeIdb();

const failures: string[] = [];
function check(label: string, ok: boolean, detail = ""): void {
  if (ok) console.log(`ok   ${label}`);
  else failures.push(`${label}${detail ? ` — ${detail}` : ""}`);
}

const { noteFolders, quizSettings, flashcardSettings, storage, DEFAULT_QUIZ_SETTINGS, DEFAULT_FLASHCARD_SETTINGS } = await import("../src/lib/osler/storage");

// Seed the two caches the wipe lists forgot.
const folder = await noteFolders.create({ name: "Physiology" });
check("a folder is stored and readable", (await noteFolders.list()).some((f) => f.id === folder.id));
const saved = await quizSettings.save({ fontSize: 600 });
check("a quiz setting is stored", saved.fontSize === 600);
const flashSaved = await flashcardSettings.save({ fontSize: 30 });
check("a flashcard setting is stored", flashSaved.fontSize === 30);

// The wipe a student triggers from settings.
await storage.resetAll();

// Read back through the same API the notes and quiz screens use.
const foldersAfter = await noteFolders.list();
check("no folder survives the wipe", foldersAfter.length === 0, `still ${foldersAfter.length}: ${foldersAfter.map((f) => f.name).join(", ")}`);

const quizAfter = await quizSettings.get();
check(
  "quiz settings fall back to defaults after the wipe",
  quizAfter.fontSize === DEFAULT_QUIZ_SETTINGS.fontSize,
  `fontSize=${quizAfter.fontSize} (default ${DEFAULT_QUIZ_SETTINGS.fontSize})`,
);

const flashAfter = await flashcardSettings.get();
check(
  "flashcard settings fall back to defaults after the wipe",
  flashAfter.fontSize === DEFAULT_FLASHCARD_SETTINGS.fontSize,
  `fontSize=${flashAfter.fontSize} (default ${DEFAULT_FLASHCARD_SETTINGS.fontSize})`,
);

// A cold start on flaky storage: the first read of a setting fails past
// idbRetry's single retry. The store must not latch a default as the truth —
// the next read has to retry and come back with what is actually stored.
{
  await quizSettings.save({ fontSize: 600 });
  const { localCacheRegistry } = await import("../src/lib/osler/local-store");
  localCacheRegistry.resetAll(); // nothing in memory: a cold start
  failReadsFor("quiz-settings-v1", 2); // outlives the one retry idbRetry does
  const firstRead = await quizSettings.get();
  const secondRead = await quizSettings.get();
  check(
    "a failed first load does not become the student's settings",
    secondRead.fontSize === 600,
    `first=${firstRead.fontSize} second=${secondRead.fontSize} (stored 600)`,
  );
}

if (failures.length) {
  for (const f of failures) console.error("FAIL: " + f);
  process.exit(1);
}
console.log("\nAll wipe-cache checks passed.");
