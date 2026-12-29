# dsh-any-background

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-any-background"><img alt="npm version" src="https://img.shields.io/npm/v/dsh-any-background?color=4d6bfe"></a>
  <a href="https://www.npmjs.com/package/dsh-any-background"><img alt="npm monthly downloads" src="https://img.shields.io/npm/dm/dsh-any-background?color=4d6bfe"></a>
  <a href="https://github.com/Tkingxiao/dsh-any-background/blob/main/LICENSE"><img alt="License: MITNC-1.0" src="https://img.shields.io/badge/license-MITNC--1.0-4d6bfe"></a>
  <a href="https://www.npmjs.com/package/@deepseek-ai/dsh?activeTab=versions"><img alt="DSH 0.3.0-rc.4 and 0.4.0-rc.1" src="https://img.shields.io/badge/DSH-0.3.0--rc.4%20%2B%200.4.0--rc.1-4d6bfe" /></a>
  <a href="https://github.com/topics/dsh-better-sidebar"><img alt="Plugin ecosystem: GitHub topic dsh-better-sidebar" src="https://img.shields.io/badge/plugin%20ecosystem-topic%20dsh--better--sidebar-4d6bfe" /></a><br /><br />
  <a href="https://github.com/Tkingxiao/dsh-any-background"><img src="https://img.shields.io/github/stars/Tkingxiao/dsh-any-background?style=social" alt="GitHub stars"></a>
</p>

English | [中文](README.zh.md)

A **DeepSeek Harness** appearance plugin with paired themes, custom colors, image, video and generated wallpapers, and opacity and blur controls for each surface. Supports **DSH `0.2.2-alpha.2` through `0.3.0`, plus `0.4.0-rc.1`**.

---

## Screenshots

<table>
  <tr>
    <td align="center"><img src="example_img/image.png" width="440" alt="Custom homepage"><br/><em>Custom homepage · wallpaper + theme color applied</em></td>
    <td align="center"><img src="example_img/image-2.png" width="440" alt="Theme color picker"><br/><em>Theme color picker · PS-style wheel + HSL/RGB inputs</em></td>
  </tr>
  <tr>
    <td align="center"><img src="example_img/image-3.png" width="440" alt="Per-surface opacity and blur"><br/><em>Per-surface opacity and blur</em></td>
    <td align="center"><img src="example_img/image-4.png" width="440" alt="Background editor"><br/><em>Background editor · pan and zoom</em></td>
  </tr>
  <tr>
    <td align="center"><img src="example_img/image-6.png" width="440" alt="Generated dynamic background"><br/><em>Generated background · mesh gradient / Shader / geometric</em></td>
    <td align="center"><img src="example_img/image-9.png" width="440" alt="Geometric background, low-poly mode"><br/><em>Generated background · geometric low-poly</em></td>
  </tr>
  <tr>
    <td align="center"><img src="example_img/paired-themes.png" width="440" alt="Paired themes"><br/><em>Switch, edit and pair themes (browser fixture)</em></td>
    <td align="center"><img src="example_img/bulk-wallpapers.png" width="440" alt="Select wallpapers"><br/><em>Layout and rotation for selected images (browser fixture)</em></td>
  </tr>
</table>

## Features

### Paired light and dark themes

1. Export a backup in **Settings → Theme → Profile**. In **Pair light and dark themes**, choose a single-theme JSON export for each side and select **Pair and apply**. Both are validated before replacing the current setup. Legacy v1/v2 exports did not include rotation images, so those pools cannot be restored.
2. The pair initially follows the **device viewing the page**. Use the top bar to select Light, Dark, Follow system or a fixed schedule. Edit the times under Profile. Each side keeps its own palette, surfaces, background, framing, pool and rotation progress. Switching and exporting do not trigger reload rotation. The custom font file stays local and shared; it is not embedded in exports.
3. Under Profile, select either or both themes to change the default layout, rotation switch, order or frequency. Fields left at **No change** are preserved. In **Background → Wallpaper rotation**, check multiple images or select all to assign a layout, restore inheritance, exclude from automatic rotation or include again. Explicit image layouts override the theme default. Manual images can still be clicked.
4. Export both themes (v4) or only the active side (v3). Use the normal import button to restore a pair; importing a single export returns to single-theme mode. Existing setups continue to work without pairing. Ordinary appearance profiles switch colors and surfaces, not wallpapers.

### Color & theme

- **PS-style color wheel** — Hue on the ring, saturation and lightness in the inscribed square; generates 30+ CSS design tokens live.
- **Precise HSL / RGB input** — Numeric entry, bidirectionally synced with the wheel.
- **Task status highlight** — Unread completions use soft green, pending approvals / plan reviews / questions muted gold, and execution errors rose. Settings → Theme → Color has separate completion and notification colors plus shared strength. Sidebar tasks and search results follow the host's native status; reading or resolving a reminder removes its highlight. A translucent tint preserves the wallpaper, with a slim status marker and a text shadow. Strength equals the actual tint alpha (32% by default); 0 restores host paint. Use Extract from background with Auto scheme when changing wallpapers. Reset either swatch to its default. Profiles and theme export/import include these settings.
- **Smart extraction / eyedropper** — One click derives a theme color from the wallpaper (sampling the visible area and discarding gray, near-black and near-white), or hover any pixel to pick it. Video wallpapers contribute an auto-captured frame. All client-side.
- **Single-theme scheme** — Light, dark or auto. In auto the surface and font direction follow the accent color's lightness (dark pick → light text), falling back to the wallpaper's brightness when no accent is set.
- **Theme export / import** — A self-contained `dsh-any-theme.json` (config + wallpaper + the whole rotation pool) that restores anywhere.
- **Presets & profiles** — Six one-click presets plus named profiles that can be renamed and duplicated; deleting asks for confirmation twice.

### Background & wallpaper

- **Image wallpaper** — Upload any image as the background.
- **Video wallpaper** — Muted, looping, survives refreshes (persisted on disk + HTTP Range streaming), with one frame captured for the preview, color extraction and position editing.
- **Position editor & layout modes** — Drag to pan, scroll or pinch to zoom, one-click reset; Fit / Fill / Stretch / Tile / Center. Image and video placements are stored separately and never overwrite each other.
- **Generated backgrounds** — Mesh gradient, Shader or geometric patterns, with adjustable spread and intensity and a lockable seed.
- **Wallpaper rotation** — Keep up to 40 images per theme. Pick a thumbnail directly or rotate in order or at random on refresh, every 30 minutes, hourly, daily or weekly. Timers run while the page is open. An imported image can carry its own theme color; other images still use automatic extraction.
- **URL wallpaper daily refresh** — A wallpaper applied from a URL can re-download itself on the day boundary, for sources that serve a new image over time.
- **Day / night switch** — A single theme can switch between two appearance profiles on a schedule or with the OS. The pair bar takes precedence over these profile schedules when paired.

### Per-surface opacity & blur

- **Eleven parts, each with its own slider pair** — main background, sidebar, card panels, input & controls, settings panel, conversation frame, trajectory view, right sidebar (or bettersidebar), produced / highlighted content, header popovers, and the header bar. Slider values are typeable, and hovering a module card outlines the real region it controls.
- **The slider IS the frost amount, and 0 means no frost** — including over the host's own default menu frost. Every part still **defaults to 30px**, so a stock install keeps the frosted look.
- **Opacity re-scopes the host's own token** — it never stacks a second color over the original, so the wallpaper shows through the content.
- **Produced / highlighted content shares one slider** — code blocks (with their language banner), inline `code` chips and produced chips move together.
- **Right sidebar / bettersidebar: one pair, two identities** — without dsh-better-sidebar it drives the official right sidebar; with it installed the same pair takes over that plugin's bottom workbench panel (the official sidebar keeps responding too).
- **On the Windows desktop shell it also drives the caption band** — the sidebar pair paints the segment directly above the sidebar, and the cut follows the sidebar's width as it is dragged or collapsed (at width 0 the band returns to the header card). The 「标题栏」 card drives the rest of the band and the native window controls, with a four-state 「标题条带文字」 choice (auto / follow theme / always white / always black) for when a light strip fights the theme.

### Interface parts

- **Sidebar "Theme" page (dual mode)** — The same five pages (Color / Interface / Font / Background / Profiles) register into the official right sidebar's guide page or into dsh-better-sidebar's sidebar, sharing one state with the settings panel, so a change anywhere shows everywhere. On a host without that extension point nothing is registered, silently.
- **Conversation view cards** — The message list is wrapped in a translucent card automatically, and the trajectory page adjusts as a whole page.
- **Header popovers and the header bar are separately adjustable** — the Agent Team panel, the background-job list, the session-header dropdowns, and the title / view-tab row at the top of a session each have their own opacity + blur pair.
- **Custom font** — Upload a ttf / otf / woff / woff2 (up to 100 MB) and apply it across the interface; code blocks stay monospace. Can be disabled or removed at any time.
- **Per-part text outline** — The same surface groups as the interface page, each with its own `-webkit-text-stroke` (0–4px, 0 = off) in auto-contrast / gray / black / white / accent / custom. Code blocks, inline `code`, icons and the host's gradient-shimmer text are exempt automatically.
- **Third-party compatibility** — When [dsh-better-display](https://github.com/aa2246740/dsh-better-display) is detected, its sticky summary band is pinned at a 20% plate + 30px frost outside the sliders. Other detected plugins get a per-plugin verdict on the settings card (with a copyable report line) instead of a console-only warning, and the whole accommodation can be switched off in Settings.

### General

- **File-based persistence** — Everything is stored under `~/.dsh/.dsh-any-background-data/`, not in `localStorage`.
- **Multiple tabs** — Tabs in the same browser notify each other after a save. Returning to a tab also checks the host for changes. Independent settings merge; if two pages change the same setting from an old snapshot, the first saved value is kept. The other page shows a warning and loads the latest settings. Repeat that edit if you still want it.
- **Bilingual UI** — Full Chinese / English interface following the host's locale.
- **Theme watchdog** — Re-asserts the custom theme if the host resets it.

## Installation

**For this paired-theme fork**, install the `0.6.3` package built from this checkout, not the public `0.5.x` package or upstream GitHub repository. Before upgrading, export a v4 backup and keep the same DSH home. Restart the host and reload all open tabs after installation.

### Method 1: public upstream package (single-theme version)

```sh
# published on the npm registry
dsh plugin --profile web add dsh-any-background

# or straight from the GitHub repository
dsh plugin --profile web add github:Tkingxiao/dsh-any-background
```

Then launch:

```sh
dsh web
```

The plugin appears as a **"Theme"** section in Settings.

### Method 2: public upstream package via npx (no global install)

```sh
npx @deepseek-ai/dsh plugin --profile web add dsh-any-background
npx @deepseek-ai/dsh web
```

### Method 3: Local Build (Development)

The `lib/` directory is committed, so installs need no build step. To rebuild after editing `src/`:

```sh
# From this fork's checkout
pnpm install --frozen-lockfile
pnpm run bundle
npm pack
```

## Compatibility

- **[`dsh web`](https://github.com/deepseek-ai/deepseek-harness) supports `0.2.2-alpha.2` through `0.3.0` inclusive, plus `0.4.0-rc.1` only.** This does not admit the `0.3.1` line or other `0.4` releases.
- **Verified builds** (`dsh.compatibility.dshReleases`):

  | Host build | Facts folder | Notes |
  |---|---|---|
  | `0.2.2-alpha.2` ~ `0.2.2-rc.5` | `v0-2-2` | 7 registered builds; includes isolated web-host checks |
  | `0.2.3-alpha.1` ~ `0.2.3-alpha.4` | `v0-2-3` | 4 registered builds; alpha.4 has an isolated web-host run |
  | `0.3.0-alpha.1`, `0.3.0-rc.1`, `0.3.0-rc.2`, `0.3.0-rc.4` | `v0-3-0` | RC4 retains the scoped and loading lists; isolated RC2 web testing |
  | `0.4.0-rc.1` | `v0-4-0` | installed-package source checks and browser fixture for grouped plugin navigation |
  | unrecognized line within the supported range | `unknown` | uses available public markers only |

- **Adapter facts and verification limits**: release detection, module/slot contracts, HTTP admission, CSS/layout differences, historical web-host runs, and the reusable validation process are documented in the [host adaptation guide](docs/host-adaptation.md). React 18 and 19 are accepted; web smoke is not native desktop verification.
- **A restart is needed after installing or updating the plugin**: the compatibility check runs while the profile is composed, not when the plugin is updated. Features that depend on a specific host structure (the right sidebar's panel blur, the official sidebar's "Theme" card) enable themselves only where that structure exists; everything else behaves identically across the range.
- **[deepseek-harness-desktop](https://github.com/anywhere-labs/deepseek-harness-desktop)** — the plugin can run in the desktop host; Windows-only caption-band and native-control styling applies there. Native shell composition is not covered by the current web-host checks.

## Permissions, side effects & boundaries

- **Integration form**: an official Profile Bundle — `package.json` declares `dsh.bundle.patch: ./cordis.patch.yml` (a loader insert layer) and the repository ships ready-to-use prebuilt artifacts (`lib/index.js`, `lib/client.js`). No install scripts, no postinstall, no native binaries, no build step at install time.
- **Filesystem**: the server half reads and writes only inside `<dsh home>/.dsh-any-background-data/` (config, wallpaper, rotation pool, video, font) and touches nothing outside it; config writes are atomic (temp file + rename). These files live on the real disk, so they are **outside generation restore — it neither captures nor rolls them back**; deleting the directory is a full plugin reset.
- **Network**: applying a wallpaper or video URL and daily URL refresh (including URLs from imports) make outbound requests. Only import trusted themes. No telemetry.
- **Shell / native**: none. No `child_process`, no native modules, no dynamically downloaded binaries.
- **HTTP surface**: media, rotation, uploads and RPC share the host's `/dsh-any-background` prefix. No extra listening ports. On both RC hosts, RPC and uploads require the host owner; media GET/HEAD routes remain anonymous. `theme/upload` stages assets before atomically switching the configuration. Limits: 8 MB of import metadata, 100 MB per image or font, 2 GB per video and 40 pool items per side. Browser memory and JSON string limits also apply to large imports and exports.
- **Restart required**: the first install needs a (re)start of `dsh web` to load the client bundle; settings changes afterwards apply live and persist automatically. Changing plugin version requires a restart to pick up the new `lib/client.js`.
- **Tests & verification**: `pnpm run typecheck` (full tsc check), `pnpm run bundle` (tsdown emits `lib/`), and `npm test`, which starts the real host half and round-trips config writes, reads and profiles plus the upload fence. Visual changes go through two further paths: a local mock page that measures computed values, and real `dsh web` testing slider by slider.
- **Known limitations**:
  - The styling relies on stable host DOM markers (such as `[data-sidebar-right-panel]`) and CSS token names. A host restyle of those layers can leave a slider ineffective for its surface — cosmetic only, nothing breaks. The version-specific half of those selectors lives inside its own version folder, so a host revision normally means editing that one file.
  - `-webkit-text-stroke` may clip about 1px at the edge of some single-line ellipsis containers.
  - One rule is a deliberate cross-plugin accommodation: dsh-better-display paints its sticky reading lanes from the token our 「主界面」 opacity owns, so when that plugin is detected its lanes are pinned at a 20% plate + 30px frost outside the sliders. If it ever renames those markers the rule stops matching and its lanes go back to being painted its own way.

## Changelog

### 0.6.3
- Support DSH `0.3.0-rc.4` and `0.4.0-rc.1` with separate plugin-manager surfaces and owner checks for RPC and all four uploads.
- Keep the existing settings directory, light/dark pair, 40-image pools, batch editing, rotation and v4 import/export. No conversion is needed.

### 0.6.2
- Fix a stale tab reverting another page's settings or restoring deleted pool entries. A delayed save now carries only the changed fields. Syncing a tab does not advance a reload-based rotation.
- Serialize media updates and check the file identity before selecting or removing a wallpaper. Restart the host after updating, then reload all open tabs; older tabs cannot save full snapshots over the new settings.

## License

[MIT + NO CLAUDE (MITNC-1.0)](LICENSE). The MIT grant applies to everyone except Anthropic, PBC, its affiliates, and the models, crawlers and automated systems they operate (including Claude and Claude Code), against which all rights are reserved.
