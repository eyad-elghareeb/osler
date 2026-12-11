// Guards the cloud-copy card.
//
// Three things here can silently destroy something: pruning without showing
// what will go, the app creating a bucket on the owner's account (R2 has to be
// switched on and paid for by him), and a card that looks configured when no
// bucket is set. Each is one line away, so each is checked.

export function checkCloudBackups({ migrationsJs, i18nJs, r2Rs }) {
  const problems = [];

  const confirmed = /window\.confirm\(t\("migrations\.cloudPruneConfirm"[\s\S]{0,400}r2_backup_prune/.test(migrationsJs);
  if (!confirmed) {
    problems.push("a prune runs without first showing how many copies will go and how many stay");
  }
  if (!/migrations\.cloudNone/.test(migrationsJs)) {
    problems.push("the card does not say what happens when no bucket is set");
  }
  if (/r2 bucket create|r2_bucket_create/.test(r2Rs)) {
    problems.push("the backend creates a bucket on the owner's account");
  }
  for (const key of ["migrations.cloudTitle", "migrations.cloudNone"]) {
    const hits = (i18nJs.match(new RegExp('"' + key.replace(/\./g, '\\.') + '"', "g")) || []).length;
    if (hits < 2) problems.push(`the cloud card is missing ${key} in one language`);
  }
  return problems;
}
