// Harness stand-in for next/navigation: enough for a page component to read the
// real URL the browser was opened with, without a Next runtime.
export function useSearchParams() {
  return new URLSearchParams(typeof window === "undefined" ? "" : window.location.search);
}
export function usePathname() {
  return typeof window === "undefined" ? "/" : window.location.pathname;
}
export function useRouter() {
  return {
    // Stay on the page: the harness has no Next runtime to serve another
    // route, so a real navigation would 404. Components that also set their
    // own state still render the view they were asked for.
    push: (url: string) => { window.history.pushState({}, "", url); },
    replace: (url: string) => { window.history.replaceState({}, "", url); },
    back: () => window.history.back(),
    forward: () => window.history.forward(),
    refresh: () => {},
    prefetch: () => {},
  };
}
export function useParams() { return {}; }
