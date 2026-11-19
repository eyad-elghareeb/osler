/**
 * Dependency-free branding merge shared by every PDF generator.
 *
 * Kept out of the barrel's heavy imports so the studio can call it without
 * pulling jsPDF. An explicitly supplied custom logo wins over the barrel's
 * default mark — withCoverLogo() only fills an absent logoDataUrl.
 */

import type { CoverConfig, PdfBranding } from "./types";

export function applyPdfBranding(cover: CoverConfig, branding?: PdfBranding): CoverConfig {
  if (!branding) return cover;
  return {
    ...cover,
    ...(branding.logoDataUrl ? { logoDataUrl: branding.logoDataUrl } : {}),
    ...(branding.footerNote ? { footerNote: branding.footerNote } : {}),
    ...(branding.collaborationText ? { collaborationText: branding.collaborationText } : {}),
  };
}
