# The command line

The app is the normal way to run things. This is the second way, for a script or
a person who is already in a terminal: the same actions, the same GitHub
workflows, the same guards. A command and a button reach the same code, so they
cannot behave differently.

Everything here acts on an instance folder that the app already knows. Run
`osler --help` for the short version.

> Working in a checkout instead — setup, running locally, migrations,
> content publishing, backup/restore, health? That surface is
> `npm run osler -- <command>` (`scripts/osler.mjs`), indexed in
> [agent-operations.md](agent-operations.md). Same name, different job:
> this page starts GitHub workflows from the desktop app; that one runs
> the operation where you stand, dry-run by default.

The command ships inside the desktop app, in the same folder as the window
(`%LOCALAPPDATA%\Programs\Osler Instance Manager` on Windows), and it is not
put on PATH: run it from there, or add the folder yourself if you want it
everywhere. It is a separate executable because the window is built as a GUI
program with no console, so its output would go nowhere when started from a
shell.

## Commands

```
osler deploy --instance <folder> [--live]
osler migrate --instance <folder> --action apply|rollback|restore --database <name> [--bookmark <id>]
osler update --instance <folder> [--upstream owner/name] [--branch <branch>]
osler status --instance <folder> --workflow deploy|migrate|update
```

- `deploy` starts the deploy workflow. Without `--live` it is a dry run, which
  is what the deploy workflow does unless it is told to publish. Publishing
  needs the `--live` word.
- `migrate` starts the migrate workflow. `restore` needs `--bookmark`, the
  bookmark a previous run published; without one the command is refused here
  rather than starting a restore that has nowhere to go.
- `update` starts the update workflow, which merges the upstream into a pull
  request. It never merges by itself.
- `status` reads the newest run of one workflow and changes nothing.

`osler` is the command-line build that ships with the app. The desktop app
accepts the same commands too, but on Windows the app is built as a windowed
program with no console, so a release build of it prints nothing to a shell. In
a terminal, use `osler`.

## Options

| Option | Meaning |
| --- | --- |
| `--instance <folder>` | The instance to act on. Required. |
| `--ref <branch>` | The branch to run from. Default: the instance's own branch, which is what the app uses. |
| `--json` | Print the result as JSON instead of a sentence. |
| `--help` | The usage text. |

## Where the repository comes from

The instance's repository, in order:

1. The instance list the app writes when a repository is linked on the Instances
   page.
2. The folder's own `git remote origin`, when that is a GitHub URL. An instance
   cloned by hand needs no linking.

If neither has one, the command stops and says so. It never guesses a
repository.

## Signing in

The command line uses the same stored GitHub token as the app, project token
first, then the global one. If neither is there it stops and says to sign in
from the app's GitHub view. It never asks for a token in the terminal, so a
token cannot end up in a shell history.

## Exit codes

`0` when the command did what it said, `1` when GitHub or the repository refused
it, `2` when the command line itself was wrong. A refusal always names the
argument that was wrong.

## What each command leaves behind

Every command writes one line to `<instance>/.osler-admin/audit.log` before it
exits, whether it ran or was refused: the time, the command, the instance, the
ref, and either the run number with its address or the first line of the
refusal. The file is line-delimited JSON, created `0600`, and the folder is
already ignored by git, so it stays on the computer that ran the command.

It exists because an agent's account of what it did is not evidence. The line
is. It never holds a credential: the token is not passed into it, and the reply
from GitHub is reduced to the run number and its URL rather than stored whole.
