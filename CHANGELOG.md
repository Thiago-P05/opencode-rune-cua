# Changelog

## 0.10.0 - 2026-12-22

Lighter overlay, one halo for all windows, and a halo that comes back when it should. The new plugin, proxy and
overlay work with the previous versions of each other, but update all three to get every fix.

### Fixed

- **The halo returns to the same window.** After it faded, another call on that window showed nothing until the
  agent moved to a different one.
- **The pill, the chip and the badge go with the halo.** They kept saying "using X" after the halo faded or after
  Esc twice.
- **One halo for all windows.** Each OpenCode window started its own overlay, so two windows drew two halos.
- **Another session ending no longer hides the halo.** Only the session that drives it does.
- **The last click mark is erased** instead of leaving a ring on the halo.
- **Holding Esc is one press**, not two.
- **A cancelled or lost call no longer keeps the halo on**, and the reply of a stopped batch no longer brings it back.
- **Writing to a session you just stopped works at once.** Its calls were refused for up to 15 seconds.
- **Text inside a window cannot move the halo.** Only the driver's own header names the window.
- `build.ps1` stops when cargo fails instead of installing an older overlay.

### Security

- The installer checks the plugin bundle's SHA-256, as it did with the overlay, and replaces the installed files only
  once everything is good. Releases before this one have no hash for the bundle: use `-AllowUnverifiedBundle`.

### Changed

- **No mouse hook unless asked.** The overlay listened to every mouse move in the system for the opt-in mouse yield,
  even with it off. Now `CUA_HALO_YIELD=1` turns it on, and both hooks are only installed while the halo is visible.
- **Click marks redraw only themselves**, not the whole halo, and the halo's empty middle is no longer visited.
- **No polling while idle.** The overlay sleeps until a command, a change to the feed file or a move of the window.
- `control.txt` keeps its last lines instead of growing forever.
- Changing the pill or the chip no longer restarts the overlay, and changing its look keeps the halo on screen.
- Long code is read in bounded time to find its target window.

### Added

- Tests for several windows (`tests/shared.test.mjs`) and for the installer (`tests/install.test.mjs`).

## 0.9.0 - 2026-12-21

### Changed

- **Own Settings page.** The settings moved out of the Extensions list into **Settings → Computer use**,
  grouped as Status, Halo and Controls, and found by Settings search.
- **Title bar pill: Always, While driving an app or Never.** The switch that could not hide the pill
  while an app was driven is now a choice. The old switch carries over: on is Always, off is While
  driving an app.

### Added

- Tests for the Settings page and the pill's modes (`tests/settings.test.mjs`).

## 0.8.0 - 2026-12-19

Real-time computer use with cua-driver 0.78.

### Fixed

- **Stop no longer breaks the session on MCP 2026-07-28.** Rune's `auto` negotiation speaks
  2026-07-28 with cua-driver 0.78, and that revision rejects any result without `resultType`. The
  proxy's own "user stopped the task" answer lacked it, so every call after Esc-Esc failed with
  "missing required resultType". The proxy now follows the client's revision: its answers carry
  `resultType: "complete"`, and its own requests reuse the client's `_meta` envelope.

### Changed

- **Stop cancels the running batch.** While a call is out, the proxy watches `control.txt` and sends
  the driver `computer({"stop": true})` within about 100 ms of a new `STOP`. The rest of the batch
  never runs: in a live test the batch ended 30 ms after Esc, where it would otherwise have run for
  1.6 s. The driver's reply to the proxy's own stop never reaches the client.
- **The mouse yield is opt-in (`CUA_HALO_YIELD=1`).** The packed surface delivers input in the
  background, so the user's mouse doesn't fight the agent. Holding every call while the user moved
  the mouse cost 3–4.5 s per batch in a live demo. A 9-click batch took 4.5 s then; it now takes
  0.5 s.

### Added

- **`skill/computer-use`.** An agent skill for the fast loop:
  - `apps`, then a single observation with `wait_for: "window"`.
  - Batches addressed by exact name, verified with `expect` in the same call.
  - One retry with the returned view when the window moved.
  - `computer({"stop": true})` at the end.
- Tests for `resultType` on stop answers, cancelling a running batch, and the opt-in yield.

## 0.7.2 - 2026-12-18

### Changed

- Shown as "Computer use" in Rune's plugin list, with the window-cursor icon everywhere.
- The composer "+" menu says what a click does: "Stop computer use" while it drives an app, and "Hide" or "Show the computer use halo" otherwise.
- Clicking the title bar item while it drives an app stops it, like the composer's Stop button.

## 0.7.1

- **Visible name is "Computer use".** The titlebar pill now reads "Computer use: ready",
  "Computer use: off" or "Computer use: <app>" (Spanish: "Computer use: listo",
  "Computer use: apagado") and the toggle command is "Toggle Computer use". Ids, command ids,
  tool names and paths are unchanged.
- **Two new UI settings.** *Show status in the title bar* (`showTitlebar`, off by default) hides
  the titlebar pill unless the user turns it on; while the halo is actively driving an app the
  pill still appears so the user can see it is in use and stop it. *Show the computer use chip in
  the composer while it runs* (`showComposerChip`, on by default) controls the `composer.toolbar`
  chip and Stop button. Older stored preferences without these keys take those defaults.

## 0.7.0

- **Rune contract 1.22 and visible controls.** While the halo is active, a chip in the composer
  toolbar shows the app or window being driven and a **Stop** button that hides the halo and appends
  the same `STOP\t<unix_ms>` line to `control.txt` that pressing Esc twice writes, so the proxy stops
  the next tool call. The text collapses to just the icon when the composer is compact. A titlebar
  pill shows the global halo state and toggles it, the composer's **+** menu gains a toggle item,
  and the session driving the halo is marked with a `cua` badge while owned. New UI contributions
  and the plugin data file call are guarded so a host that refuses one keeps the rest working.
  `plugin.toml` now declares `contract = "1.22"`; `process` remains the only capability.

## 0.6.0

- **Production fixes from the 0.5.0 review.** Call identity is now the composite
  `[server, session, id]` key on both event generations, so one session's `computer({stop: true})` can no
  longer be lost behind another session's call with the same id; a freshly (re)started overlay is
  immediately handed the current target again and a throwing `Process.Spawn` is caught. The sidecar
  replays the last `T`/`H` of a just-modified feed at startup, the halo hides when the followed call
  fails or its session ends, and `computer({stop: true})` is judged on every event's input (including
  a stop with no preceding `input.started`). In code mode the stop test now reads only that call's own
  balanced arguments, so a later non-stop `computer(...)` cancels an earlier stop; the authorized-window
  list is parsed with balanced braces and the viewed window wins; `Current view` parsing tolerates
  case, hex handles and separator variants, never falls back to the authorized list when a view will
  not parse, and anchors the title to the first window line after the view. The packed generic names
  (`apps`, `computer`) and the `select`/`launch`/`stop` keys only count for cua's own calls, results
  prefer structured window ids and never scan image data, the proxy bounds and truncates `feed.txt`,
  and the overlay scales its glow by the target's DPI, forgets its target when the idle fade hides it,
  ignores other windows' move events, and keeps a 16 ms minimum between frames.
- **Skydive-style controls.** Coordinate actions (`click`/`double_click`/`right_click`/`type` with a
  `point`, `hover`, `drag` and `scroll`) draw an expanding ripple where the agent acts: the proxy
  converts image pixels to screen pixels from the last view's PNG size and authorized-window bounds
  and writes `C` lines to the feed, and the overlay paints the ripple as it fades (a fixed ring under
  reduced motion). Pressing **Esc twice** within a second, while the halo is visible, stops the task:
  the overlay writes a `STOP` line to `control.txt`, hides, and the proxy answers the next tool call
  with an error telling the agent to stop instead of forwarding it (stale stops expire after 15 s).
  Moving the real mouse writes rate-limited `PAUSE` lines, and the proxy then holds each tool call
  until 1.2 s have passed without movement (at most 20 s) before forwarding it. Both hooks only act
  while the halo is visible and ignore injected input; `--no-esc-stop` / `CUA_HALO_ESC_STOP=0` disables
  the Esc hook and `CUA_HALO_YIELD=0` disables the mouse yield.

## 0.5.0

- **Follows cua-driver 0.77's packed live surface.** `cua-driver mcp` 0.77 serves `apps` + `computer`
  (+ `browser` and `recording`) instead of the old per-action registry. The halo now reads targets from
  it: `apps({select: pid})` or `apps({launch: "Name"})` picks the app, a `computer` result names its
  window in its `Current view N · window HWND` line (with the window title shown in the status line) and the
  `Windows in authorized app: {...}` list, and `computer({stop: true})` clears the halo like
  `end_session` does a session. Code-mode calls (`tools[...].computer(...)`, `apps({select,launch})`)
  are parsed too. The legacy per-action tools stay supported, including `cua-driver mcp --legacy-mcp`.
- **The proxy leaves the packed catalog untouched.** With the four packed tools (already compact, and
  `computer`'s description carries the call syntax) it skips hiding, description trimming and adaptive
  cursor setup, and forwards `tools/list` as the driver sent it. The old compaction, incremental tree
  defaults and adaptive cursor profile apply to the legacy surface only.

## 0.4.2

- **JSON string inputs and per-session call ids on the v2 event stream.** A tool input delivered as a JSON
  string is parsed like the table shape the rest of the code reads, and a nested event payload is unwrapped.
  v2 calls are keyed by server, session and call id, so the same call id in another session can no longer
  inherit the first call's input or result. The v2 `session.tool.*` events themselves were already handled
  since 0.4.0, which superseded most of pull request #4; thanks to @Thiago-P05 for the report and fixtures.

## 0.4.1

- **Loads on Rune 1.1.1 under the default-deny capability policy.** `plugin.toml` now declares
  `capabilities = ["process"]`, needed to start the Rust overlay sidecar with `Process.Spawn`. The rest of
  the plugin's host surface (server events, preferences, the overlay data folder, reduced motion, the
  screen-reader announcement and copying the `cua-driver mcp` command) is read-only or UI-only, so no
  other capability is requested. The optional Node MCP proxy runs as its own user-configured MCP server.

## 0.4.0

- **The halo works on current Rune (dev-1437 and later).** Rune now runs MCP tools through one `execute` tool whose
  input is code such as `tools["cua-driver"].click({ window_id: 7 })`, and sends tool activity as the v2 events
  `session.tool.input.started`, `session.tool.called` and `session.tool.success` instead of `message.part.updated`.
  The plugin reads both generations of event, and reads window tools, `end_session` and `kill_app` out of the code.
- **Targets built from variables are found too.** An agent that runs code builds `pid` and `window_id` from
  variables, so only the MCP traffic carries the real values. The bundled optional proxy (`mcp/proxy.mjs`, Node 22+)
  reads the real `tools/call` arguments and results and appends them to `feed.txt` in the plugin's data folder; the
  overlay tails it (`--feed <file>`, passed by the plugin) and the halo appears when the call starts. While a long
  `run_steps` is unanswered the proxy sends an activity line every second, so the idle fade does not hide the halo
  halfway. `CUA_HALO=0` turns the feed off; `CUA_HALO_FEED` moves the file.
- **The proxy no longer leaves processes behind.** `cua-driver mcp` does not exit when its stdin ends, so every
  reload of the MCP entry left a proxy and a driver running. The proxy now stops the driver and exits when the client
  closes stdin.
- **The label reads "opencode is using this window".** The setting and `--label` / `CUA_HALO_TEXT` / `--no-label`
  from 0.3.0 are unchanged.
- The Luau tree is gone: current Rune loads JavaScript only. CI runs `node --check`, the parser and event tests and
  the proxy tests, then the Rust checks.

## 0.3.0

- **A label on the halo.** The overlay draws a small tag near the top edge that says "opencode is
  using this computer", so anyone looking at the screen knows an agent is driving it. A new
  **Show the label** setting (on by default) turns it off; the overlay takes `--label <text>` /
  `CUA_HALO_TEXT` to change the text and `--no-label` to drop it.

## 0.2.0

- **Runs on the current Rune.** Official OpenCode Rune dev-1391 and later run JavaScript plugins and load `init.js`;
  the plugin now ships `init.js` and `targets.js` next to the Luau tree, which older Luau builds still load.
- `native/build.ps1` no longer points at a private Rune fork's data folder.

## 0.1.2

- README: remove the desktop captures. They showed a real session, and the drawings above them
  already carry the idea. No code change.

## 0.1.1

- README: add an "Install with an agent" section with a prompt that makes the agent verify the
  install, the Rune version and the MCP entry instead of assuming. No code change.

## 0.1.0

- Reads cua-driver tool calls from `message.part.updated` and draws a halo around the window they
  name. No MCP proxy: `cua-driver` stays configured as it is.
- Rust sidecar (`native/`): layered window with per-pixel alpha, click-through, no focus, z-order
  directly above its target, and excluded from screen capture.
- Follows window moves from `SetWinEventHook` events instead of guessing at a fixed frame rate,
  and idles at a slow poll when there is nothing to draw.
- Respects `App:ReducedMotion`: no breathing and no pulse, a steady edge.
- Announces the target window through `App:Announce` for screen readers, with English and Spanish
  strings.
- Settings: draw the halo, colour, fade time. Palette command.
- Target parsers live in `targets.luau` and are covered by `tests/parsers.luau`.
