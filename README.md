# Marimo for Orca

An [Orca](https://github.com/stablyai/orca) plugin that finds [marimo](https://marimo.io) notebooks, opens them in an Orca browser tab, and manages the [uv](https://docs.astral.sh/uv/) environments they run in. It does not depend on any project: it never reads or writes a project's `pyproject.toml`, and it uses a project's `.venv` only after you pick it.

- Plugin id `marimo-notebooks`, version `0.2.0`, Orca `>=1.4.259`.
- Runs as a trusted Node worker plus a sidebar panel and a small `.py` editor view.
- Platforms: macOS (tested), Linux (should work, untested). Windows is not supported.
- License: [MIT](LICENSE).

## Install

You need Orca `1.4.259` or newer and [uv](https://docs.astral.sh/uv/getting-started/installation/) on your PATH.

```sh
orca plugin install mberetvas/orca-marimo
```

The plugin runs code on your machine, so Orca first stops with `approval_required` and lists the access it asks for (see "Access it asks for" below). Read that list, then run the exact command Orca prints, which ends in `--approve <fingerprint>`. Without a version Orca installs the newest `vX.Y.Z` tag; add `@v0.1.0` to pin one. Update with `orca plugin update`, remove with `orca plugin uninstall`.

Then open the **Marimo** panel in Orca's sidebar. The first time, the Envs tab opens "Create env" so you can make a uv environment with marimo in it.

## What you get

**Sidebar panel "Marimo"**, four tabs:

| Tab | Does |
|---|---|
| Notebooks | Lists marimo notebooks (virtualenv folders and `site-packages` are not searched). The Source select picks "This project" (the focused workspace only, the default, and it follows the focused workspace), "All projects", "Library" (the plugin library) or "All". With no focused workspace, "This project" shows "No focused project". Select one and press Open; the "Open in" select next to it picks an Orca tab (default) or the system browser. A notebook whose inline packages need a review shows them with an Open anyway button (see "How a notebook is opened"). Creates, copies and registers library notebooks. |
| Running | Shows marimo servers that are running. For servers the plugin started: reopen (with the same "Open in" select) or stop. Stop closes a server's terminal only while marimo is still running in it; otherwise it only clears the row. Servers started elsewhere are shown but cannot be opened (the token is unknown). "Pair with agent" starts Claude Code, Codex, OpenCode or Antigravity beside a server the plugin started (see "Pairing with an agent"). |
| Envs | Lists uv environments, creates new ones, registers an existing venv, picks the env for the focused project, and the per-env "Allow changes" switch. Each env the plugin created has Remove (a plan that deletes its folder, run after Confirm) while its folder can be removed; each other env, and a plugin env whose folder is missing or outside the env folder, has Forget (after a confirm step, the plugin drops it and the folder stays). See "Removing an env" below. Below the env list, a checklist for the project's env (the default env when none is picked): uv, the marimo CLI and library, the Orca CLI, and the marimo skills (found in `~/.claude/skills`, in a claude.ai sync under `~/.claude/skills/synced/*`, in an installed plugin under `~/.claude/plugins/cache/*/*/*/skills`, or in the focused workspace's `.claude/skills`; the row says which). Each row has a fix hint, and Recheck runs it again. When the focused workspace has its own `.venv` with marimo, "Use .venv" registers it (locked) and picks it for that workspace only; the Notebooks tab offers it too while the default env would be used. |
| Packages | Scans the selected notebook for imports the env lacks and installs them. A folder beside the notebook counts as local code only if it holds importable files, and imports under `if TYPE_CHECKING:` are marked optional. Also: installed packages, add by name, install from a requirements file, outdated versions with Update, Update all and Undo last update, `uv pip check`, and optional extras (`marimo[sql]` and so on) as full, partial or empty chips. While a scan is picking the env, the env sections wait for it before acting. While a plan is being prepared, the plan buttons are off. "Install all" puts every required missing import in one plan; optional ones are left out. |

**New marimo notebook** in Orca's new-file menu makes an untitled `.py` file with one empty cell in the workspace. Save it, then open it from the panel.

**Marimo: Open last notebook** (command palette, `Mod+Alt+Shift+M`) opens the notebook you opened last, in its own workspace. Orca gives a command no file, so it cannot open "this file". It never accepts an inline dependency review for you: it says to open that notebook from the panel.

**`.py` editor view "Marimo"** (`marimo-badge`, offered as an option, never the default). It reads the file text only and shows "Marimo notebook detected" with an Open button. Orca gives a custom editor the text and not the path, so the worker matches the notebook by its text.

### How a notebook is opened

If this plugin already runs, or is still starting, a server for the same notebook file, Open shows a tab on that server instead of starting a second one. So after a slow first (sandbox) start that reports no URL in 30 s, wait for the terminal to finish and press Open again. A server keeps the env it started with: after changing a notebook's env, stop the server and open again (until then the panel shows a warning).

1. The env is chosen per notebook, in order: the notebook's own `# /// script` block (launched with `--sandbox uv`), then the `.venv` you picked for the workspace, then the env you picked for the project, then the plugin's default env (with a "marimo only" warning and an Install button). A new sandbox start is refused (`inline_deps_review`) when the inline block takes packages from outside the default index (URL, VCS or path requirements, `[tool.uv]` sources or index settings, or anything the plugin cannot read), until you confirm with Open anyway in the panel. The confirmation covers that one open and is not remembered. A sandbox start runs with `UV_NO_CONFIG=1`, so uv config files (the workspace's, and your own such as `~/.config/uv/uv.toml`) do not choose the package index; the notebook's own `[tool.uv]` still counts. The `.py` badge view shows the message and cannot confirm.
2. The worker starts `marimo edit --headless --watch --port <p> --token-password-file <file> <notebook>` in a visible Orca terminal (watch mode reloads the notebook when you edit the `.py` file externally). Free ports are searched from 2718.
3. It reads the `URL:` line marimo prints, then shows it where "Open in" says. Plugin storage and request results hold the server address without the token; the token is read from its file when a tab or browser is opened. With "Orca tab" (the default) it runs `orca tab create --url <url>` against the workspace, so the token is visible in that command's process arguments ("System browser" avoids that). If the `orca` binary is not found, the same command runs in an Orca terminal instead, reading the token from its file (`"$(cat <file>)"`) so it never lands in the shell history. Opening can take about 30 s on a cold start, so the tab command has a 60 s timeout. The panel waits up to 120 s (Orca's maximum) for the whole open.

"Open in" is stored in the plugin's storage under `openIn` (`orca` or `system`), so Open, the reuse of a running server, Reopen on the Running tab and the `.py` badge view all follow it. With "System browser" the worker writes `~/.orca-marimo/run/<port>.open.html` (mode `0600`, a redirect to the server URL), runs `/usr/bin/open` (macOS) or `xdg-open` (Linux) on that file, and deletes it after about 30 s, when the server stops, when the Running tab finds the server gone, or at worker start (any leftover `*.open.html` is swept). The token is then in no command line and no terminal text; the file is the only place it is written besides the `0600` token file. Other systems get the error `unsupported_platform`, before marimo is started. The URL must be http on `localhost` or `127.0.0.1` at the port the plugin chose.

### Pairing with an agent

"Pair with agent" checks that the env's marimo has `marimo pair execute`, then starts the chosen agent in the notebook's workspace. Its prompt holds the server address and the path of the token file, never the token. The agent can read that file (it runs as you) and can run any code in the notebook's kernel. The prompt asks it to summarise the notebook first and change nothing until you ask; that is a request to the agent, not a technical limit. The notebook must be open in a tab, because marimo has no session before that. Stop the server to end the access.

## Access it asks for

Approval lists these six capabilities. `orca plugin inspect . --json` prints the same list. The worker is also `trusted-worker`: it runs Node with your user's access to the machine.

| Capability | Why |
|---|---|
| `workspace:read` | List workspaces and their paths, to scan for notebooks and pick the tab target; see whether the terminal of a running command still exists. |
| `terminal:send` | Open terminals and type the marimo and uv commands into them. Every mutating command runs in a visible terminal. |
| `terminal:read` | Read marimo's startup output to get the URL. |
| `storage:own` | Remember started servers, the per-project and per-workspace env, the last opened notebook, how the last commands ended, "Allow changes" flags, undo snapshots. |
| `settings:own` | Read the two plugin settings below. |
| `agent:launch` | Start the agent you choose when you press "Pair with agent". |

## Where things live

| What | Default | Change |
|---|---|---|
| Notebook library | `~/Orca Marimo/notebooks` | Setting `libraryPath` |
| uv environments (the default one is `default`) | `~/.orca-marimo/envs` | Setting `envRoot` (an absolute path or `~/...`) |
| Server tokens, one file per run, mode `0600`; and the short-lived `<port>.open.html` redirect of "System browser" | `~/.orca-marimo/run` | fixed |
| How a confirmed command ended, one small file per command, deleted once read | `~/.orca-marimo/results` | fixed |
| Empty working folder for silent uv calls (refused if anything is put in it) | `~/.orca-marimo/empty` | fixed |
| Requirement files of "Undo last update" plans (the snapshots themselves are in plugin storage; an upgrade or a pin takes one, the last two are kept, and Undo restores the newest one that differs from the env, so a failed update does not cost the previous undo point) | `~/.orca-marimo/snapshots` | fixed |

The library is not a project. The panel creates new notebooks there, never in a project; Orca's own new-file menu ("New marimo notebook") creates them in the workspace. "Copy to library" and "Copy to project" only copy, refuse to overwrite and ask first. A copy out of a project loses relative data paths and local imports, so the dialog warns about it.

## Safety rules

**Lock rule.** An env the plugin did not create (a project `.venv`, a registered folder, a uv tool) is locked: Install, Update and Uninstall stay off until you switch on "Allow changes" for that env. The lock is checked twice, when a plan is built and again when it runs, so a stale panel cannot change a locked env. Envs the plugin created are not locked.

**Show first, run after Confirm.** Every command that changes something (create env, remove env, install, upgrade, uninstall, `uv add --script`, copy, `git init`, `orca repo add`) is shown as an exact plan with a Confirm and a Cancel. Only Confirm runs it. Commands run in a visible terminal of the focused workspace, which must be a local one; a copy is done by the plugin itself (in the worker, after Confirm). `uv add --script` edits the notebook file itself, so it asks each time; it also resolves what the notebook already asks for, so the plan lists entries from outside the default index.

**No build before Confirm.** Previews and updates run uv with `--no-build`, because reading a source-only package's metadata runs its build code. "Add by name" then says there is no preview and still offers Install; an update leaves source-only releases out, and "Pin to version" installs one. Install itself may build after Confirm, also when the preview showed an older ready-made release.

**Names a terminal would act on.** Commands are typed into your shell, where a control character in a file or folder name (a line break, Ctrl-U) works as a key even inside quotes. The plugin refuses such a command and says to rename the file.

**Results.** Orca does not tell a plugin when a command ends. So the command typed in the terminal is the shown one plus `echo done` / `echo failed` after its steps, written to a file in `~/.orca-marimo/results`. The panel waits for that file, says how the command ended and refreshes itself. Interrupting with Ctrl-C writes nothing: press "Stop waiting", or close the terminal.

**Removing an env.** Remove (an env the plugin created) shows the plan `rm -rf -- '<path>'` with the warning "Deletes <path> and everything installed in it. This cannot be undone."; Confirm runs it in a visible terminal. Forget runs no command and never touches the folder. It is for any env the plugin did not create, and for a plugin env that can no longer be removed (its folder is missing, is outside the current `envRoot` folder, is a symlink or is not a venv), so no env stays as a dead row; a plugin env that can be removed is refused with `not_owned` ("Remove it instead"). `envs.list` marks each env `removable`, which the panel uses to show Remove or Forget. Either way, once it is done (for Remove: once the terminal opened) the plugin drops the env record, every project's choice of that env, its undo snapshot and its undo files (`~/.orca-marimo/snapshots/<env id>-<time>.txt`, never another env's). Removing `default` lists it again as the not-yet-created default. Remove is refused with `invalid_path` unless the path itself is not a symlink (so "Deletes <path>" is literally true), the folder, every parent symlink followed, is strictly inside the `envRoot` folder (never that folder itself) and holds `pyvenv.cfg` or `bin/python`, and the record still has the path the plan names. Both are refused with `env_in_use` while a server the plugin started with that env runs; a server started before its env was recorded counts when its live server (stored port and token file) runs a program under `<env path>/bin/`. If `ps` or `lsof` cannot run, both are refused with `runtime_check_failed` rather than guessing. These checks run when the plan is made and again when it runs. Creating an env again over its own folder is refused with `env_in_use` in the same way, and it clears that env's "Undo last update" point.

**uv isolation.** The plugin runs uv with `--no-project --no-config` (and `--no-config` on `pip` and `add`, and `UV_NO_CONFIG=1` for a sandbox start). Silent read-only uv calls run from an empty plugin folder; commands in a terminal run in the workspace, but `--no-project --no-config` keep its files out. A focused project's `pyproject.toml`, `uv.toml` or `.python-version` cannot change what the plugin builds.

**Tokens.** Each server gets a random token in a `0600` file under `~/.orca-marimo/run`, created fresh each start. The plugin addresses its servers as `127.0.0.1` and uses a port only when 127.0.0.1, ::1, 0.0.0.0 and :: are all free. Plugin storage and request results do not hold it (see "How a notebook is opened" for where it shows up). The plugin never builds a URL for a server whose token it does not know, and a server counts as its own only while its command line carries that token file. Token files of servers that are gone are deleted.

## Contributing

Issues and pull requests are welcome at [mberetvas/orca-marimo](https://github.com/mberetvas/orca-marimo). Please run the checks below before you open a PR, and keep new handler code covered by tests against the fake `Runner` and `Fs`.

Needs Orca (CLI `orca` on PATH, or at `Orca.app/Contents/Resources/bin/orca`), Node as shipped with Orca, `uv`, and `npx`.

```sh
orca plugin types .                                   # first: writes .orca/types, which tsc needs
npx -p typescript tsc -p .                            # type check
orca plugin validate . --json                         # manifest
orca plugin test . --json > /tmp/marimo-test.txt      # unit tests; redirect to a file, piping can hang
uv run --no-project --python 3.12 python -m unittest discover -s python/tests
orca plugin check . --json > /tmp/marimo-check.json   # renders the panel once per scenario
orca plugin inspect . --json                          # the access list
```

Expected: `orca plugin test` ends with `fail 0`; the Python run ends with `OK`; `check` reports no `issues` for any scenario in `src/panel.check.ts`.

CI (`.github/workflows/ci.yml`) runs all of these on every push and pull request: the Python tests, and the Orca checks with the CLI taken from Orca's Linux release package (no app is started).

Layout:

| Path | Holds |
|---|---|
| `orca-plugin.json` | Manifest: panel, editor, new-file type, command, settings, capabilities |
| `src/panel.tsx`, `src/panel/` | The panel and one file per tab (the checklist, `status.tsx`, is a section of the Envs tab) |
| `src/panel.check.ts` | The `defineCheck` scenarios used by `orca plugin check` |
| `src/worker.ts`, `src/handlers/`, `src/worker/` | The worker, one handler per request, and the `Runner` / `Fs` seams |
| `src/core/` | Pure logic: launch command, env choice, upgrade-conflict check, import scan, import-to-package aliases, library |
| `src/protocol.ts` | The panel and worker request types |
| `editor/` | The `.py` badge view |
| `templates/` | The file Orca's "New marimo notebook" starts from |
| `python/` | Stdlib-only scripts run with the env's own Python: import scan, extras, constraints |
| `test/fixtures/` | Real captured output from marimo, uv, `ps`, `lsof` and `orca ports` |
| `.github/workflows/ci.yml` | CI: Python tests and the Orca checks |

Handlers are tested against fake `Runner` and `Fs` objects (`src/worker/fake-deps.ts`), so no test touches the machine.

## Known limits

- Loading the plugin into Orca (`orca plugin dev load`) needs your approval of the access list above; nothing runs before that.
- Extras counts are approximate: they match dependency names and ignore some environment markers. Check with a dry run before relying on a partial count.
- A running marimo server keeps its old packages. Restart it after an install or update.
- Updating marimo can make it rewrite a notebook next time it is saved. The Packages tab lists notebooks whose recorded version is older than the env's.
- Folder workspaces as an `orca tab create` target are untested. The worker tries `folder:<id>` and retries with `active` on a fast error (not after a timeout).

## License and credits

[MIT](LICENSE) © 2026 Maxime Beretvas.

This plugin is not affiliated with or endorsed by the marimo, uv or Orca projects. It runs [marimo](https://github.com/marimo-team/marimo), [uv](https://github.com/astral-sh/uv) and [Orca](https://github.com/stablyai/orca) as separate tools that you install yourself, under their own licenses; it ships none of their code.
