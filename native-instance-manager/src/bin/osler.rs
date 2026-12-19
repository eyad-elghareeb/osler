// osler.rs — the command-line binary.
//
// The desktop app is built as a Windows GUI program, which has no console: its
// output goes nowhere when it is started from a shell in a release build. This
// binary is the same program built as a console program, so `osler --help` and
// `osler status …` write where a shell can read them. It shares the whole
// command-line implementation with the app (cli.rs parses, cli_run.rs acts), so
// there is one behaviour, not two.
//
// It opens no window and starts no web view: it parses, acts, prints and exits.

// The run logic is the app's own module, shared rather than copied: this
// binary includes the same file the window compiles.
#[path = "../cli_run.rs"]
mod cli_run;

fn main() {
    let args = cli_run::arguments();
    if args.is_empty() {
        // A shell asking for nothing gets the usage text, not a window.
        println!("{}", osler_core::cli::USAGE);
        std::process::exit(0);
    }
    std::process::exit(cli_run::main_entry(args));
}
