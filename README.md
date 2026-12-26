# Lookout

Lookout is a Windows terminal app meant to replace Windows Terminal. It is built for long sessions with many panes: tabs live in a vertical sidebar, panes split freely, shells survive UI reloads, and the app understands what your shell is doing (current folder, running command, exit codes) through shell integration.

## Highlights

- **Tabs and panes:** a vertical tab rail with a live layout glyph per tab, n-ary splits with draggable dividers, zoom, broadcast input, drag panes between tabs, and tear a tab off into its own window.
- **Real shells, quickly:** PowerShell 7, Windows PowerShell, cmd, Git Bash, WSL distros, Visual Studio developer shells and SSH hosts are detected automatically. On first launch your Windows Terminal profiles, fonts, color schemes and keybindings are imported.
- **Shell integration** for pwsh, Windows PowerShell, cmd and Git Bash:
  - the live working directory, so new splits and tabs open where you are
  - command marks and exit codes in the gutter and on the scrollbar
  - a sticky command header while scrolled back, Ctrl+↑/↓ to jump between commands, and "copy last command output"
  - notifications when long commands finish
- **Keyboard fidelity:**
  - win32-input-mode, the same keyboard protocol as Windows Terminal, so PSReadLine gets Ctrl+Space, Ctrl+Backspace, Shift+Enter and friends
  - AltGr layouts (`@ { [ ] } \ $ €` on Nordic keyboards) are never swallowed by shortcuts
- **Reliability:**
  - shells run in a separate pty host process with VS Code-style flow control
  - a renderer reload or crash reattaches to running shells
  - closing a pane kills its whole process tree
  - session and scrollback restore on restart
  - atomic settings and state writes with backups
- **Details:**
  - find with regex, case and whole-word options
  - clickable URLs, OSC 8 hyperlinks and `file:line:col` links that open VS Code
  - right-click copy/paste, warnings before multi-line or large pastes, trimmed copies
  - bell, taskbar progress (OSC 9;4), OSC 9/777 notifications, OSC 52 clipboard writes, SIXEL images
- **Themes:** light, or one of four dark themes, from darkest to lightest: Night, Dusk, Slate (cool) and Ash (warm). Pick one in Settings → Appearance, or set `"darkTheme"` in settings.json. The terminal colors follow the theme unless you picked another color scheme.
- **Windows integration:**
  - a drop-down (quake) terminal on Win+\`
  - the tray icon keeps Lookout warm for instant windows
  - new tabs and panes read the system and user environment fresh, like Windows Terminal, so PATH changes from an install show up without quitting Lookout. **Restart pane** (command palette or the pane's context menu) relaunches an open shell in the same folder with the new environment.
  - a `lookout` CLI
  - "Open in Lookout" in Explorer
  - optional default-terminal handoff, so console windows from other apps open as Lookout tabs
  - a separate, clearly marked administrator window. Right-click a workspace or open a profile's settings and choose **Run as administrator**: it then always opens there, after a UAC prompt. The administrator window shares your settings, profiles and theme.

## Keyboard

| Action | Keys |
| --- | --- |
| Command palette | Ctrl+Shift+P |
| New tab / profile menu | Ctrl+Shift+T / Ctrl+Shift+Space |
| New tab with profile N | Ctrl+Shift+1…9 |
| Split right / down / duplicate | Alt+Shift+Plus / Alt+Shift+Minus / Alt+Shift+D |
| Move focus / resize pane | Alt+Arrows / Alt+Shift+Arrows |
| Zoom pane | Ctrl+Shift+Z |
| Close pane | Ctrl+Shift+W |
| Next / previous tab, tab N | Ctrl+Tab / Ctrl+Shift+Tab, Ctrl+1…9 |
| Reopen closed tab | Ctrl+Shift+R |
| Find | Ctrl+Shift+F |
| Copy / paste | Ctrl+C (with a selection) / Ctrl+V, Ctrl+Shift+C / Ctrl+Shift+V |
| Previous / next command | Ctrl+↑ / Ctrl+↓ |
| Font size | Ctrl+Plus / Ctrl+Minus / Ctrl+0 |
| Settings | Ctrl+, |
| Toggle sidebar | Ctrl+Shift+B |
| Drop-down terminal (global) | Win+\` |

Every shortcut can be changed under Settings → Keyboard or in `settings.json`.

Find searches as you type. Above 5,000 terminal rows it waits for a 40 ms pause and shows an ellipsis while the search is pending. Enter and Shift+Enter search immediately. Highlighting is limited to 2,000 matches.

## Pasting

Single-line pastes wait for you to press Enter by default: trailing line breaks are removed so a copied command does not run immediately. To keep those line breaks, turn on **Settings → Terminal → Clipboard → Auto-submit single-line paste**, or set `terminal.autoSubmitSingleLinePaste` to `true` in `settings.json`.

Multi-line pastes keep their line breaks and follow the existing **Warn on multi-line paste** setting. The new setting defaults to off for existing installations as well.

## Command line

Turn on **Settings → Integrations → `lookout` command on PATH**, then:

```powershell
lookout .                                   # new tab in the current folder
lookout -d C:\src\api                       # new tab in a folder
lookout new-tab -p "Ubuntu" ; split-pane -V -p pwsh
lookout -w new                              # new window
lookout open "api"                          # open a saved workspace
```

The grammar follows Windows Terminal's `wt`.

## Files

Everything lives in `%APPDATA%\Lookout`:

- `settings.json`: preferences, profiles, color schemes, keybindings and snippets. It is user-editable and reloaded live.
- `state.json`: windows, tabs, layouts, workspaces and recent folders.
- `buffers\`: scrollback saved for session restore.

The administrator window keeps its own `state.json` and `buffers\` in `%APPDATA%\Lookout-Admin`, but uses the same `settings.json`. Workspaces marked "Run as administrator" are copied into it whenever they're opened. A copy edited in the administrator window is kept until the original changes.

Settings edits are saved immediately or after a short typing delay. Normal and administrator instances take turns writing the shared file. If Lookout detects a change from another window or an external editor, it rebuilds the pending edit against the latest revision. Revisions are local to the running app and never added to the JSON file. A save normally rotates the previous valid file to `.bak`. If disk space runs low, Lookout prioritizes saving the primary file. Closing the last window or quitting allows up to 750 ms for pending Settings writes before using the last committed restore settings. A broken file is set aside with a `.corrupt-<timestamp>` suffix during recovery.

An early refresh in Settings → Profiles takes the place of the scheduled startup scan. Windows that refresh together share the same scan. Lookout keeps existing profiles visible when their detection check times out or fails. A later refresh checks again.

With more than 128 entries, the Profiles list and context menus render the visible rows and nearby items, keeping keyboard targets mounted. When Electron reports accessibility support, Lookout renders the entire list.

A v1 `lookout-state.json` is migrated on first launch: project spaces become workspaces and open spaces become tabs. The old file is kept as `lookout-state.v1-migrated.json`.

## Development

```powershell
npm install
npm run dev            # Vite + esbuild watch + Electron
npm test               # unit + integration tests (spawns real shells via ConPTY)
npm run lint
npm run build          # typecheck + renderer + electron bundles
node scripts/ui-smoke.mjs C:\temp\shots   # drives the built app end-to-end, saves screenshots
node scripts/ui-panes.mjs                 # pane editing: anchors, drag to dock/swap, dividers
node scripts/ui-anchors.mjs               # split anchors under realistic mouse use (jitter, slide-off, Esc)
node scripts/ui-profiles.mjs              # profile menus and repeated clicks across the 128-row threshold
node scripts/ui-admin.mjs                 # "Run as administrator" workspaces, with a stand-in admin instance (no UAC)
```

The UI scripts run the dev build; set `$env:LOOKOUT_EXE` to a packaged `Lookout.exe` to test that instead (`ui-smoke.mjs` uses `LOOKOUT_SMOKE_EXE`). Playwright clicks don't move the pointer between press and release, so mouse-heavy features also need a jittered press/move/release check like the ones in `ui-anchors.mjs`.

If port 5173 is busy, set `$env:LOOKOUT_DEV_PORT=5187` first.

The native build needs the x64 MSVC desktop C++ workload, Windows SDK 10.0.26100 or newer, CMake, Python and Node headers for node-gyp.

```powershell
npm run build:native   # handoff helper, proxy DLL, environment reader and its native tests
.\native\handoff\bin\LookoutHandoffSelfTest.exe   # COM + pipe self-test, no system changes
```

The native environment reader uses Node-API. Development builds work without it using `reg.exe`. A restore can share a recent fallback read for up to ten seconds. New interactive tabs and restarts request fresh values. Run the native build before packaging so the Windows x64 app includes the reader.

### Local performance checks

Build once, then use the same driver, settings and machine for both revisions. The driver launches real `cmd.exe /d /q` shells in an isolated temporary profile, checks retained output order, reloads the renderer, verifies session IDs, quits, and validates the saved history on restart. It prints JSON to stdout and memory samples to stderr.

```powershell
node scripts/perf.mjs --tabs 8 --cycles 8 --lines 4000 --keys 32 --switches 48
node scripts/perf.mjs --tabs 1 --panes 4 --cycles 5 --lines 4000
node scripts/perf.mjs --tabs 1 --lines 100000 --producer node
node scripts/perf.mjs --tabs 8 --lines 512 --cycles 8 --soak 2700
```

Use `--root <checkout>` for another built checkout with its own dependencies, or `--exe <path-to-Lookout.exe> --verify-package` to exercise a local package, its runtime resources and the updater module without requesting an update. Use `--gpu off` for the DOM renderer. `--idle` and `--soak` take seconds. The soak switches tabs and sends output about every five seconds, sampling memory after garbage collection.

Compare like producers. The default `type` includes many small console writes. `--producer node` sends the same transcript in bulk and includes starting Node. `keyFrameMs` measures keydown to the first animation frame that observes the parsed echo. `tabCommitMs` measures the DOM change. Neither is a measurement of physical display latency. Compare medians across alternating runs, and check `historyReattachMs` alongside `reattachMs` when testing large histories.

### Default terminal

When **Settings → Integrations → Default terminal app** is on, Windows hands new console windows (double-clicked `.bat` files, Win+R `cmd`, `start pwsh`) to Windows Terminal's OpenConsole. OpenConsole then activates Lookout's COM helper, and the console opens as a Lookout tab. The helper's log is at `%LOCALAPPDATA%\Lookout\logs\handoff.log`. Turning the setting off restores whatever default terminal you had before.

Both end-to-end tests change `HKCU\Console\%%Startup` for a few seconds and restore it afterwards, so they are opt-in:

```powershell
.\scripts\test-handoff-live.ps1                 # Windows → helper → a minimal receiver
node scripts/handoff-e2e.mjs --i-consent        # Windows → helper → the real Lookout app (a new tab)
```

## Architecture

| Process | Responsibility |
| --- | --- |
| `electron/main.ts` | Windows, tray, global hotkeys, CLI routing, settings/state stores, integrations, git status, updates |
| `electron/pty-host/*` (utilityProcess) | Every shell: node-pty + ConPTY, headless xterm mirror for reattach snapshots, flow control, process-tree kill, default-terminal handoff server |
| `src/` (renderer) | React UI, xterm.js terminals, keymap, shell-integration parsing, win32-input-mode encoder |
| `native/handoff` | COM server implementing `ITerminalHandoff3` for Windows default-terminal delegation |
| `native/environment` | Asynchronous read-only Node-API reader for the Windows system and user environment |

Each window gets its own MessagePort straight to the pty host; terminal data never passes through the main process.

The focused restored pane starts first. Other panes start in a bounded queue. The host keeps a headless terminal for each shell, including stopped sessions retained across reloads and tab moves. When a transferred shell is missing or already stopped, Lookout keeps it stopped across reloads and restores. Press Enter or choose **Restart pane** to start it again. This prevents a transfer from replaying a startup command.

The Windows console relay shares one worker across compatible node-pty 1.1.0 sessions. A different node-pty version uses its own implementation. When upgrading node-pty, recheck natural exits, fallback to Windows' built-in ConPTY, process cleanup and reattachment under load. The snapshot fast path also depends on the pinned xterm serializer. Compare its output with the upstream serializer on wrapped, colored and wide text before updating it.

## Releases

1. Bump `version` in `package.json`, commit, and push `main`.
2. Tag and push the tag:

   ```powershell
   git tag v0.2.0
   git push origin v0.2.0
   ```

3. `.github/workflows/release.yml` builds the native helper and the NSIS installer, then publishes to GitHub Releases.

Installed copies download updates in the background. An update installs when Lookout quits, or right away with **Update** in the sidebar (or Settings → About → Restart to install). Only the normal window updates: the administrator window leaves it to the normal one, and an update waits while an administrator window is open, because the installer can't close an elevated Lookout. Code signing is still recommended, especially for the default-terminal helper.
