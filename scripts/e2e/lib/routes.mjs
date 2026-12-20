/**
 * Every static route the app ships, discovered from `src/app`.
 *
 * Discovery rather than a hand-kept list: a new page that nobody wrote a flow
 * for has to show up as uncovered, not go missing because the list was stale.
 * Route groups in brackets are not URL segments; dynamic segments need params
 * a sweep cannot invent and are counted instead of visited.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export function discoverRoutes(dir = "src/app", prefix = "") {
  const routes = [];
  let dynamic = 0;
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    if (!statSync(full).isDirectory()) continue;
    if (entry.startsWith("[")) {
      dynamic += 1;
      continue;
    }
    const segment = entry.startsWith("(") && entry.endsWith(")") ? "" : `/${entry}`;
    const next = `${prefix}${segment}`;
    const children = discoverRoutes(full, next);
    routes.push(...children.routes);
    dynamic += children.dynamic;
    if (existsSync(join(full, "page.tsx"))) routes.push(next || "/");
  }
  return { routes, dynamic };
}

const discovered = discoverRoutes();
export const ROUTES = [...new Set(discovered.routes)].sort();
export const DYNAMIC_ROUTE_COUNT = discovered.dynamic;

/** Routes a signed-out visitor may open; everything else redirects to /login. */
export const PUBLIC_ROUTES = ["/login", "/mcp-authorize", "/admin/mcp-authorize"];
