// check-deploy-order.mjs — the Deploy view must lead with the guarded GitHub
// path, and everything that runs on this computer must sit behind one closed
// disclosure.
//
// The order is the safety property: the first thing a person can press should
// not need Node, npm or a Cloudflare sign-in on the machine, and the local
// commands should take a deliberate click to open. That is easy to undo by
// moving one appendChild, so it is checked here instead of being remembered.

export function checkDeployOrder(source) {
  const problems = [];
  const at = (needle) => source.indexOf(needle);

  const actions = at('wrap.appendChild(actionsCard())');
  const setup = at('wrap.appendChild(setupCard())');
  const local = at('wrap.appendChild(localSection)');

  if (actions < 0) problems.push("the Actions card is never added to the page");
  if (setup < 0) problems.push("the setup card is never added to the page");
  if (local < 0) problems.push("the run-on-this-computer section is never added to the page");
  if (actions >= 0 && setup >= 0 && setup < actions) {
    problems.push("the setup card is placed above the Actions card");
  }
  if (setup >= 0 && local >= 0 && local < setup) {
    problems.push("the run-on-this-computer section is placed above the setup card");
  }
  if (source.includes("wrap.appendChild(panel)")) {
    problems.push("the quick-deploy panel is added to the page instead of the disclosure");
  }
  if (source.includes("wrap.appendChild(cliCard)")) {
    problems.push("the local command card is added to the page instead of the disclosure");
  }
  if (!source.includes("localSection.appendChild(panel)")) {
    problems.push("the quick-deploy panel is not inside the disclosure");
  }
  if (!source.includes("localSection.appendChild(cliCard)")) {
    problems.push("the local command card is not inside the disclosure");
  }
  if (!/const localSection = el\("details"/.test(source)) {
    problems.push("the local section is not a details element, so it cannot be closed by default");
  }
  if (!source.includes('el("summary"')) {
    problems.push("the disclosure has no summary line to open it with");
  }
  return problems;
}
