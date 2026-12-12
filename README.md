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
- OpenCode (Rune) 1.15 or newer (`App:PluginDataDir`). On 1.13 the plugin loads and its settings
  work; it just never draws.
- `cua-driver` as a local MCP server. The bundled fast mode also needs Node.js 22 or later.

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

The proxy requests incremental accessibility trees. Use `since:null` for a fresh tree,
`include_screenshot:true` for pixels, and `run_steps` with `observe:{}` to check known
actions in one call. For compatible local drivers it requests adaptive motion
(180 ms glide, 35 ms click dwell) on the first implicit window call. Named sessions
can request this preset with an explicit `start_session`. Explicit cursor settings
and reduced motion take priority.

| Environment variable | Effect |
| --- | --- |
| `CUA_DRIVER_PATH` | Override the installed Windows driver executable. |
| `CUA_TURBO=0` | Forward messages unchanged, including cursor setup. |
| `CUA_MOTION=0` | Keep the driver's default cursor motion. |
| `CUA_TOOLS=full` | Preserve the full catalog. |
| `CUA_SHOT=1` | Preserve screenshot defaults. |
| `CUA_PROXY_LOG` | Optional file for catalog sizes and cursor setup status. |

## Settings

| Setting | |
| --- | --- |
| Status | What the halo is doing right now: off, waiting, drawing around *X*, stopped, or why it failed. |
| cua-driver | Copies `cua-driver mcp`, the command the MCP server needs. |
| Draw the halo | Turns the drawing off without disabling the plugin. |
| Show the label | A small tag near the top edge of the halo that says *opencode is using this window*. On by default. |
| Colour | Iris (violet to cyan), Ember, Mint or Rose. |
| Fade after | 5, 10, 20, 45 or 90 seconds after the agent's last action. |

There is also a **Toggle the cua halo** command in the palette.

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
- It hides when the agent says `end_session` or `kill_app`, when the window is minimised, cloaked or
  closed, and after the idle timeout.
- It follows window moves from `SetWinEventHook` events rather than a fixed frame rate, and idles at
  a slow poll when there is nothing to draw.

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

The tag is drawn into the same bitmap as the halo, so it is excluded from screen capture too. To
show it in a demo or a screenshot, start the overlay with `--capture 1` (or `CUA_HALO_CAPTURE=1`).

## Development

| | |
| --- | --- |
| `cargo fmt --check`, `cargo clippy -D warnings` | Rust style and lints, inside `native/`. |
| `node tests/events.js` | Overlay lifecycle and concurrent tool events. |
| `node --test tests/proxy.test.mjs` | Offline MCP transport tests. |
| `node tests/parsers.js` | 25 checks over the target parsers in `targets.js`; plain Node, no host needed. |
| `node --check init.js` | Syntax check without the host. |

Two workflows ship with the source: `checks.yml` runs all of it on every push, and `release.yml`
builds the overlay and attaches it, its SHA-256, the plugin bundle and a source zip to a `v*` tag.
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
