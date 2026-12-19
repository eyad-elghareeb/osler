# Osler Instance Manager 0.6.0

The desktop app that manages Osler instances, built in Rust with no webview. It
installs for the current user, with no administrator prompt: run
`osler-native-0.6.0-windows-x64-setup.exe`, and the app and its `osler` command
land in `%LOCALAPPDATA%\Programs\Osler Instance Manager`.

## Before you install

This installer is not code-signed, so Windows SmartScreen may warn the first
time it runs: choose **More info**, then **Run anyway**.

If an older Osler admin app is still installed on this account, uninstall it
first from **Settings > Apps**, then run this setup. The setup refuses to
install beside it rather than leaving two windows that disagree about the same
instances. Uninstalling the old app does not touch your instances: the list it
kept in `%APPDATA%\com.osler.admin\instances.json` is read by this app as it is.

## What it does

Instances, the instance generator, the updater, Cloud services, Migrations, Run
& Publish, the admin console, prerequisites, and the `osler` command line
(`deploy`, `migrate`, `update`, `status`), with the same subcommands, output and
exit codes as before.

## What it refuses on purpose

The Migrations controls that would change a live database - Apply, Put back, the
cloud prune, the restore rehearsal - refuse in 0.6.0, and each row says what is
missing. Nothing has been proven against a real database yet, so the app will
not pretend otherwise. Reading a database's status and saving a restore point
work.

The app draws through OpenGL. On a machine that cannot give it an OpenGL 2.0
context - a Remote Desktop session, for example - it will not open.
