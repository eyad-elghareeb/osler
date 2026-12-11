// Guards the wiring of the Instances badge.
//
// The whole point of "check on launch" is that nobody presses anything, and
// that property lives across three files: the module has to be loaded, boot has
// to start it, and the Instances list has to draw the answer and redraw when it
// lands. Each is one deleted line away from a badge that only appears if the
// owner opens the list at exactly the right moment, and no Rust test can see it.

export function checkUpstreamBadge({ mainJs, indexHtml, instancesJs }) {
  const problems = [];

  const bootStart = mainJs.indexOf("function boot(");
  const boot = bootStart >= 0 ? mainJs.slice(bootStart) : "";
  if (!/OslerAdminUpstream\.start\(\)/.test(boot)) {
    problems.push("boot never starts the upstream check, so the badge waits for the list");
  }

  if (!/<script src="upstream\.js"><\/script>/.test(indexHtml)) {
    problems.push("index.html does not load upstream.js");
  }

  if (!/OslerAdminUpstream\.stateFor\(/.test(instancesJs)) {
    problems.push("the Instances list never asks for a badge");
  }

  if (!/OslerAdminUpstream\.subscribe\(/.test(instancesJs)) {
    problems.push("the Instances list does not redraw when the answer lands");
  }

  return problems;
}
