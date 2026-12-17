// main.js — Tauri API bridge + multi-app router (Instance Manager vs Content Studio) + shared UI helpers.

(function () {
  "use strict";

  const TAURI_AVAILABLE =
    typeof window !== "undefined" && window.__TAURI__ && typeof window.__TAURI__.core === "object";

  /**
   * Invoke a Tauri command. Returns a Promise.
   * Falls back to a browser mock when not in Tauri.
   */
  async function invoke(cmd, args) {
    if (!TAURI_AVAILABLE) {
      return mockInvoke(cmd, args);
    }
    return window.__TAURI__.core.invoke(cmd, args || {});
  }

  let proofRan = false;
  let cloudBucket = "osler-backups";

  /** Browser-only mock so the UI can be opened without Tauri for preview. */
  async function mockInvoke(cmd, args) {
    let preview = false;
    try {
      preview =
        new URLSearchParams(window.location.search).get("preview") === "1" ||
        localStorage.getItem("osler-admin-preview") === "1";
    } catch {}

    const previewFlag = (name) => {
      try {
        return new URLSearchParams(window.location.search).get(name) === "1";
      } catch {
        return false;
      }
    };

    const fakeRoot = "/tmp/osler-preview-project";
    switch (cmd) {
      case "ping":
        return "osler-admin-mock";
      case "project_state":
        return preview
          ? {
              root: fakeRoot,
              hasPackageJson: true,
              hasContentDir: true,
              // A preview window shows a real instance; the not-an-instance
              // refusal is exercised by ?notinstance=1.
              hasConfig: !previewFlag("notinstance"),
              gitRemote: "https://github.com/example/osler.git",
              gitBranch: "main",
            }
          : { root: null };
      case "pick_project_root":
        return { picked: false };
      case "set_project_root":
        return { root: args && args.root, hasPackageJson: true, hasContentDir: true };
      case "check_prerequisites":
        return {
          allSatisfied: true,
          items: [
            { name: "node", label: "Node.js (Runtime)", installed: true, version: "v20.11.0", requiredVersion: ">= 18.0.0", satisfied: true, details: "Node.js v20.11.0 is ready", fixable: false },
            { name: "git", label: "Git (Version Control)", installed: true, version: "git version 2.43.0", requiredVersion: ">= 2.0", satisfied: true, details: "Git detected", fixable: false },
            { name: "wrangler", label: "Cloudflare Wrangler CLI", installed: true, version: "3.99.0", requiredVersion: ">= 3.0.0", satisfied: true, details: "Wrangler CLI detected (3.99.0)", fixable: true },
            { name: "cloudflare_auth", label: "Cloudflare Account Login", installed: true, version: "Logged In", requiredVersion: "Active session", satisfied: true, details: "Authenticated: admin@example.com", fixable: true },
          ],
        };
      case "health_check":
        return {
          overall: "attention",
          firstProblemId: "signin",
          checks: [
            { id: "site", status: "ok", detail: "https://osler.example.pages.dev answered 200" },
            { id: "worker", status: "ok", detail: "https://osler.example.workers.dev answered its health check" },
            { id: "database", status: "ok", detail: "osler-cloud is the database this instance deploys with." },
            { id: "repository", status: "attention", detail: "This instance is not linked to a repository." },
            { id: "signin", status: "failing", detail: "GitHub is not signed in, so the app cannot deploy, migrate or update." },
          ],
        };
      case "worker_logs_capture":
        return {
          seconds: 10,
          note: "4 lines in 10 seconds.",
          entries: [
            { at: 1733000000000, level: "info", text: "Connected to osler" },
            { at: 1733000000100, level: "log", text: "GET /api/health" },
            { at: 1733000000200, level: "error", text: "TypeError: x is undefined" },
            { at: 1733000000300, level: "warn", text: "POST /api/sync 500 exception" },
          ],
        };
      case "check_instance_update":
        return {
          canUpdate: true,
          sourceRoot: "/main/osler",
          targetRoot: args && args.targetPath || fakeRoot,
          hasUpdates: true,
          changedCount: 3,
          addedCount: 1,
          files: [
            { path: "src/app/(app)/qbank/page.tsx", status: "modified", sizeDiff: 120 },
            { path: "src/lib/osler/cloud.ts", status: "modified", sizeDiff: 340 },
            { path: "cloudflare/worker/migrations/0003_content_sync.sql", status: "added", sizeDiff: 850 },
          ],
          preservedPaths: [
            { path: "public/osler-content/", reason: "content" },
            { path: "public/osler.config.json", reason: "config" },
            { path: "cloudflare/worker/wrangler.toml", reason: "bindings" },
            { path: ".env / .env.local / .dev.vars", reason: "secrets" },
            { path: ".git/", reason: "history" },
          ],
        };
      case "list_instance_backups":
        return [
          { id: "backup-1723870000", timestamp: 1723870000, formattedDate: "Dec 10, 2026, 9:20 PM", path: "/backup/1", fileCount: 42 },
        ];
      case "list_files":
        return preview
          ? {
              items: [
                {
                  type: "folder",
                  name: "library",
                  path: "library/",
                  items: [
                    {
                      type: "folder",
                      name: "cardiology",
                      path: "library/cardiology/",
                      items: [
                        { type: "file", name: "ischemic-stroke.md", path: "library/cardiology/ischemic-stroke.md", ext: "md", size: 4200 },
                      ],
                    },
                  ],
                },
                { type: "folder", name: "qbank", path: "qbank/", items: [] },
              ],
            }
          : { items: [] };
      case "load_file":
        return preview
          ? {
              path: args && args.path,
              content: "# Medical Knowledge\n\nSample clinical library text.",
            }
          : { path: args && args.path, content: "" };
      case "save_file":
        return { saved: true, path: args && args.path };
      case "create_file":
        return { created: true, path: args && args.path };
      case "create_folder":
        return { created: true, path: args && args.path };
      case "delete_path":
        return { deleted: true, path: args && args.path };
      case "runner_status":
        return { kind: "", running: false, exitCode: null, startedAt: 0, endedAt: 0, stopRequested: false, logs: [] };
      // The Migrations view is mostly backend data, so the preview mode needs
      // a small, fixed sample of it; otherwise the view is a blank card.
      case "instances_list":
        // ?empty=1 shows the list as a brand-new window sees it, which is the
        // only way to look at the first-run panel without wiping a real list.
        if (preview && new URLSearchParams(window.location.search).get("empty") === "1") {
          return { instances: [] };
        }
        // ?nolink=1 shows the list with no instance linked to a repository,
        // which is the state the Update on GitHub button has to be honest about.
        const noLink = preview && previewFlag("nolink");
        return preview
          ? {
              instances: [
                { path: "/tmp/osler-preview-project", name: "osler-preview-project", addedAt: 1, exists: true, isInstance: true, coreVersion: null, repo: noLink ? "" : "eyad/osler-site", branch: "main" },
                { path: "/srv/osler-second", name: "osler-second", addedAt: 2, exists: false, isInstance: false, coreVersion: null, repo: "", branch: "main" },
              ],
            }
          : { instances: [] };
      case "content_report":
        return preview
          ? {
              root: fakeRoot,
              contentDir: "public/osler-content",
              packs: 3,
              items: 26,
              types: [
                { type: "qbank", present: true, items: 20, packs: [
                  { uid: "quiz-cardiology", title: "Cardiology", path: "cardiology/", count: 12, tags: ["STEMI", "arrhythmia"], modified: 1796900000, missing: [] },
                  { uid: "quiz-anatomy", title: "Anatomy", path: "anatomy/", count: 8, tags: ["upper limb"], modified: 1796800000, missing: ["cover.png"] },
                ] },
                { type: "flashcard", present: true, items: 6, packs: [
                  { uid: "cards-pharm", title: "Pharmacology cards", path: "pharm/", count: 6, tags: [], modified: 1796700000, missing: [] },
                ] },
                { type: "library", present: false, items: 0, packs: [] },
              ],
              problems: [
                { kind: "missing-file", where: "public/osler-content/qbank/anatomy", detail: "cover.png" },
                { kind: "duplicate-uid", where: "quiz-cardiology", count: 2 },
              ],
            }
          : null;
      case "update_check":
        // A newer release than the one the preview shows, so the card can be
        // read in both its states without asking GitHub.
        return preview
          ? {
              checked: true,
              current: "0.4.4",
              repo: "eyad-elghareeb/osler",
              latest: "0.4.5",
              published: "2026-12-12T09:00:00Z",
              url: "https://github.com/eyad-elghareeb/osler/releases/tag/admin-v0.4.5",
              newer: true,
              platform: "windows",
              picked: {
                name: "Osler.Instance.Manager_0.4.5_x64-setup.exe",
                url: "https://github.com/example/releases/download/admin-v0.4.5/setup.exe",
                size: 8123456,
                kind: "installer",
              },
              assets: [
                { name: "Osler.Instance.Manager_0.4.5_x64-setup.exe", size: 8123456 },
                { name: "osler-admin_0.4.5_amd64.AppImage", size: 9123456 },
                { name: "osler-admin-admin-v0.4.5-macos-portable.tar.gz", size: 10123456 },
              ],
            }
          : { checked: false, error: "not in preview" };
      // ?noasset=1 shows the card when this release has nothing for the
      // platform: the button must not appear and the line must say why.
      case "app_update_install":
        return {
          path: "/tmp/osler-downloads/Osler.Instance.Manager_0.4.5_x64-setup.exe",
          bytes: 8123456,
          kind: "installer",
          opened: "file",
          verified: true,
          sha256: "4f82a3a9cd76356222d10217c6e13a9c1627f31881d07409c5870b6e7a96c961",
          version: "0.4.5",
        };
      case "credential_health":
        // One working credential and one refused, so both lines can be looked at
        // in the preview without a GitHub or Cloudflare account.
        return preview
          ? {
              github: { state: "ok", login: "eyad-elghareeb", scopes: "repo, workflow" },
              cloudflare: { state: "rejected" },
            }
          : { github: { state: "missing" }, cloudflare: { state: "missing" } };
      case "save_diagnostics":
        return { path: (args && args.path) || "/tmp/osler-diagnostics.txt", bytes: 4096, sections: 8 };
      case "instances_upstream_status":
        // The preview shows one instance behind main so the badge can be looked
        // at without a GitHub account.
        return preview
          ? { instances: [{ path: "/tmp/osler-preview-project", name: "osler-preview-project", repo: "eyad/osler-site", branch: "main", state: "behind", behind: 3 }] }
          : { instances: [] };
      case "instances_default_root":
        return { path: "/tmp/osler-instances" };
      case "instances_repo":
        return { repo: "eyad/osler-site", branch: "main" };
      case "gh_deploy_setup_state":
        return {
          environment: "production",
          environmentExists: true,
          repoVariables: ["SITE_URL"],
          envVariables: ["CF_ACCOUNT_ID"],
          envSecrets: [],
          wanted: {
            repoVariables: ["SITE_URL", "ALLOW_PRODUCTION_DEPLOY"],
            envVariables: ["CF_ACCOUNT_ID", "CF_PAGES_PROJECT"],
            envSecrets: ["CLOUDFLARE_API_TOKEN"],
          },
          notes: [],
        };
      case "instances_set_repo":
        return { saved: true, path: args && args.path, repo: args && args.repo, branch: args && args.branch };
      case "d1_targets":
        return preview
          ? {
              targets: [
                { database: "osler-cloud", binding: "DB", migrationsDir: "cloudflare/worker/migrations", backup: "" },
                { database: "osler-exams", binding: "EXAMS", migrationsDir: "cloudflare/worker/migrations-exams", backup: "" },
              ],
            }
          : { targets: [] };
      case "d1_migration_status":
        return {
          database: args && args.database,
          applied: ["0001_schema.sql", "0002_indexes.sql"],
          pending: ["0003_content_sync.sql"],
        };
      case "d1_backups":
        return { database: args && args.database, backups: [] };
      case "d1_bookmarks":
        return {
          database: args && args.database,
          bookmarks: [
            { database: args && args.database, bookmark: "0000000a-00000000-0000-0000-000000000000", at: 1765310000 },
          ],
        };
      case "r2_backup_status":
        return cloudBucket
          ? { configured: true, bucket: cloudBucket, objects: [
              { database: "osler-cloud", name: "osler-cloud-1765320000.sql", key: "d1-backups/osler-cloud/osler-cloud-1765320000.sql", at: 1765320000, bytes: 40960 },
              { database: "osler-cloud", name: "osler-cloud-1765310000.sql", key: "d1-backups/osler-cloud/osler-cloud-1765310000.sql", at: 1765310000, bytes: 39936 },
            ] }
          : { configured: false, bucket: "", objects: [] };
      case "r2_backup_set_bucket":
        cloudBucket = (args && args.bucket) || "";
        return { configured: !!cloudBucket, bucket: cloudBucket };
      case "r2_backup_upload":
        return { uploaded: true, bucket: cloudBucket, key: "d1-backups/" + args.database + "/" + args.name, bytes: 40960 };
      case "r2_backup_prune":
        return { deleted: ["d1-backups/" + args.database + "/osler-cloud-1765310000.sql"], failed: [], kept: 1 };
      case "d1_restore_proof":
        return { fresh: proofRan, recorded: proofRan, ok: proofRan, at: proofRan ? Math.floor(Date.now() / 1000) : 0, scratch: "", now: Math.floor(Date.now() / 1000), ttl: 86400 };
      case "d1_rehearse_restore":
        proofRan = true;
        return { proven: true, at: Math.floor(Date.now() / 1000), scratch: "osler-restore-check-preview", scratchRemoved: true, bookmark: "0000000a-00000000-0000-0000-000000000000", deleteOutput: "" };
      case "d1_undo_points":
        return {
          points: [
            { database: "osler-cloud", bookmark: "0000000b-00000000-0000-0000-000000000002", at: 1765320000, when: "Dec 10, 2026, 9:20 PM", label: "apply" },
            { database: "osler-exams", bookmark: "0000000a-00000000-0000-0000-000000000001", at: 1765310000, when: "Dec 10, 2026, 6:03 PM", label: "restore" },
            { database: "osler-cloud", bookmark: "0000000c-00000000-0000-0000-000000000003", at: 1765300000, when: "Dec 9, 2026, 11:41 PM", label: "" },
          ],
        };
      case "gh_migration_run_status":
        return {
          found: true,
          run: { number: 12, branch: "main", status: "completed", conclusion: "success", htmlUrl: "https://github.com/example/osler/actions/runs/1" },
          jobs: [],
          noSteps: false,
          bookmark: "0000000a-00000000-0000-0000-000000000000",
        };
      // A run GitHub refused before it started: the production environment only
      // accepts one branch, so the job failed with no steps at all. Shaped like
      // the real payload from eyad-elghareeb/osler run 48776683333.
      // The real policy on eyad-elghareeb/osler: the production environment
      // accepts main and nothing else.
      case "gh_environment_policy":
        return { environment: "production", exists: true, restricted: true, protectedOnly: false, branches: ["main"] };
      case "gh_deploy_run_status":
        return {
          found: true,
          run: {
            id: 48776683333,
            number: 41,
            branch: "dev",
            status: "completed",
            conclusion: "failure",
            event: "workflow_dispatch",
            htmlUrl: "https://github.com/example/osler/actions/runs/48776683333",
            title: "Deploy",
          },
          jobs: [
            { name: "Guard: known target, main only, production switch", status: "completed", conclusion: "failure", htmlUrl: "", steps: [] },
          ],
          noSteps: true,
          headSha: "0000000000000000000000000000000000000000",
          bookmark: null,
        };
      case "deploy_status":
        return { running: false, success: true, logs: [{ stream: "info", text: "Ready", ts: Date.now() }], error: "" };
      case "generate_instance":
        return { created: true, targetDir: args && args.opts && args.opts.targetDir, files: ["src/", "public/osler.config.json"] };
      case "deploy_pages_cli":
      case "deploy_worker_cli":
      case "deploy_cloudflare_full_stack":
        return { started: true };
      default:
        return {};
    }
  }

  /* ────────────────────── DOM Helpers ────────────────────── */

  function el(tag, attrs, ...children) {
    const element = document.createElement(tag);
    if (attrs) {
      for (const [key, value] of Object.entries(attrs)) {
        if (key === "class" || key === "className") {
          element.className = value;
        } else if (key === "style" && typeof value === "object") {
          Object.assign(element.style, value);
        } else if (key.startsWith("on") && typeof value === "function") {
          const event = key.slice(2).toLowerCase();
          element.addEventListener(event, value);
        } else if (key === "dataset" && typeof value === "object") {
          Object.assign(element.dataset, value);
        } else if (value !== false && value !== null && value !== undefined) {
          element.setAttribute(key, value === true ? "" : value);
        }
      }
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined) continue;
      if (typeof child === "string" || typeof child === "number") {
        element.appendChild(document.createTextNode(String(child)));
      } else if (child instanceof Node) {
        element.appendChild(child);
      }
    }
    return element;
  }

  function svgIcon(pathD, size = 16) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");

    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", pathD);
    svg.appendChild(path);
    return svg;
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  function t(key, params) {
    if (window.OslerAdminI18n && typeof window.OslerAdminI18n.t === "function") {
      return window.OslerAdminI18n.t(key, params);
    }
    return key;
  }

  /* ────────────────────── Toast Notifications ────────────────────── */

  function toast(message, type = "info", duration = 3500) {
    const container = document.getElementById("toasts");
    if (!container) return;

    const tEl = el(
      "div",
      { class: `toast toast-${type}` },
      el("div", { class: "toast-message" }, message)
    );

    container.appendChild(tEl);
    setTimeout(() => {
      tEl.style.opacity = "0";
      tEl.style.transform = "translateY(8px)";
      setTimeout(() => tEl.remove(), 250);
    }, duration);
  }

  /* ────────────────────── Router ────────────────────── */

  const routes = new Map();
  let currentRoute = null;
  // Bumped by every navigation; a handler that finishes late compares against
  // it and discards its output instead of overwriting a newer view.
  let navGeneration = 0;

  function register(route, handler) {
    routes.set(route, handler);
  }

  async function navigate(route) {
    const viewContainer = document.getElementById("view");
    if (!viewContainer) return;

    const handler = routes.get(route);
    if (!handler) {
      console.warn(`Route not found: ${route}`);
      return;
    }

    currentRoute = route;

    // A navigation generation token. Several handlers await a backend call and
    // only then append their markup, so clicking a second nav item while the
    // first is still loading used to leave the finished view stacked on top of
    // the new one — two full pages in one scroller, with the sidebar showing
    // the newer route. Every stale continuation now bails out.
    const generation = ++navGeneration;

    // Update active nav styling in sidebar
    document.querySelectorAll(".nav-item").forEach((btn) => {
      const active = btn.getAttribute("data-route") === route;
      btn.classList.toggle("active", active);
    });

    // Each navigation renders into its OWN container. A handler that awaits a
    // backend call then appends its markup: if the user clicked another nav
    // item in the meantime, the newer navigation has already emptied #view, so
    // the older handler's output lands in this detached node and simply never
    // appears. Passing #view directly stacked two full pages in one scroller
    // while the sidebar showed the newer route.
    const stage = document.createElement("div");
    stage.style.display = "contents";
    viewContainer.innerHTML = "";
    viewContainer.appendChild(stage);
    try {
      await handler(stage);
      if (generation !== navGeneration) return;
    } catch (e) {
      if (generation !== navGeneration) return;
      console.error(`Error rendering view for ${route}:`, e);
      stage.innerHTML = "";
      stage.appendChild(
        el(
          "div",
          { class: "view osler-fade-in" },
          el("div", { class: "card", style: { padding: "2rem", border: "1px solid var(--danger)" } },
            el("h2", { style: { color: "var(--danger)", margin: "0 0 0.5rem" } }, "View Render Error"),
            el("p", { style: { fontFamily: "var(--font-mono)", fontSize: "0.8125rem" } }, String(e))
          )
        )
      );
    }
  }

  /* ────────────────────── Sidebar ────────────────────── */

  const NAV_ITEMS = [
    { route: "admin", icon: "M12 2 3 7v10l9 5 9-5V7l-9-5z", labelKey: "nav.admin" },
    { route: "instances", icon: "M4 6h16M4 12h16M4 18h16M8 3v6M16 9v6M10 15v6", labelKey: "nav.instances" },
    { route: "instance", icon: "M13 10V3L4 14h7v7l9-11h-7z", labelKey: "nav.instanceGenerator" },
    { route: "instance-updater", icon: "M21 12a9 9 0 0 1-9 9m9-9a9 9 0 0 0-9-9m9 9H3m9 9a9 9 0 0 1-9-9m9 9c1.657 0 3-4.03 3-9s-1.343-9-3-9m0 18c-1.657 0-3-4.03-3-9s1.343-9 3-9", labelKey: "nav.instanceUpdater" },
    { route: "upgrade", icon: "M12 4v12m0 0 4-4m-4 4-4-4M4 20h16", labelKey: "nav.upgrade" },
    { route: "configure", icon: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z", labelKey: "nav.configure" },
    { route: "cloud-services", icon: "M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4", labelKey: "nav.cloudServices" },
    { route: "run-publish", icon: "M3.5 13.5 12 5l8.5 8.5 M5 12v8h14v-8 M12 5v15", labelKey: "nav.runPublish" },
    { route: "content", icon: "M4 5h16M4 12h10M4 19h7", labelKey: "nav.content" },
    { route: "migrations", icon: "M4 7h16M4 12h16M4 17h10", labelKey: "nav.migrations" },
    { route: "prereq", icon: "M9 12l2 2 4-4m6 2a9 9 0 1 1-18 0 9 9 0 0 1 18 0z", labelKey: "nav.prereqs" },
  ];

  async function navigateDefault(targetRoute = null) {
    renderSidebarNav();
    if (targetRoute) return navigate(targetRoute);
    // A project with no config file has never been set up, so the guided
    // Setup Wizard is the only sensible landing page. Previously boot always
    // jumped straight to the Instance Generator, which left the wizard — the
    // view its own header says "runs automatically on first launch" — with no
    // reachable entry point at all.
    try {
      const probe = await invoke("config_exists", {});
      return navigate(probe === false ? "wizard" : "instance");
    } catch {
      // A backend that cannot answer must not strand the user on a blank page.
      return navigate("instance");
    }
  }

  function renderSidebarNav() {
    const nav = document.getElementById("sidebar-nav");
    if (!nav) return;
    nav.innerHTML = "";

    for (const item of NAV_ITEMS) {
      const btn = el(
        "button",
        {
          class: "nav-item" + (currentRoute === item.route ? " active" : ""),
          "data-route": item.route,
          type: "button",
          onClick: () => navigate(item.route),
        },
        svgIcon(item.icon, 16),
        el("span", {}, t(item.labelKey))
      );
      nav.appendChild(btn);
    }
  }

  /* ────────────────────── Project State ────────────────────── */

  let projectState = null;
  const STORAGE_ROOT_KEY = "osler-admin-project-root";

  function saveProjectRoot(path) {
    try {
      localStorage.setItem(STORAGE_ROOT_KEY, path);
    } catch {}
  }

  function loadSavedProjectRoot() {
    try {
      return localStorage.getItem(STORAGE_ROOT_KEY);
    } catch {
      return null;
    }
  }

  async function refreshProjectState() {
    try {
      const st = await invoke("project_state");
      projectState = st;
      updateProjectPill();
      return st;
    } catch (e) {
      console.warn("Failed to fetch project state:", e);
      return null;
    }
  }

  function updateProjectPill() {
    const textEl = document.getElementById("project-pill-text");
    if (!textEl) return;
    if (projectState && projectState.root) {
      const parts = projectState.root.split(/[\\/]/).filter(Boolean);
      const name = parts[parts.length - 1] || projectState.root;
      textEl.textContent = name;
      textEl.parentElement.setAttribute("title", projectState.root);
      textEl.parentElement.classList.add("connected");
    } else {
      textEl.textContent = t("project.notPicked");
      textEl.parentElement.setAttribute("title", t("project.pickTitle"));
      textEl.parentElement.classList.remove("connected");
    }
  }

  async function pickProjectRoot() {
    try {
      const folder = await invoke("plugin:dialog|open", {
        options: { directory: true, title: t("project.pickTitle"), multiple: false },
      });
      const p = typeof folder === "string" ? folder : null;
      if (!p) return;

      const res = await invoke("set_project_root", { root: p });
      saveProjectRoot(p);
      await refreshProjectState();
      toast(t("project.state.connected"), "success");

      // Auto-navigate to the generator
      navigate("instance");
    } catch (e) {
      if (!TAURI_AVAILABLE) {
        toast(t("app.notInTauri"), "error");
      } else {
        toast(t("toast.error", { msg: String(e) }), "error");
      }
    }
  }

  // A picked folder is not necessarily an instance. The generator always
  // writes public/osler.config.json, so a folder without one was picked by
  // mistake, and every view that needs an instance should say so once instead
  // of failing one backend call at a time.
  function projectIsInstance() {
    return !!(projectState && projectState.root && projectState.hasConfig);
  }

  function requireProject() {
    if (!projectState || !projectState.root) {
      toast(t("toast.notPicked"), "error");
      return false;
    }
    if (!projectIsInstance()) {
      toast(t("project.notAnInstance", { root: projectState.root }), "error", 12000);
      return false;
    }
    return true;
  }

  /* ────────────────────── Theme Toggle ────────────────────── */

  function toggleTheme() {
    const html = document.documentElement;
    const current = html.getAttribute("data-theme") || "dark";
    const next = current === "dark" ? "light" : "dark";
    html.setAttribute("data-theme", next);
    try {
      localStorage.setItem("osler-admin-theme", next);
    } catch {}
    updateThemeIcon();
  }

  function updateThemeIcon() {
    const current = document.documentElement.getAttribute("data-theme") || "dark";
    const sun = document.getElementById("theme-icon-sun");
    const moon = document.getElementById("theme-icon-moon");
    if (!sun || !moon) return;
    sun.style.display = current === "dark" ? "" : "none";
    moon.style.display = current === "dark" ? "none" : "";
  }

  /* ────────────────────── Window Controls ────────────────────── */

  let wcMaximized = false;

  function wcInvoke(cmd) {
    if (!TAURI_AVAILABLE) return;
    window.__TAURI__.core.invoke(cmd).catch(() => {});
  }

  function wcUpdateMaximizeIcon() {
    const icon = document.getElementById("wc-max-icon");
    const restore = document.getElementById("wc-restore-icon");
    const btn = document.getElementById("wc-maximize");
    if (!icon || !restore || !btn) return;
    icon.style.display = wcMaximized ? "none" : "";
    restore.style.display = wcMaximized ? "" : "none";
    btn.setAttribute("aria-label", wcMaximized ? "Restore" : "Maximize");
    btn.setAttribute("title", wcMaximized ? "Restore" : "Maximize");
  }

  async function wcInit() {
    if (!TAURI_AVAILABLE) return;
    document.getElementById("wc-minimize")?.addEventListener("click", () => wcInvoke("plugin:window|minimize"));
    document.getElementById("wc-maximize")?.addEventListener("click", () => wcInvoke("plugin:window|toggle_maximize"));
    document.getElementById("wc-close")?.addEventListener("click", () => wcInvoke("plugin:window|close"));
    try {
      wcMaximized = await window.__TAURI__.core.invoke("plugin:window|is_maximized");
      wcUpdateMaximizeIcon();
    } catch {}
  }

  /* ────────────────────── Boot ────────────────────── */

  function boot(initialRoute = null) {
    const forced = (typeof window !== "undefined" && window.__oslerForcedMode === "instance-manager")
      ? "instance" : null;
    document.getElementById("brand")?.addEventListener("click", () => {
      navigate("instance");
    });
    document.getElementById("project-pill")?.addEventListener("click", pickProjectRoot);
    document.getElementById("lang-toggle")?.addEventListener("click", () => {
      window.OslerAdminI18n.toggleLang();
      renderSidebarNav();
    });
    document.getElementById("theme-toggle")?.addEventListener("click", toggleTheme);
    updateThemeIcon();

    // Register all view handlers
    register("instances", window.OslerAdminViews.instances);
    register("instance", window.OslerAdminViews.instance);
    register("admin", window.OslerAdminViews.admin);
    register("instance-updater", window.OslerAdminViews.instanceUpdater);
    register("upgrade", window.OslerAdminViews.upgrade);
    register("prereq", window.OslerAdminViews.prereq);
    register("configure", window.OslerAdminViews.configure);
    register("cloud-services", window.OslerAdminViews.cloudServices);
    register("run-publish", window.OslerAdminViews.runPublish);
    register("content", window.OslerAdminViews.content);
    register("migrations", window.OslerAdminViews.migrations);
    register("start", window.OslerAdminViews.start);
    register("git", window.OslerAdminViews.git);
    register("deploy", window.OslerAdminViews.deploy);
    register("settings", window.OslerAdminViews.settings);
    register("dashboard", window.OslerAdminViews.dashboard);
    // Registered after the others so a first launch (no config file) can land
    // here; without this the view existed on disk but was unreachable.
    register("wizard", window.OslerAdminViews.wizard);

    wcInit();

    // The sidebar's version is static text in the HTML, so it went stale the
    // moment a release was cut. Ask the backend for the real one; a backend
    // that cannot answer leaves the fallback in place.
    invoke("version")
      .then((v) => {
        const node = document.getElementById("app-version");
        if (node && typeof v === "string" && v) node.textContent = "v" + v;
      })
      .catch(() => {});

    // Initial state fetch
    refreshProjectState().then(async () => {
      if (!projectState || !projectState.root) {
        const saved = loadSavedProjectRoot();
        if (saved) {
          try {
            await invoke("set_project_root", { root: saved });
            await refreshProjectState();
          } catch (e) {
            try { localStorage.removeItem(STORAGE_ROOT_KEY); } catch {}
          }
        }
      }
      // Has upstream main moved past this instance? The answer is asked on
      // GitHub in the background, so the Instances list already carries the
      // badge when he gets there. Nothing waits for it: no answer yet is not an
      // error, and a launch must never block on the network.
      if (window.OslerAdminUpstream) window.OslerAdminUpstream.start();
      navigateDefault(initialRoute || forced);
    });
  }

  /* ────────────────────── Exports ────────────────────── */

  window.OslerAdmin = {
    invoke,
    navigate,
    register,
    toast,
    refreshProjectState,
    pickProjectRoot,
    requireProject,
    boot,
    get projectState() {
      return projectState;
    },
    get currentRoute() {
      return currentRoute;
    },
    helpers: {
      el,
      svgIcon,
      escapeHtml,
      t,
      // One date format for every timestamp in the window.
      //
      // Two things went wrong without it: the migrations card showed
      // "Dec 10, 2026, 9:20 PM" in one row and "12/11/2026, 5:20:08 AM" in the
      // next, and a numeric date cannot be read the same way by everyone
      // (12/11 is 11 December or 12 November depending on where you learned
      // to read dates). A month name has one reading. The Arabic tag is
      // ar-EG-u-nu-latn, the app's numerals decision: Western digits in every
      // language, and a 12-hour clock with a localized م/ص instead of English
      // AM/PM leaking into an Arabic window.
      formatWhen(secs) {
        const value = Number(secs) || 0;
        if (!value) return "";
        const locale = document.documentElement.lang === "ar" ? "ar-EG-u-nu-latn" : "en-US";
        try {
          return new Intl.DateTimeFormat(locale, {
            day: "numeric",
            month: "short",
            year: "numeric",
            hour: "numeric",
            minute: "2-digit",
          }).format(new Date(value * 1000));
        } catch (e) {
          return new Date(value * 1000).toLocaleString();
        }
      },
      // A backend error, in the window's language where the window knows it.
      //
      // The Rust side answers with a sentence, and the views show it as it
      // arrives. Two of those sentences are ones a person will actually hit and
      // can act on - GitHub unreachable, not signed in - so they are recognised
      // here and said in the reader's language. Anything else is shown as it
      // came, because inventing a translation for an unknown failure would hide
      // what it said.
      errorText(error) {
        const text = String(error || "");
        if (/^Could not reach GitHub/.test(text)) return t("error.githubUnreachable");
        if (/^Not signed in to GitHub/.test(text)) return t("error.githubNotSignedIn");
        if (/^GitHub refused to start the workflow/.test(text)) return t("error.githubWorkflowRefused");
        if (/^The signed-in GitHub account is not allowed to change/.test(text)) return t("error.githubSettingsRefused");
        return text;
      },
      // What a dispatch needs from this repository that it does not have, by
      // name. The deploy and migrate workflows read their credential and their
      // project names from the repository's settings, and when one is missing
      // wrangler says "it's necessary to set a CLOUDFLARE_API_TOKEN environment
      // variable" in a log nobody opens. Naming the setting before anything is
      // dispatched is the difference between "it failed" and "set this".
      //
      // The names have to match the constants the backend reads
      // (REPO_VARIABLES / ENV_VARIABLES / ENV_SECRETS in github.rs);
      // check-run-explanation.mjs fails the build when they drift.
      missingDeploySettings(state, kind) {
        const has = (list, name) => Array.isArray(list) && list.indexOf(name) !== -1;
        if (!state || state.error) return null;
        const missing = [];
        if (!has(state.envSecrets, "CLOUDFLARE_API_TOKEN")) missing.push("CLOUDFLARE_API_TOKEN");
        if (!has(state.envVariables, "CF_ACCOUNT_ID")) missing.push("CF_ACCOUNT_ID");
        if (kind === "deploy") {
          if (!has(state.envVariables, "CF_PAGES_PROJECT")) missing.push("CF_PAGES_PROJECT");
          if (!has(state.repoVariables, "ALLOW_PRODUCTION_DEPLOY")) missing.push("ALLOW_PRODUCTION_DEPLOY");
        }
        return missing;
      },
      // A workflow run's state, in the window's own language. GitHub's words
      // ("completed · failure") are English enums, and "failure" alone says
      // nothing about why. An enum this window has no word for is shown as it
      // came rather than hidden.
      runState(status, conclusion) {
        const say = (prefix, value) => {
          if (!value) return "";
          const key = prefix + "." + value;
          const text = t(key);
          return text === key ? value : text;
        };
        return [say("run.status", status), say("run.conclusion", conclusion)].filter(Boolean).join(" · ");
      },
      // The prerequisite checks build their detail line in Rust, in English.
      // Both places that show it (the Prerequisites view and step 1 of the
      // instance wizard) rebuild it here so Arabic mode reads as Arabic. An
      // unknown tool falls back to the raw line rather than showing nothing.
      prereqDetail(item) {
        const version = item.version || "";
        if (item.name === "node") {
          if (!item.installed) return t("prereq.detail.nodeMissing");
          return item.satisfied
            ? t("prereq.detail.nodeOk", { version })
            : t("prereq.detail.nodeOld", { version });
        }
        if (item.name === "git") {
          return item.installed ? t("prereq.detail.gitOk", { version }) : t("prereq.detail.gitMissing");
        }
        if (item.name === "wrangler") {
          return item.installed
            ? t("prereq.detail.wranglerOk", { version })
            : t("prereq.detail.wranglerMissing");
        }
        if (item.name === "cloudflare_auth") {
          return item.satisfied ? t("prereq.detail.cfOk") : t("prereq.detail.cfMissing");
        }
        return item.details;
      },
    },
    TAURI_AVAILABLE,
  };
})();
