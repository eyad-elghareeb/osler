"use client";

import * as React from "react";
import {
  flashcardSettings,
  DEFAULT_FLASHCARD_SETTINGS,
  type FlashcardSettings,
} from "@/lib/osler/storage";

/**
 * Reactive wrapper around the persisted flashcard settings singleton.
 * Mirrors `useQuizSettings` so the two panels behave identically.
 */
export function useFlashcardSettings(): {
  settings: FlashcardSettings;
  update: (patch: Partial<FlashcardSettings>) => Promise<void>;
  reset: () => Promise<void>;
} {
  const [settings, setSettings] = React.useState<FlashcardSettings>(
    () => flashcardSettings.getSync(),
  );

  React.useEffect(() => {
    let mounted = true;
    // Re-pull async in case the cache wasn't hydrated on first render
    flashcardSettings.get().then((s) => {
      if (mounted) setSettings(s);
    });
    const unsub = flashcardSettings.subscribe(() => {
      if (mounted) setSettings(flashcardSettings.getSync());
    });
    return () => {
      mounted = false;
      unsub();
    };
  }, []);

  const update = React.useCallback(async (patch: Partial<FlashcardSettings>) => {
    setSettings(await flashcardSettings.save(patch));
  }, []);

  const reset = React.useCallback(async () => {
    setSettings(await flashcardSettings.reset());
  }, []);

  return { settings: React.useMemo(() => ({ ...DEFAULT_FLASHCARD_SETTINGS, ...settings }), [settings]), update, reset };
}
