// Guards one version number across the three places that carry it.
//
// A release tag is cut from the manifest, but the window's About panel and the
// installers read tauri.conf.json, and cargo records the crate version in the
// lock file. When the three drift, a download says one version and the app it
// installs says another, and the person holding it cannot tell which build he
// has. The check is that all three agree, and that the version looks like a
// release the tag can name.

export function checkVersionParity({ tauriConf, cargoToml, cargoLock }) {
  const problems = [];

  const confVersion = (tauriConf.match(/"version"\s*:\s*"([^"]+)"/) || [])[1];
  const cargoVersion = (cargoToml.match(/^version\s*=\s*"([^"]+)"/m) || [])[1];
  const lockBlock = (cargoLock.match(/name\s*=\s*"osler-admin"\s*\nversion\s*=\s*"([^"]+)"/) || [])[1];

  if (!confVersion) {
    problems.push("tauri.conf.json has no version");
  }
  if (!cargoVersion) {
    problems.push("Cargo.toml has no version");
  }
  if (!lockBlock) {
    problems.push("Cargo.lock has no entry for the osler-admin crate");
  }

  if (confVersion && cargoVersion && confVersion !== cargoVersion) {
    problems.push(
      `tauri.conf.json says ${confVersion} and Cargo.toml says ${cargoVersion}; the installer and the app would disagree`
    );
  }
  if (cargoVersion && lockBlock && cargoVersion !== lockBlock) {
    problems.push(
      `Cargo.toml says ${cargoVersion} and Cargo.lock says ${lockBlock}; run cargo update -p osler-admin`
    );
  }
  if (confVersion && !/^\d+\.\d+\.\d+$/.test(confVersion)) {
    problems.push(`the version ${confVersion} is not plain major.minor.patch, so admin-v${confVersion} would be a strange tag`);
  }

  return problems;
}
