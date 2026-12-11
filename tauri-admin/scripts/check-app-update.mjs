// Guards the "is there a newer version?" card.
//
// The decision behind it: check and notify, never install. Tauri's in-place
// updater needs a signing keypair whose loss strands every installed copy, so
// this window only reports the version, its date and the release page. This
// check keeps it that way: the card asks the backend, the wording says plainly
// that nothing installs itself, and the updater plugin cannot appear in the
// build without the key work being done on purpose.

const KEYS = [
  "settings.section.about",
  "settings.about.running",
  "settings.about.check",
  "settings.about.checking",
  "settings.about.upToDate",
  "settings.about.available",
  "settings.about.open",
  "settings.about.manual",
  "settings.about.noRelease",
  "settings.about.failed",
];

export function checkAppUpdate({ settingsJs, i18n, libRs, commandsRs, cargoToml, tauriConf }) {
  const problems = [];

  if (!/invoke\("update_check"\)/.test(settingsJs)) {
    problems.push("the About card no longer asks the backend whether a newer version exists");
  }
  if (!/settings\.about\.manual/.test(settingsJs)) {
    problems.push("the About card no longer says that this window does not install updates");
  }
  if (!/href:\s*url/.test(settingsJs) || !/target:\s*"_blank"/.test(settingsJs)) {
    problems.push("the About card no longer offers the release page as a link");
  }

  for (const key of KEYS) {
    const escaped = key.replace(/\./g, "\\.");
    const values = [...i18n.matchAll(new RegExp(`"${escaped}":\\s*"([^"]*)"`, "g"))].map((m) => m[1]);
    if (values.length < 2) {
      problems.push(`${key} is missing a translation: found ${values.length} of 2`);
      continue;
    }
    if (values.some((v) => !v.trim())) problems.push(`${key} has an empty string`);
    if (values[0] === values[1]) problems.push(`${key} is the same in both languages, so one of them was never translated`);
  }

  // The one claim that must never creep in: that the window updates itself.
  const manual = (i18n.match(/"settings\.about\.manual":\s*"([^"]*)"/g) || []).join(" ");
  if (!/does not install/i.test(manual)) {
    problems.push("the English line no longer says the window does not install updates itself");
  }
  if (/installs? (itself|automatically)|updating\.\.\./i.test(i18n)) {
    problems.push("a string claims the app installs its own updates");
  }

  if (!/pub mod app_update;/.test(libRs)) {
    problems.push("the app_update module is gone from the library");
  }
  if (!/pub async fn update_check/.test(commandsRs)) {
    problems.push("the update_check command is gone");
  }
  if (/tauri-plugin-updater/.test(cargoToml)) {
    problems.push("the Tauri updater plugin is in the build: that needs a signing keypair and a public latest.json first");
  }
  if (/"updater"\s*:/.test(tauriConf)) {
    problems.push("tauri.conf.json configures the Tauri updater, which cannot verify anything without a signing key");
  }

  return problems;
}
