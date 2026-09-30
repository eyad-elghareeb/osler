/**
 * Cross-browser file download from a Blob.
 *
 * WebKit (Safari, iPadOS, iOS, Tauri/WKWebView on macOS) starts a download
 * asynchronously after `a.click()`. Revoking the object URL in the same tick —
 * what every call site used to do — makes Safari save an empty/failed file or
 * show "Frame load interrupted". The anchor must also be attached to the DOM
 * for older WebKit to honour the `download` attribute. So: attach, click,
 * detach, and revoke only after a generous delay.
 */
export function downloadBlob(blob: Blob, filename: string): void {
  if (typeof document === "undefined") return;
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    try {
      a.remove();
    } catch {
      // already detached
    }
    URL.revokeObjectURL(url);
  }, 60_000);
}
