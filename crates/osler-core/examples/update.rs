// examples/update.rs — plan an update for one folder and apply it.
//
//   cargo run -p osler-core --example update -- /path/to/instance [owner/repo] [branch]
//
// The same `build_plan` + `apply_plan` the screen calls, printed instead of
// drawn. Refuses to write when the plan carries a blocker, which is the rule the
// screen also follows.

fn main() {
    let mut args = std::env::args().skip(1);
    let Some(path) = args.next() else {
        eprintln!("usage: update <instance-path> [owner/repo] [branch]");
        std::process::exit(2);
    };
    let repo = args
        .next()
        .unwrap_or_else(|| osler_core::core_sync::DEFAULT_REPO.to_string());
    let branch = args
        .next()
        .unwrap_or_else(|| osler_core::core_sync::DEFAULT_BRANCH.to_string());
    let root = std::path::PathBuf::from(path);

    let plan = osler_core::core_sync::build_plan(&root, &repo, &branch);
    println!(
        "plan: state={} changed={} added={}",
        osler_core::core_sync::plan_state(&plan),
        plan.changed_count,
        plan.added_count
    );
    if let Some(blocker) = &plan.blocker {
        println!("refused: {}", blocker);
        std::process::exit(3);
    }
    for change in plan.changed.iter().take(10) {
        println!("  {:<8} {}", change.status, change.path);
    }

    let mut progress = |index: usize, total: usize, path: &str| {
        println!("  [{}/{}] {}", index + 1, total, path);
    };
    match osler_core::core_sync::apply_plan(&root, &plan, &mut progress) {
        Ok(report) => {
            println!(
                "result: success={} updated={} added={} failed={} marker={}",
                report.success, report.updated, report.added, report.failed, report.marker_written
            );
            for failure in &report.failures {
                println!("  failure: {}", failure);
            }
            println!("backup: {}", report.backup_dir);
            println!("commit: {}", report.commit);
            if !report.success {
                std::process::exit(1);
            }
        }
        Err(error) => {
            println!("error: {}", error);
            std::process::exit(1);
        }
    }
}
