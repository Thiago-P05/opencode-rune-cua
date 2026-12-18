# Changelog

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
