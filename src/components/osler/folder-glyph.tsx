"use client";

/**
 * One folder glyph, chosen by name.
 *
 * A module-scope component on purpose: picking a component inside render and
 * rendering it as `<SomeVar />` reads as "a component created during render"
 * to `react-hooks/static-components`, and it is a real hazard (a new component
 * identity every render remounts the subtree). Here the choice happens inside
 * a stable component, so every caller renders the same element type.
 *
 * The fallback is the plain folder, which is what a folder with no icon — or
 * one whose name was retired from the set — must look like.
 */

import * as React from "react";
import { Folder } from "lucide-react";
import { folderIconComponent } from "@/lib/osler/folder-icons";

export interface FolderGlyphProps {
  /** The stored icon name, or null/undefined for the plain folder. */
  name?: string | null;
  className?: string;
  style?: React.CSSProperties;
}

export function FolderGlyph({ name, className, style }: FolderGlyphProps) {
  const Icon = folderIconComponent(name) ?? Folder;
  return <Icon className={className} style={style} aria-hidden />;
}
