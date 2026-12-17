// examples/plan.rs — ask GitHub what an update would do to one folder.
//
//   cargo run -p osler-core --example plan -- /path/to/instance [owner/repo] [branch]
//
// The same `build_plan` the screens call, printed instead of drawn, so the
// updater can be exercised against a real instance without a window.

fn main() {
    let mut args = std::env::args().skip(1);
    let Some(path) = args.next() else {
        eprintln!("usage: plan <instance-path> [owner/repo] [branch]");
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
    println!("repo            {}", plan.repo);
    println!("branch          {}", plan.branch);
    println!("latest commit   {}", plan.latest_commit);
    println!("latest message  {}", plan.latest_message);
    println!(
        "instance commit {}",
        plan.instance_commit.as_deref().unwrap_or("(none)")
    );
    println!("state           {}", osler_core::core_sync::plan_state(&plan));
    println!(
        "changed {}  added {}",
        plan.changed_count, plan.added_count
    );
    println!("can update      {}", plan.can_update);
    if let Some(blocker) = &plan.blocker {
        println!("blocker         {}", blocker);
    }
    for change in plan.changed.iter().take(10) {
        println!("  {:<8} {}", change.status, change.path);
    }
    if plan.changed.len() > 10 {
        println!("  ... {} more", plan.changed.len() - 10);
    }
}
