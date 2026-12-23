# opencode-rune-cua

An animated halo around the window an agent is driving with
[@cua](https://github.com/trycua/cua)'s `cua-driver`, so you can see at a glance which window is
being touched. It is a plugin for [OpenCode (Rune)](https://github.com/anomalyco/opencode-rune).

Unofficial: not affiliated with or endorsed by Anomaly or Cua.

![A window with the halo around it, while the agent drives it](docs/hero.svg)

## What it looks like

![The same desktop with the halo, and the agent's own capture of it without the halo](docs/capture.svg)

The picture above is the whole idea in one frame: the halo is drawn for you, and it never appears
in the screenshots the agent takes of its own work.

## Requirements

- Windows. The overlay is a Win32 layered window.
- OpenCode (Rune) 1.22 or newer (`plugin.toml` declares contract 1.22).
- `cua-driver` as a local MCP server; 0.77 or newer is recommended because its packed `apps` + `computer`
  live surface is what the halo follows best. Older drivers and `cua-driver mcp --legacy-mcp` keep
  working. The bundled fast mode also needs Node.js 22 or later.

## Install

Nothing to compile:

```powershell
irm https://raw.githubusercontent.com/anak1n-twelf/opencode-rune-cua/main/install.ps1 | iex
```

It downloads the prebuilt overlay into `<data>/plugin-data/opencode-rune-cua/`, unpacks the plugin
into `<data>/plugins/opencode-rune-cua/`, and prints the two steps left:

1. Restart OpenCode (Rune).
2. **Settings → Extensions → Plugins → Cua halo → Enable.**

Then look at the plugin's **Status** row. If it says *No cua-driver call yet*, open
**Settings → Extensions → MCPs** and add a local server that runs `cua-driver mcp` (the
**cua-driver** row in the plugin copies that command for you).

The installer downloads from the repository's latest release, so that release has to exist. If the
download fails, check the [Releases](https://github.com/anak1n-twelf/opencode-rune-cua/releases)
page before anything else.

Other ways in:

| | |
| --- | --- |
| `.\install.ps1` from a checkout | Links this folder instead of copying it, so edits are live. |
| `.\install.ps1 -FromSource` | Builds the sidecar with cargo instead of downloading it (needs Rust). |
| By hand | `opencode-rune-cua-bundle.zip` into `<data>/plugins/opencode-rune-cua/`, and `opencode-rune-cua-overlay.exe` into `<data>/plugin-data/opencode-rune-cua/`. |
| `-Data <path>` | Any other data root, such as an isolated build. |
| `-Version <tag>` | Another release. Those before v0.10.0 publish no SHA-256 for the plugin bundle and also need `-AllowUnverifiedBundle`. |

The installer checks the overlay and the plugin bundle against the SHA-256 published with the release, and only
replaces what is installed once both are good. The hashes come from the same release, so they catch a damaged or
swapped download, not a compromised release.

## Fast mode

Keep one local MCP server named `cua-driver`. For fast mode use the command printed by
the installer. In a checkout, replace the example path below with the absolute path
to this plugin. Preserve existing permission settings and any explicit driver path.

The same proxy lets the halo follow agents that run code. Rune sends such a call as source text, and when the agent
builds `pid` and `window_id` from variables only the MCP traffic knows the window. The proxy writes it to `feed.txt`
in the plugin's data folder and the overlay reads it, so the halo appears when the call starts and stays on while a
long `run_steps` runs. Without the proxy the halo still works for calls that name the window literally. After
updating the plugin, stop the old proxy process (reactivating the MCP entry does not restart it) so Rune starts the
new one.

```json
{
  "type": "local",
  "command": ["node", "<plugin-folder>/mcp/proxy.mjs", "mcp"],
  "environment": { "CUA_DRIVER_PERMISSION_MODE": "standard" }
}
```

Reconnect MCP after changing the command. Enable Cua halo in Rune for visual feedback.
Only Rune launches the Rust overlay. The proxy has no drawing code. The direct command
`cua-driver mcp` also works for users who just want the halo.

With cua-driver 0.77+ the proxy forwards the packed four-tool catalog (`apps`, `computer`, `browser`,
`recording`) exactly as the driver sends it: no hiding and no description trimming. It reads targets
from that surface too: `apps({select: pid})` / `apps({launch: "Name"})` name the app, a `computer`
result names its window through its `Current view N · window HWND` line and window title, and
`computer({stop: true})` clears the halo. Legacy drivers and `cua-driver mcp --legacy-mcp` keep the
per-action tools, catalog trimming and adaptive cursor setup.

On the legacy surface the proxy requests incremental accessibility trees. Use `since:null` for a fresh
tree, `include_screenshot:true` for pixels, and `run_steps` with `observe:{}` to check known actions in
one call. For compatible local drivers it requests adaptive motion (180 ms glide, 35 ms click dwell) on
the first implicit window call. Named sessions can request this preset with an explicit `start_session`.
Explicit cursor settings and reduced motion take priority.

| Environment variable | Effect |
| --- | --- |
| `CUA_DRIVER_PATH` | Override the installed Windows driver executable. |
| `CUA_TURBO=0` | Forward messages unchanged, including cursor setup. |
| `CUA_MOTION=0` | Keep the driver's default cursor motion. |
| `CUA_TOOLS=full` | Preserve the full catalog. |
| `CUA_SHOT=1` | Preserve screenshot defaults. |
| `CUA_PROXY_LOG` | Optional file for catalog sizes and cursor setup status. |

## Settings

The plugin has its own page, **Settings → Computer use**, in three sections.

| Section | Setting | |
| --- | --- | --- |
| Status | Status | What the halo is doing right now: off, waiting, drawing around *X*, stopped, or why it failed. |
| Status | cua-driver | Copies `cua-driver mcp`, the command the MCP server needs. |
| Halo | Draw the halo | Turns the drawing off without disabling the plugin. |
| Halo | Show the label | A small tag near the top edge of the halo that says *opencode is using this window*. On by default. |
| Halo | Colour | Iris (violet to cyan), Ember, Mint or Rose. |
| Halo | Fade after | 5, 10, 20, 45 or 90 seconds after the agent's last action. |
| Controls | Status in the title bar | **Always**, **While driving an app** (the default: the pill shows only while you might want to stop it) or **Never**. With Never, stop with the composer's **Stop** or Esc twice. |
| Controls | Show the computer use chip in the composer while it runs | Shows the composer toolbar chip and **Stop** button while computer use is active. On by default. |

There is also a **Toggle Computer use** command in the palette and a toggle item in the composer's
**+** menu. While the halo is active, a chip in the composer toolbar reads *Using X* (or shows just
the icon when the composer is compact) beside a **Stop** button; a pill at the end of the titlebar
shows the computer use state ("Computer use: ready", "Computer use: off" or "Computer use: X") in
every layout, as its setting allows, and toggles it on click. The session driving the halo is marked with a `cua` badge.

**Stop** behaves like pressing Esc twice: it hides the halo and appends a `STOP` line (unix
milliseconds) to `control.txt` next to `feed.txt`, so the proxy rejects the next tool call. Writing to that
session again ends the stop early: the plugin adds a `RESUME` line, and the calls of the new turn go through.

All the windows of the app share one overlay and one state: the plugin's app half (`app.js`) owns them.
The pill and the chip also go when the overlay hides by itself, after the idle time or after Esc twice.

## Accessibility

- **Reduced motion**: when OpenCode reports it (`App:ReducedMotion`), the halo stops breathing and
  pulsing and draws a steady edge instead.
- **Screen readers**: each new target is announced through `App:Announce` ("Agent is now in …"), so
  the visual signal has a spoken equivalent.

## Why a JavaScript plugin and a Rust sidecar

> The Luau-tree rationale is obsolete: the `.luau` tree was removed on 2026-12-08. OpenCode loads native plugins
> as folders with `init.js`; Rust is compiled into the app. The part that has to be Rust is the window, and the
> part that has to be a plugin is the JavaScript half.

![Server events feed the plugin, which drives the sidecar over stdin](docs/architecture.svg)

The sidecar draws because the plugin API cannot express what the halo needs: per-pixel alpha, a
z-order slot directly above its target (not above every window), and exclusion from screen capture,
so the agent never sees the halo in its own screenshots.

The plugin reads each cua-driver call from the server's event stream (`message.part.updated`) and
takes the target window from its arguments (`window_id`, `pid`, `app`, `window`, including inside
`run_steps`). The optional MCP proxy shares the window tool list in `targets.js`.

## How it behaves

![Working, fading and hidden](docs/states.svg)

- It only ever marks a window the agent *named*. A listing (such as `list_windows`) never moves it.
- It stays directly above that window in z-order, so anything covering the target covers the halo.
  What you see is what the agent can reach.
- It hides when the agent says `end_session` or `kill_app`, when the followed call fails or the
  session that drives it ends, when the window is minimised, cloaked or closed, and after the idle timeout (which
  also forgets the target). The next call brings it back, on the same window or another.
- It follows window moves from `SetWinEventHook` events of the target's process, and sleeps until the next
  command when there is nothing to draw. The feed file is read when Windows reports a change to it.

## Skydive-style controls

Three touches of feedback, in the spirit of showing — not just saying — where the agent's hands are:

- **Click marks.** When a `computer` call acts at image coordinates (`click`/`double_click`/
  `right_click`/`type` with a `point`, plus `hover`, `drag` and `scroll`), the proxy converts the
  point from the last view's image pixels to screen pixels (using that view's PNG size and the
  authorized window's bounds) and writes a `C` line to the feed before forwarding the call. The
  overlay draws an expanding ring there that fades over about 600 ms — a fixed ring for 400 ms when
  reduced motion is on. The ring is painted into the halo's own bitmap, so it is excluded from the
  agent's captures like the halo itself. A `drag` marks its starting point.
- **Esc twice means stop.** While the halo is visible, two real Esc presses within a second write a
  `STOP` line (unix milliseconds) to `control.txt` next to `feed.txt` and hide the halo. The
  composer toolbar's **Stop** button writes the same line. The proxy then answers the next tool
  call itself, without forwarding it, with an error telling the agent to stop now and not retry; a
  `STOP` older than 15 s, or one followed by a new message from you to that session, no longer rejects anything.
  Holding Esc down counts as one press. A batch that is already running is cut short
  too: the proxy watches `control.txt` while a call is out and sends the driver
  `computer({"stop": true})` within about 100 ms, so the remaining actions of a 12-action batch
  never run. The proxy keeps the driver's reply to its own stop away from the client.
- **Mouse yield (opt-in).** With `CUA_HALO_YIELD=1`, the proxy asks the overlay to watch the mouse. While the
  halo is visible, moving the real mouse then writes rate-limited `PAUSE` lines (at most one every 250 ms) to
  the same file, and the proxy holds each tool call until 1.2 s have passed without a new `PAUSE` (20 s at most). It is off by
  default: the packed surface delivers input in the background, so the user's mouse doesn't fight
  the agent, and holding calls while the user watched added 3–4.5 s to each batch.

Both hooks live in the overlay, ignore injected (synthetic) input, and are only installed while the halo is
visible. Turn off the Esc hook with `--no-esc-stop` or `CUA_HALO_ESC_STOP=0`. `CUA_HALO_YIELD=0` in the
overlay's environment keeps the mouse hook off even when the proxy asks for it. `control.txt` keeps its last
lines only.

The proxy follows the MCP revision the client speaks. Rune's `auto` negotiation probes for
2026-07-28, which cua-driver 0.78 accepts, and that revision rejects a result without `resultType`.
So the answers the proxy writes itself carry `resultType: "complete"`, and its own requests reuse the
client's `_meta` envelope.

## Agent skill

`skill/computer-use/SKILL.md` teaches the agent the fast loop on the packed surface. Link it into
OpenCode's skills folder:

```powershell
New-Item -ItemType Junction -Path "$env:USERPROFILE\.config\opencode\skills\computer-use" -Target "<plugin folder>\skill\computer-use"
```

The loop is:
- `apps`, then a single observation with `wait_for: "window"` (a fresh window often moves while it places itself).
- Batches of 2–6 actions addressed by exact name.
- An `expect` step to verify inside the same call.
- One retry with the returned view when the window moved.
- `computer({"stop": true})` at the end.

Measured through the proxy on Windows with driver 0.78: 7×8 with `expect` in 366 ms, and nine named
clicks plus `expect` in 505 ms.

## Debugging

| Flag / variable | |
| --- | --- |
| `--log <file>` or `CUA_HALO_LOG` | Overlay log: start (with hook and motion state), resolved target, frame, own rect, show/hide. |
| `--capture 1` or `CUA_HALO_CAPTURE=1` | Lets screen captures include the halo (to look at it; off by default). |
| `--dump <file.bmp>` | Writes the first rendered halo over a dark backdrop, to check the artwork without a screen. It needs a target: send `T <hwnd> <pid> <app> <window>` on stdin and keep it open. |
| `--color / --color2 / --idle` | Passed by the plugin from its settings. |
| `--still` | No breathing or pulse: the reduced-motion look. |
| `--label <text>` or `CUA_HALO_TEXT` | The text of the tag (default `opencode is using this window`). An empty `CUA_HALO_TEXT` removes it. |
| `--no-label` | No tag. The plugin passes it when *Show the label* is off. |
| `--no-esc-stop` or `CUA_HALO_ESC_STOP=0` | Turns off the Esc-twice hook (the proxy also ignores `STOP` lines when this is set for its process). |
| `CUA_HALO_YIELD=1` | Turns on the proxy's mouse-move wait and, through it, the overlay's mouse hook (both off by default). |

The tag is drawn into the same bitmap as the halo, so it is excluded from screen capture too. To
show it in a demo or a screenshot, start the overlay with `--capture 1` (or `CUA_HALO_CAPTURE=1`).

## Development

| | |
| --- | --- |
| `cargo fmt --check`, `cargo clippy -D warnings` | Rust style and lints, inside `native/`. |
| `node tests/events.js` | Overlay lifecycle and concurrent tool events. |
| `node --test tests/proxy.test.mjs` | Offline MCP transport tests. |
| `node --test tests/shared.test.mjs tests/settings.test.mjs` | The app half with several windows, and the settings page, on a fake host. |
| `node --test tests/install.test.mjs` | The installer and `build.ps1` with faked downloads and cargo. |
| `node tests/parsers.js` | Checks over the target parsers in `targets.js`; plain Node, no host needed. |
| `cargo test` | Pure Rust helpers (feed tailing, target parsing, visibility transitions, ripple and hook timing), inside `native/`; no window needed. |
| `node --check init.js` | Syntax check without the host. |

Two workflows ship with the source: `checks.yml` runs all of it on every push, and `release.yml`
builds the overlay and attaches it, the plugin bundle, the SHA-256 of both and a source zip to a `v*` tag.
Pushing a `v*` tag is the whole release process; the installer downloads from the resulting release.

## Status: an experiment

This is a test bed, not a product. It exists to try one idea end to end: a plugin that reacts to
the agent's own tool calls and draws outside its own window, with the drawing in a sidecar where
the plugin API cannot reach.

The repository was assembled in a single OpenCode (Rune) session with AI assistance, and the parts
that matter — the name, the scope, the licence and the design calls you can read here — were
reviewed and approved by a person. Treat 0.1.0 in the literal sense: expect rough edges, and pin a
commit if you build on it.

Along the way the agent drove real windows with cua-driver — the stack this plugin instruments —
and pointed the halo at them to check the drawing. That is the only part of this repository that
was tested by looking at it rather than by reading it.

## Licence

MIT. See [LICENSE](LICENSE).

OpenCode (Rune) and cua-driver are other people's work under their own licences: this plugin only
talks to them. It copies no code from either.

## Limitations

- Windows only (like the original).
- If another window covers the target, it covers the halo too. That is deliberate: it shows what
  is really in front.
- The binary is unsigned, so SmartScreen will warn on first run.
