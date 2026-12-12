// Guards what a person sees when GitHub cannot be reached.
//
// Every GitHub call used to surface ureq's own text: "GitHub GET failed:
// Network Error: error sending request for url (...)". That is English,
// technical, and impossible to act on - and in an Arabic window it is English
// inside Arabic. A lost connection should read as a lost connection.
//
// The rule this check holds:
//
//   1. The transport failure has one sentence in Rust, and a request that
//      failed for any other reason keeps the detail it had.
//   2. The views that dispatch or read runs translate that sentence, so both
//      languages say it, instead of printing whatever arrived.
//   3. The words exist in both languages and are not the same in both.

export function checkNetworkErrors({ githubRs, mainJs, deployJs, migrationsJs, i18n }) {
  const problems = [];

  if (!/const NETWORK_ERROR: &str = "Could not reach GitHub/.test(githubRs)) {
    problems.push("github.rs no longer has one sentence for 'GitHub could not be reached'");
  }
  if (!/ureq::Error::Transport\(_\) => NETWORK_ERROR/.test(githubRs)) {
    problems.push("a transport failure no longer maps to that sentence");
  }
  if (!/ureq::Error::Status\(_, _\) => format!/.test(githubRs)) {
    problems.push("a status failure no longer keeps its detail");
  }
  // Every request helper goes through the mapper; a new one that formats the
  // error itself would leak ureq's text again.
  const rawFormats = [...githubRs.matchAll(/format!\("GitHub (GET|POST|PUT|PATCH) failed: \{\}", e\)/g)];
  if (rawFormats.length) {
    problems.push(`${rawFormats.length} request helper(s) still format ureq's own error text`);
  }

  if (!/errorText\(error\)/.test(mainJs)) {
    problems.push("helpers.errorText is gone from main.js");
  }
  if (!/Could not reach GitHub/.test(mainJs)) {
    problems.push("helpers.errorText no longer recognises the unreachable sentence");
  }
  for (const [name, body] of [["deploy.js", deployJs], ["migrations.js", migrationsJs]]) {
    if (!/errorText\(e\)/.test(body)) {
      problems.push(`${name} shows backend errors without translating them`);
    }
    if (/msg: String\(e\)/.test(body)) {
      problems.push(`${name} still prints a raw backend error somewhere`);
    }
  }

  if (!/GitHub refused to start the workflow/.test(githubRs)) {
    problems.push("github.rs no longer explains a refused workflow dispatch");
  }
  if (!/Actions write and Contents read/.test(githubRs)) {
    problems.push("the refusal no longer says which permission to check");
  }
  if (!/GitHub refused to start the workflow/.test(mainJs)) {
    problems.push("helpers.errorText no longer recognises the refused-workflow sentence");
  }

  for (const key of [
    "error.githubUnreachable",
    "error.githubNotSignedIn",
    "error.githubWorkflowRefused",
    "error.githubSettingsRefused",
  ]) {
    const escaped = key.replace(/\./g, "\\.");
    const values = [...i18n.matchAll(new RegExp(`"${escaped}":\\s*"([^"]*)"`, "g"))].map((m) => m[1]);
    if (values.length < 2) {
      problems.push(`${key} is missing a translation: found ${values.length} of 2`);
      continue;
    }
    if (values.some((v) => !v.trim())) problems.push(`${key} has an empty string`);
    if (values[0] === values[1]) problems.push(`${key} is the same in both languages, so one of them was never translated`);
  }

  return problems;
}
