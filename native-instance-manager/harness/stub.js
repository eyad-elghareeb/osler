// The reference page, prepared: the Tauri bridge answered from fixtures, and
// the stylesheet's own faces pointed at the files this crate bundles.
//
// Injected at the top of <head> so it runs before the page's own script reads
// the language and the theme out of localStorage.
(function () {
  var params = new URLSearchParams(location.search);
  var lang = params.get("lang") === "ar" ? "ar" : "en";
  var theme = params.get("theme") === "light" ? "light" : "dark";
  localStorage.setItem("osler-admin-lang", lang);
  localStorage.setItem("osler-admin-theme", theme);

  var instances = {
    instances: [
      {
        path: "/tmp/osler-demo-instance",
        name: "osler-demo-instance",
        exists: true,
        isInstance: true,
        repo: "eyad-elghareeb/osler",
        branch: "main"
      },
      {
        path: "/tmp/osler-missing",
        name: "osler-missing",
        exists: false,
        isInstance: false,
        repo: "",
        branch: ""
      }
    ]
  };

  var answers = {
    instances_list: instances,
    instances_default_root: { path: "/home/sandbox/Osler Instances" },
    config_exists: true,
    read_config: { site: { name: "Demo" } },
    project_state: { root: "/tmp/osler-demo-instance", hasConfig: true },
    version: "0.1.0",
    // The same fixture the window sees: three tools present, the Cloudflare
    // login not signed in. Without an answer the page renders its own
    // TypeError instead of the list, which is not a state the app can be in.
    check_prerequisites: {
      allSatisfied: false,
      items: [
        { name: "node", label: "Node.js", installed: true, version: "22.24.0", requiredVersion: "18", satisfied: true, details: "Node.js v22.24.0 is ready", fixable: false },
        { name: "git", label: "Git", installed: true, version: "2.34.1", requiredVersion: "2", satisfied: true, details: "Git detected: git version 2.34.1", fixable: false },
        { name: "wrangler", label: "Wrangler", installed: true, version: "4.176.0", requiredVersion: "3", satisfied: true, details: "Cloudflare Wrangler CLI detected (4.176.0)", fixable: true },
        { name: "cloudflare", label: "Cloudflare account login", installed: false, version: "", requiredVersion: "", satisfied: false, details: "Not signed in to Cloudflare. Install / Fix opens a browser login.", fixable: true }
      ]
    },
    "plugin:window|is_maximized": false
  };

  // The screen under comparison is the Instances one. The page boots with
  // boot("instance-manager"), a route that does not exist, so it lands on an
  // empty view; the sidebar appears only after an async probe. Ask for the
  // Instances view until it takes.
  // Navigate once, then leave it alone: the nav rows carry `transition: all
  // 0.15s`, so navigating repeatedly right up to the screenshot catches a row
  // mid-fade and paints a second item as if it were selected.
  // Which screen to compare is the caller's choice: `?route=configure` renders
  // Configure, and the default stays the Instances one.
  var wanted = params.get("route") || "instances";
  var tries = 0;
  var done = false;
  function showInstances() {
    if (done) return;
    var admin = window.OslerAdmin;
    // A screen outside the sidebar (dashboard, wizard) has no nav row to find, so
    // the sidebar being built at all is what says the router is ready.
    var ready = document.querySelector('[data-route="' + wanted + '"]') || document.querySelector(".nav-item");
    if (admin && admin.navigate && ready) {
      admin.navigate(wanted);
      done = true;
      return;
    }
    if (tries++ < 40) setTimeout(showInstances, 100);
  }
  setTimeout(showInstances, 150);

  var log = [];
  window.addEventListener("error", function (e) { log.push("error: " + e.message); });
  window.addEventListener("unhandledrejection", function (e) {
    log.push("rejection: " + (e.reason && e.reason.message ? e.reason.message : String(e.reason)));
  });
  if (params.get("log") === "1") setTimeout(function () {
    var pre = document.createElement("pre");
    pre.id = "__stub_log";
    var root = document.getElementById("view-root") || document.getElementById("view");
    pre.textContent = JSON.stringify({
      calls: log,
      routes: Array.prototype.map.call(document.querySelectorAll(".nav-item"), function (b) {
        return b.getAttribute("data-route") + (b.classList.contains("active") ? "*" : "");
      }),
      viewRoots: Array.prototype.map.call(document.querySelectorAll("[id]"), function (n) {
        return n.id + ":" + (n.innerHTML || "").length;
      }).filter(function (s) { return /view|content|main/.test(s); })
    });
    document.body.appendChild(pre);
  }, 2500);

  window.__TAURI__ = {
    core: {
      invoke: function (cmd) {
        if (Object.prototype.hasOwnProperty.call(answers, cmd)) {
          return Promise.resolve(answers[cmd]);
        }
        return Promise.resolve(null);
      }
    },
    event: { listen: function () { return Promise.resolve(function () {}); } },
    window: {
      getCurrent: function () {
        return {
          minimize: function () { return Promise.resolve(); },
          toggleMaximize: function () { return Promise.resolve(); },
          close: function () { return Promise.resolve(); }
        };
      }
    }
  };
})();
