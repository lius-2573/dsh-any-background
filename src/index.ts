/**
 * Node half of dsh-any-background: file-backed theme persistence.
 *
 * Owns the `~/.dsh/.dsh-any-background-data/` store and exposes a small RPC
 * surface on the dedicated `/dsh-any-background` channel (never the shared
 * `/api`, so slash commands stay intact).
 *
 *   theme-config.json   settings
 *   wallpaper.jpg       background image
 *   wallpaper.<ext>     background video, named by MIME (mp4/webm/ogv/mov/mkv);
 *                       played over HTTP route /dsh-any-background/video and
 *                       uploaded to /dsh-any-background/video/upload as raw
 *                       bytes — never base64 through the RPC channel.
 */
import { access, copyFile, mkdir, open, readdir, readFile, writeFile, rm, rename, stat } from 'node:fs/promises'
import { randomUUID, createHash } from 'node:crypto'
import { join } from 'node:path'
import { DEFAULT_TASK_HIGHLIGHT, normalizeTaskHighlight } from './shared/task-highlight.ts'
import type { TaskHighlight } from './shared/task-highlight.ts'
import { createReadStream, createWriteStream } from 'node:fs'
import { Readable } from 'node:stream'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { resolveHostInfo, type HostInfo } from './host-compat/detect'
import { UNKNOWN_HOST_INFO } from './host-compat/channel'
import { rotationDue, pickNextRotationIndex, itemOptions, applyBatchPatch, MAX_ROTATION_ITEMS, isRotationInterval, type RotationInterval, type RotationItem, type BgMode, type BatchPatch } from './shared/rotation'
import { normalizePolicy, resolveVariant, themeSides, type PairPolicy, type ThemeEnvironment, type ThemeSide } from './shared/themes'
import { ImportError, stageImport } from './theme-import'
import { mergeSettings, type SettingEdit, type SaveResult } from './shared/settings-changes'

export const name = 'dsh-any-background'
export const inject = ['connection', 'webServer']

const DATA_DIR = '.dsh-any-background-data'
const CONFIG_FILE = 'theme-config.json'
const WALLPAPER_FILE = 'wallpaper.jpg'
// Rotation pool: each candidate wallpaper lives here as its own file; the
// config index stores { file, thumb } entries pointing into this directory.
const ROTATION_DIR = 'rotation'
const VIDEO_ROUTE = '/dsh-any-background/video'
const UPLOAD_ROUTE = '/dsh-any-background/video/upload'
const WALLPAPER_ROUTE = '/dsh-any-background/wallpaper'
const WALLPAPER_UPLOAD_ROUTE = '/dsh-any-background/wallpaper/upload'
const FONT_ROUTE = '/dsh-any-background/font'
const FONT_UPLOAD_ROUTE = '/dsh-any-background/font/upload'
const THEME_UPLOAD_ROUTE = '/dsh-any-background/theme/upload'
/** Serves one rotation-pool image by name (the export path fetches these). */
const ROTATION_FILE_ROUTE = '/dsh-any-background/rotation/file'
const UPLOAD_TMP = 'wallpaper.upload.tmp'
const VIDEO_UPLOAD_TMP = 'video.upload.tmp'
const FONT_UPLOAD_TMP = 'font.upload.tmp'
const VIDEO_DOWNLOAD_TMP = 'video.download.tmp'
const WALLPAPER_UPLOAD_MAX = 100 * 1024 * 1024
const VIDEO_UPLOAD_MAX = 2 * 1024 * 1024 * 1024
// CJK font files routinely reach tens of MB; the cap only guards the drive.
const FONT_UPLOAD_MAX = 100 * 1024 * 1024
// Network-URL wallpaper fetch: cap the download and time it out so a bad link
// can't stall the UI or fill the drive. The video variant streams (never
// buffered whole) with its own, larger caps.
const WALLPAPER_FETCH_MAX = 25 * 1024 * 1024
const WALLPAPER_FETCH_TIMEOUT = 20_000
const VIDEO_FETCH_MAX = 2 * 1024 * 1024 * 1024
const VIDEO_FETCH_TIMEOUT = 60_000
// Once streaming, a hard total-time budget would reject a 2 GB download on
// slower links; watch for inactivity instead (no bytes for this long = dead).
const VIDEO_FETCH_IDLE_TIMEOUT = 60_000

function videoFileName(mime: string | null): string {
  switch (mime) {
    case 'video/mp4': return 'wallpaper.mp4'
    case 'video/webm': return 'wallpaper.webm'
    case 'video/ogg': return 'wallpaper.ogv'
    case 'video/quicktime': return 'wallpaper.mov'
    case 'video/x-matroska': return 'wallpaper.mkv'
    default: return 'wallpaper.video'
  }
}
const VIDEO_CANDIDATES = ['wallpaper.mp4', 'wallpaper.webm', 'wallpaper.ogv', 'wallpaper.mov', 'wallpaper.mkv', 'wallpaper.video']

/** Reverse of videoFileName for the stray-adoption path below: a config that
 *  lost videoMime would otherwise serve the stored file as
 *  application/octet-stream, which no <video> element plays. The legacy
 *  extensionless name keeps null — its container is unknowable from the name. */
function mimeForVideoFile(name: string): string | null {
  switch (name) {
    case 'wallpaper.mp4': return 'video/mp4'
    case 'wallpaper.webm': return 'video/webm'
    case 'wallpaper.ogv': return 'video/ogg'
    case 'wallpaper.mov': return 'video/quicktime'
    case 'wallpaper.mkv': return 'video/x-matroska'
    default: return null
  }
}

/** Font slot: one font owns the slot, named by format like the video slot. */
function fontFileName(mime: string | null): string {
  switch (mime) {
    case 'font/woff2': return 'font.woff2'
    case 'font/woff': return 'font.woff'
    case 'font/otf': return 'font.otf'
    case 'font/ttf': return 'font.ttf'
    default: return 'font.ttf'
  }
}
const FONT_CANDIDATES = ['font.woff2', 'font.woff', 'font.otf', 'font.ttf']

/** Sniff a font's container format from its leading magic bytes (null when the
 *  bytes are not a recognized font — uploads are rejected rather than stored). */
function sniffFontMime(buf: Buffer): string | null {
  if (buf.length >= 4 && buf[0] === 0x77 && buf[1] === 0x4f && buf[2] === 0x46 && buf[3] === 0x32) return 'font/woff2' // 'wOF2'
  if (buf.length >= 4 && buf[0] === 0x77 && buf[1] === 0x4f && buf[2] === 0x46 && buf[3] === 0x46) return 'font/woff' // 'wOFF'
  if (buf.length >= 4 && buf[0] === 0x4f && buf[1] === 0x54 && buf[2] === 0x54 && buf[3] === 0x4f) return 'font/otf' // 'OTTO'
  if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x01 && buf[2] === 0x00 && buf[3] === 0x00) return 'font/ttf'
  return null
}

interface BgState {
  zoom: number; x: number; y: number; iw: number; ih: number
}
interface PartOpacities {
  bg: number; sidebar: number; card: number; input: number
}
interface PartBlurs {
  bg: number; sidebar: number; card: number; settings: number; chat: number; trajectory: number; input: number; panel: number; produced: number; header: number; headerBar: number
}
/** Text-stroke color of one surface group; a preset key plus the free color
 *  used only when the key is 'custom'. */
interface StrokeConfig {
  width: number
  color: 'auto' | 'gray' | 'black' | 'white' | 'theme' | 'custom'
  customColor: string
}
type PartStrokes = Record<keyof PartBlurs, StrokeConfig>
type BackgroundType = 'image' | 'video' | 'mesh' | 'shader' | 'pattern'
type SchemeOverride = 'auto' | 'light' | 'dark'
type GeneratedBgParams =
  | { type: 'mesh'; seed: number; scale: number; intensity: number }
  | { type: 'shader'; preset: 'aurora' | 'nebula' | 'noise' | 'starfield'; speed: number; scale: number; seed: number }
  | { type: 'pattern'; preset: 'dots' | 'waves' | 'poly' | 'rain' | 'contour' | 'meta'; density: number; scale: number; seed: number }

/** Appearance-only snapshot a saved profile restores (wallpaper files are
 *  machine-local and deliberately excluded). */
interface ProfileAppearance {
  color: [number, number, number] | null
  taskHighlight: TaskHighlight
  opacities: PartOpacities
  blurs: PartBlurs
  strokes: PartStrokes
  settingsOpacity: number
  wallpaperOpacity: number
  blur: number
  chatTextOpacity: number
  trajectoryOpacity: number
  panelOpacity: number
  producedOpacity: number
  headerOpacity: number
  headerBarOpacity: number
}
interface ProfileEntry { id: string; name: string; createdAt: string; config: ProfileAppearance }
interface RotationConfig {
  enabled: boolean
  mode: 'shuffle' | 'order'
  interval: RotationInterval
  current: number
  activeFile: string | null
  items: RotationItem[]
  lastRotate: string | null
}
interface ScheduleConfig {
  enabled: boolean
  mode: 'time' | 'system'
  dayProfile: string | null
  nightProfile: string | null
  dayStart: string
  nightStart: string
}
/** Issue #35 ②: daily re-fetch of a URL wallpaper (Bing daily mirrors etc.).
 *  Client-driven: the browser half advances on its 30 s tick and at boot, so a
 *  closed page simply refreshes on the next open. Mutually exclusive with the
 *  rotation pool (both write the wallpaper slot; rotation wins while enabled). */
interface UrlRefreshConfig {
  enabled: boolean
  url: string
  last: string | null
}

export interface ThemeConfig {
  /** Saved HSL theme color; null means "use the system theme". */
  color: [number, number, number] | null
  taskHighlight: TaskHighlight
  opacities: PartOpacities
  blurs: PartBlurs
  strokes: PartStrokes
  settingsOpacity: number
  wallpaperOpacity: number
  blur: number
  /** Placement of the ACTIVE picture. Kept as the one value every render path
   *  reads; `bgStates` below is the memory behind it. */
  bgState: BgState
  /** Per-picture framing, keyed by the wallpaper CONTENT hash (`activeWallpaperKey`)
   *  — not by file name or serve URL, because rotation copies every pool item over
   *  the same `wallpaper.jpg` slot. Switching the pool to B and back to A therefore
   *  restores A's zoom/offset (issue #42); uploading a brand-new picture finds no
   *  entry and starts from the default frame. Bounded by `MAX_BG_STATES`. */
  bgStates: Record<string, BgState>
  videoBgState: BgState
  backgroundType: BackgroundType
  bgMode: BgMode
  videoMime: string | null
  /** MIME of the persisted custom font (null when none stored). */
  fontMime: string | null
  /** Whether the stored custom font is applied to the interface. */
  fontEnabled: boolean
  generatedBg: GeneratedBgParams | null
  regenerateOnReload: boolean
  chatTextOpacity: number
  trajectoryOpacity: number
  /** Opacity of the dsh-better-sidebar workbench panel. */
  panelOpacity: number
  /** Opacity of produced/artifact surfaces (code blocks + highlight chips). */
  producedOpacity: number
  /** Opacity of the header popovers (Agent Team panel + job list). */
  headerOpacity: number
  /** Opacity of the session header bar (the「标题栏」part). */
  headerBarOpacity: number
  /** Who owns the desktop caption strip's chrome ink: 'auto' | 'theme' | 'white' |
   *  'black'. The host half only stores and whitelists it (an unlisted key is dropped
   *  at write time, which is exactly how「标题栏」lost its settings in 0.3.7); the
   *  browser half reads it through `rCaptionInk`. */
  captionInk: 'auto' | 'theme' | 'white' | 'black'
  /** Whether the third-party compatibility pins stay active (see the browser half's
   *  `third-party.ts`): a surface that fills from a token this plugin fades — another
   *  plugin's, not the host's — gets pinned back to a legible density. Like
   *  `fontEnabled`, this is a behavior switch rather than an appearance value, so it is
   *  deliberately NOT in `ProfileAppearance`: applying a look must not silently change
   *  how a third-party plugin renders. */
  protectThirdParty: boolean
  /** Saved appearance profiles (name + appearance snapshot). */
  profiles: ProfileEntry[]
  /** Wallpaper rotation pool + cadence. */
  rotation: RotationConfig
  /** Daily re-fetch of a URL wallpaper (issue #35 ②). */
  urlRefresh: UrlRefreshConfig
  /** Day/night profile auto-switch schedule. */
  schedule: ScheduleConfig
  /** Forced interface scheme ('auto' derives from the color's lightness). */
  schemeOverride: SchemeOverride
  /** Id of the profile last applied (drives schedule no-op detection). */
  activeProfile: string | null
}

// The persisted config shape is declared twice — once here and once in the
// browser half. Exported so tests can assert the two halves declare exactly the
// same keys: a field declared on only one side is dropped by this sanitizer,
// which is precisely how v0.2.8 and v0.2.9 each lost a setting.
export const DEFAULT_CONFIG: ThemeConfig = {
  // Mirror of the browser half's DEFAULT_CONFIG. The v0.2.8 lesson: any
  // default that exists on only one side silently reverts to THIS side's
  // value on the next write, which is exactly how a slider ends up looking
  // like it "saved" and then lost the value.
  color: null,
  taskHighlight: { ...DEFAULT_TASK_HIGHLIGHT },
  opacities: { bg: 0, sidebar: 0.5, card: 0.5, input: 0.5 },
  blurs: { bg: 0, sidebar: 30, card: 30, settings: 30, chat: 30, trajectory: 30, input: 30, panel: 30, produced: 30, header: 30, headerBar: 30 },
  strokes: {
    bg: { width: 0, color: 'auto', customColor: '#808080' },
    sidebar: { width: 0, color: 'auto', customColor: '#808080' },
    card: { width: 0, color: 'auto', customColor: '#808080' },
    settings: { width: 0, color: 'auto', customColor: '#808080' },
    chat: { width: 0, color: 'auto', customColor: '#808080' },
    trajectory: { width: 0, color: 'auto', customColor: '#808080' },
    input: { width: 0, color: 'auto', customColor: '#808080' },
    panel: { width: 0, color: 'auto', customColor: '#808080' },
    produced: { width: 0, color: 'auto', customColor: '#808080' },
    header: { width: 0, color: 'auto', customColor: '#808080' },
    headerBar: { width: 0, color: 'auto', customColor: '#808080' },
  },
  settingsOpacity: 0.5,
  wallpaperOpacity: 1,
  blur: 0,
  bgState: { zoom: 1, x: 0, y: 0, iw: 0, ih: 0 },
  bgStates: {},
  videoBgState: { zoom: 1, x: 0, y: 0, iw: 0, ih: 0 },
  backgroundType: 'image',
  bgMode: 'fit',
  videoMime: null,
  fontMime: null,
  fontEnabled: true,
  generatedBg: null,
  regenerateOnReload: false,
  chatTextOpacity: 0.5,
  trajectoryOpacity: 0.5,
  panelOpacity: 0.5,
  producedOpacity: 0.5,
  headerOpacity: 0.5,
  headerBarOpacity: 0.5,
  captionInk: 'auto',
  protectThirdParty: true,
  profiles: [],
  rotation: { enabled: false, mode: 'shuffle', interval: 'daily', current: 0, activeFile: null, items: [], lastRotate: null },
  urlRefresh: { enabled: false, url: '', last: null },
  schedule: { enabled: false, mode: 'time', dayProfile: null, nightProfile: null, dayStart: '07:00', nightStart: '19:00' },
  schemeOverride: 'auto',
  activeProfile: null,
}

// ── Host version detection ────────────────────────────────────────────────────
// Resolved by the front door in `host-compat/detect.ts` (which reads the release
// out of the running app's own manifest, as pointed at by `ctx.profileContext
// .installAnchor`) and handed to the client half through the `read` payload. The
// client gates per-version behaviour on that verdict and falls back to DOM-shape
// probing whenever the release could not be determined — see `client/host-compat/`.
const dataDir = (): string => dshHomePath(DATA_DIR)
const configPath = (): string => dshHomePath(DATA_DIR, CONFIG_FILE)
/** Only server-issued, validated library ids can own a media directory. No
 *  process-global "current" side: different clients can follow different OSes. */
interface Slot { id: string; side: ThemeSide }
interface Library {
  version: 4
  id: string
  policy: PairPolicy | null
  themes: Partial<Record<ThemeSide, ThemeConfig>>
}
const isLibraryId = (id: unknown): id is string => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id)
const slotToken = ({ id, side }: Slot) => id ? `${id}-${side}` : ''
const mediaRoute = (slot: Slot, route: string) => slot.id ? `${route}?scope=${slotToken(slot)}` : route
const mediaPath = ({ id, side }: Slot, ...parts: string[]) => id
  ? dshHomePath(DATA_DIR, `themes-${id}`, side, ...parts)
  : dshHomePath(DATA_DIR, ...parts)
const wallpaperPath = (slot: Slot): string => mediaPath(slot, WALLPAPER_FILE)
const videoPathFor = (slot: Slot, mime: string | null): string => mediaPath(slot, videoFileName(mime))
const fontPathFor = (mime: string | null): string => dshHomePath(DATA_DIR, fontFileName(mime))

const exists = async (p: string): Promise<boolean> => { try { await access(p); return true } catch { return false } }

/** Read a file's first bytes for magic-number sniffing (null when unreadable). */
const readHead = async (p: string, n: number): Promise<Buffer | null> => {
  try {
    const head = Buffer.alloc(n)
    const fh = await open(p, 'r')
    try {
      const { bytesRead } = await fh.read(head, 0, n, 0)
      return bytesRead === 0 ? null : head.subarray(0, bytesRead)
    } finally {
      await fh.close()
    }
  } catch {
    return null
  }
}

/** Locate the stored video: the recorded MIME decides the expected name; a
 *  legacy extensionless wallpaper.video is renamed on first access. */
async function findVideoFile(slot: Slot): Promise<{ path: string; mime: string | null } | null> {
  const cfg = await readConfig(slot)
  const expected = videoPathFor(slot, cfg.videoMime)
  if (await exists(expected)) return { path: expected, mime: cfg.videoMime }
  for (const name of VIDEO_CANDIDATES) {
    const p = mediaPath(slot, name)
    if (!(await exists(p))) continue
    if (cfg.videoMime !== null && name !== videoFileName(cfg.videoMime)) {
      // Stray file from a lost config write: adopt it via rename.
      try { await rename(p, expected); return { path: expected, mime: cfg.videoMime } } catch { return null }
    }
    if (cfg.videoMime === null) {
      // The config lost the MIME (a corrupt-config reset, a lost write): the
      // extension decides it and the answer is persisted, so the next lookup
      // resolves by name instead of serving the file as an octet stream.
      const mime = mimeForVideoFile(name)
      if (mime !== null) {
        await updateSlot(slot, fresh => { fresh.videoMime ??= mime })
        return { path: p, mime }
      }
    }
    return { path: p, mime: cfg.videoMime }
  }
  return null
}

function clamp(n: unknown, lo: number, hi: number, def: number): number {
  return typeof n === 'number' && isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def
}

/** Locate the stored font: the recorded MIME decides the expected name. A
 *  stray from a lost config write (or one whose recorded MIME no longer
 *  matches the bytes on disk) is adopted by sniffing the file's REAL container
 *  magic — never by trusting its name: the old name-based rename moved woff2
 *  bytes into font.ttf, and the next lookup then served them as font/ttf. The
 *  sniffed answer is renamed into place and persisted, so later lookups
 *  resolve by name (mirrors the video slot's recovery). */
async function findFontFile(): Promise<{ path: string; mime: string } | null> {
  const cfg = fontOwner(await readLibrary())
  if (cfg.fontMime !== null) {
    const expected = fontPathFor(cfg.fontMime)
    if (await exists(expected)) return { path: expected, mime: cfg.fontMime }
  }
  for (const name of FONT_CANDIDATES) {
    const p = dshHomePath(DATA_DIR, name)
    if (!(await exists(p))) continue
    const head = await readHead(p, 4)
    if (head === null) continue
    const sniffed = sniffFontMime(head)
    if (sniffed === null) continue
    const target = fontPathFor(sniffed)
    try {
      if (target !== p) {
        await rm(target, { force: true }) // Windows rename refuses to overwrite
        await rename(p, target)
      }
    } catch {
      return null
    }
    // Record the MIME server-side (mirrors the video slot) so the next lookup
    // resolves by name instead of re-sniffing.
    if (cfg.fontMime !== sniffed) await recordFontMime(sniffed)
    return { path: target, mime: sniffed }
  }
  return null
}

async function fontUrl(): Promise<string | null> {
  return (await findFontFile()) ? FONT_ROUTE : null
}

function normalizeBgState(s: Partial<BgState>): BgState {
  return {
    zoom: clamp(s.zoom, 0.1, 10, 1),
    x: typeof s.x === 'number' && isFinite(s.x) ? s.x : 0,
    y: typeof s.y === 'number' && isFinite(s.y) ? s.y : 0,
    iw: typeof s.iw === 'number' && s.iw > 0 ? s.iw : 0,
    ih: typeof s.ih === 'number' && s.ih > 0 ? s.ih : 0,
  }
}

/** Cap on remembered per-picture framings. The rotation pool allows 40 items and
 *  bots/humans can upload more over a session, so this is a memory bound, not a
 *  promise that every current picture fits. Oldest-first eviction keeps the pool a
 *  user actually rotates most in range (insertion order is JSON order). */
const MAX_BG_STATES = 60
/** Keys are the first 16 hex chars of a SHA-256; a wider shape is accepted so a
 *  future digest length does not silently drop every entry. */
const BG_KEY_RE = /^[0-9a-f]{8,64}$/

/** Validate the per-picture framing map. Entries without an intrinsic size are
 *  indistinguishable from "never framed" and are dropped rather than restored. */
function normalizeBgStates(raw: unknown): Record<string, BgState> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const pairs = Object.entries(raw as Record<string, unknown>)
    .filter(([key, value]) => BG_KEY_RE.test(key) && value !== null && typeof value === 'object' && !Array.isArray(value))
    .map(([key, value]) => [key, normalizeBgState(value as Partial<BgState>)] as const)
    .filter(([, state]) => state.iw > 0 && state.ih > 0)
  const out: Record<string, BgState> = {}
  for (const [key, state] of pairs.slice(-MAX_BG_STATES)) out[key] = state
  return out
}

/** Coerce an unknown persisted value into a valid ThemeConfig, falling back per-field. */
const STROKE_GROUPS = ['bg', 'sidebar', 'card', 'settings', 'chat', 'trajectory', 'input', 'panel', 'produced', 'header', 'headerBar'] as const
const STROKE_COLOR_KEYS = ['auto', 'gray', 'black', 'white', 'theme', 'custom'] as const
const HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/

function normalizeStroke(raw: unknown): StrokeConfig {
  const s = (raw ?? {}) as Partial<StrokeConfig>
  return {
    width: clamp(s.width, 0, 4, 0),
    color: STROKE_COLOR_KEYS.includes(s.color as StrokeConfig['color']) ? s.color as StrokeConfig['color'] : 'auto',
    customColor: typeof s.customColor === 'string' && HEX_RE.test(s.customColor) ? s.customColor : '#808080',
  }
}

function normalizeStrokes(raw: unknown): PartStrokes {
  const s = (raw ?? {}) as Partial<PartStrokes>
  const out = {} as PartStrokes
  for (const k of STROKE_GROUPS) out[k] = normalizeStroke(s[k])
  return out
}

function normalizeConfig(raw: unknown): ThemeConfig {
  const r = (raw ?? {}) as Partial<ThemeConfig> & { opacity?: unknown }
  const c = r.color
  const color: [number, number, number] | null =
    Array.isArray(c) && c.length === 3 && c.every(x => typeof x === 'number' && isFinite(x))
      ? [clamp(c[0], 0, 360, 220), clamp(c[1], 0, 1, 0.55), clamp(c[2], 0, 1, 0.25)]
      : null
  const bgType: BackgroundType = ['image', 'video', 'mesh', 'shader', 'pattern'].includes(r.backgroundType as string)
    ? (r.backgroundType as BackgroundType)
    : DEFAULT_CONFIG.backgroundType
  const bgMode: BgMode = ['fit', 'fill', 'stretch', 'tile', 'center'].includes(r.bgMode as string)
    ? (r.bgMode as BgMode)
    : DEFAULT_CONFIG.bgMode
  const gen = r.generatedBg && typeof r.generatedBg === 'object'
    ? (r.generatedBg as { type?: string })
    : null
  const generatedBg: ThemeConfig['generatedBg'] = gen && gen.type === bgType
    ? normalizeGeneratedBg(r.generatedBg as GeneratedBgParams)
    : null
  // Migration: the legacy single main-interface opacity becomes per-part,
  // keeping the sidebar's former +0.08 offset.
  const legacy = typeof r.opacity === 'number' ? r.opacity : null
  const ops = (r.opacities ?? {}) as Partial<PartOpacities>
  const bl = (r.blurs ?? {}) as Partial<PartBlurs>
  const blurs = {} as PartBlurs
  for (const k of ['bg', 'sidebar', 'card', 'settings', 'chat', 'trajectory', 'input', 'panel', 'produced', 'header', 'headerBar'] as const) {
    blurs[k] = clamp(bl[k], 0, 60, DEFAULT_CONFIG.blurs[k])
  }
  return {
    color,
    taskHighlight: normalizeTaskHighlight(r.taskHighlight),
    opacities: {
      bg: clamp(ops.bg, 0, 1, legacy ?? DEFAULT_CONFIG.opacities.bg),
      sidebar: clamp(ops.sidebar, 0, 1, legacy !== null ? Math.min(1, legacy + 0.08) : DEFAULT_CONFIG.opacities.sidebar),
      card: clamp(ops.card, 0, 1, DEFAULT_CONFIG.opacities.card),
      input: clamp(ops.input, 0, 1, DEFAULT_CONFIG.opacities.input),
    },
    blurs,
    strokes: normalizeStrokes(r.strokes),
    settingsOpacity: clamp(r.settingsOpacity, 0, 1, DEFAULT_CONFIG.settingsOpacity),
    wallpaperOpacity: clamp(r.wallpaperOpacity, 0, 1, DEFAULT_CONFIG.wallpaperOpacity),
    blur: clamp(r.blur, 0, 60, DEFAULT_CONFIG.blur),
    bgState: normalizeBgState((r.bgState ?? {}) as Partial<BgState>),
    bgStates: normalizeBgStates(r.bgStates),
    videoBgState: normalizeBgState((r.videoBgState ?? {}) as Partial<BgState>),
    backgroundType: bgType,
    bgMode,
    videoMime: typeof r.videoMime === 'string' ? r.videoMime : null,
    fontMime: typeof r.fontMime === 'string' ? r.fontMime : null,
    fontEnabled: typeof r.fontEnabled === 'boolean' ? r.fontEnabled : DEFAULT_CONFIG.fontEnabled,
    generatedBg,
    regenerateOnReload: typeof r.regenerateOnReload === 'boolean' ? r.regenerateOnReload : DEFAULT_CONFIG.regenerateOnReload,
    chatTextOpacity: clamp(r.chatTextOpacity, 0, 1, DEFAULT_CONFIG.chatTextOpacity),
    trajectoryOpacity: clamp(r.trajectoryOpacity, 0, 1, DEFAULT_CONFIG.trajectoryOpacity),
    panelOpacity: clamp(r.panelOpacity, 0, 1, DEFAULT_CONFIG.panelOpacity),
    producedOpacity: clamp(r.producedOpacity, 0, 1, DEFAULT_CONFIG.producedOpacity),
    headerOpacity: clamp(r.headerOpacity, 0, 1, DEFAULT_CONFIG.headerOpacity),
    headerBarOpacity: clamp(r.headerBarOpacity, 0, 1, DEFAULT_CONFIG.headerBarOpacity),
    captionInk: r.captionInk === 'theme' || r.captionInk === 'white' || r.captionInk === 'black' ? r.captionInk : 'auto',
    protectThirdParty: typeof r.protectThirdParty === 'boolean' ? r.protectThirdParty : DEFAULT_CONFIG.protectThirdParty,
    profiles: normalizeProfiles(r.profiles),
    rotation: normalizeRotation(r.rotation),
    urlRefresh: normalizeUrlRefresh(r.urlRefresh),
    schedule: normalizeSchedule(r.schedule),
    schemeOverride: r.schemeOverride === 'light' || r.schemeOverride === 'dark' ? r.schemeOverride : 'auto',
    activeProfile: typeof r.activeProfile === 'string' ? r.activeProfile : null,
  }
}

function normalizeGeneratedBg(p: GeneratedBgParams): GeneratedBgParams | null {
  if (p.type === 'mesh') {
    return {
      type: 'mesh',
      seed: typeof p.seed === 'number' ? p.seed : 0,
      scale: clamp(p.scale, 0.3, 3, 1),
      intensity: clamp(p.intensity, 0, 1, 0.6),
    }
  }
  if (p.type === 'shader') {
    return {
      type: 'shader',
      preset: ['aurora', 'nebula', 'noise', 'starfield'].includes(p.preset) ? p.preset : 'aurora',
      speed: clamp(p.speed, 0, 2, 0.3),
      scale: clamp(p.scale, 0.3, 3, 1),
      seed: typeof p.seed === 'number' ? Math.floor(p.seed) : 0,
    }
  }
  if (p.type === 'pattern') {
    return {
      type: 'pattern',
      preset: ['dots', 'waves', 'poly', 'rain', 'contour', 'meta'].includes(p.preset) ? p.preset : 'dots',
      density: clamp(p.density, 0, 1, 0.5),
      scale: clamp(p.scale, 0.3, 3, 1),
      seed: typeof p.seed === 'number' ? Math.floor(p.seed) : 0,
    }
  }
  return null
}

// ── Profiles / rotation / schedule normalization ──────────────────────────────
const MAX_PROFILES = 20
const MAX_THUMB_BYTES = 64 * 1024
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/

/** Coerce an unknown value into a ProfileAppearance (appearance subset only). */
function normalizeProfileAppearance(raw: unknown): ProfileAppearance {
  const a = (raw ?? {}) as Partial<ProfileAppearance>
  const c = a.color
  const ops = (a.opacities ?? {}) as Partial<PartOpacities>
  const bl = (a.blurs ?? {}) as Partial<PartBlurs>
  const blurs = {} as PartBlurs
  for (const k of ['bg', 'sidebar', 'card', 'settings', 'chat', 'trajectory', 'input', 'panel', 'produced', 'header', 'headerBar'] as const) {
    blurs[k] = clamp(bl[k], 0, 60, DEFAULT_CONFIG.blurs[k])
  }
  return {
    color: Array.isArray(c) && c.length === 3 && c.every(x => typeof x === 'number' && isFinite(x))
      ? [clamp(c[0], 0, 360, 220), clamp(c[1], 0, 1, 0.55), clamp(c[2], 0, 1, 0.25)]
      : null,
    taskHighlight: normalizeTaskHighlight(a.taskHighlight),
    opacities: {
      bg: clamp(ops.bg, 0, 1, DEFAULT_CONFIG.opacities.bg),
      sidebar: clamp(ops.sidebar, 0, 1, DEFAULT_CONFIG.opacities.sidebar),
      card: clamp(ops.card, 0, 1, DEFAULT_CONFIG.opacities.card),
      input: clamp(ops.input, 0, 1, DEFAULT_CONFIG.opacities.input),
    },
    blurs,
    strokes: normalizeStrokes(a.strokes),
    settingsOpacity: clamp(a.settingsOpacity, 0, 1, DEFAULT_CONFIG.settingsOpacity),
    wallpaperOpacity: clamp(a.wallpaperOpacity, 0, 1, DEFAULT_CONFIG.wallpaperOpacity),
    blur: clamp(a.blur, 0, 60, DEFAULT_CONFIG.blur),
    chatTextOpacity: clamp(a.chatTextOpacity, 0, 1, DEFAULT_CONFIG.chatTextOpacity),
    trajectoryOpacity: clamp(a.trajectoryOpacity, 0, 1, DEFAULT_CONFIG.trajectoryOpacity),
    panelOpacity: clamp(a.panelOpacity, 0, 1, DEFAULT_CONFIG.panelOpacity),
    producedOpacity: clamp(a.producedOpacity, 0, 1, DEFAULT_CONFIG.producedOpacity),
    headerOpacity: clamp(a.headerOpacity, 0, 1, DEFAULT_CONFIG.headerOpacity),
    headerBarOpacity: clamp(a.headerBarOpacity, 0, 1, DEFAULT_CONFIG.headerBarOpacity),
  }
}

function normalizeProfiles(raw: unknown): ProfileEntry[] {
  if (!Array.isArray(raw)) return []
  const out: ProfileEntry[] = []
  for (const item of raw.slice(0, MAX_PROFILES)) {
    const p = (item ?? {}) as Partial<ProfileEntry>
    if (typeof p.id !== 'string' || p.id.length === 0 || p.id.length > 64) continue
    if (out.some(e => e.id === p.id)) continue
    out.push({
      id: p.id,
      name: typeof p.name === 'string' && p.name.trim() ? p.name.slice(0, 60) : 'Profile',
      createdAt: typeof p.createdAt === 'string' ? p.createdAt : '',
      config: normalizeProfileAppearance(p.config),
    })
  }
  return out
}

/** Rotation items live as files under the rotation dir; only the server
 *  creates those names, so a stored `file` is accepted only when it is a bare
 *  filename with a known image extension (no path traversal). */
function safeRotationFile(name: unknown): string | null {
  if (typeof name !== 'string' || !/^[\w-]+\.(jpg|jpeg|png|gif|webp)$/i.test(name)) return null
  return name
}

function normalizeRotation(raw: unknown): RotationConfig {
  const r = (raw ?? {}) as Partial<RotationConfig>
  const items: RotationItem[] = []
  if (Array.isArray(r.items)) {
    for (const item of r.items.slice(0, MAX_ROTATION_ITEMS)) {
      const it = (item ?? {}) as Partial<RotationItem>
      const file = safeRotationFile(it.file)
      if (file === null) continue
      items.push({
        file,
        thumb: sanitizeThumb(it.thumb), ...itemOptions(it),
      })
    }
  }
  return {
    enabled: r.enabled === true,
    mode: r.mode === 'order' ? 'order' : 'shuffle',
    interval: isRotationInterval(r.interval) ? r.interval : 'daily',
    current: Math.floor(clamp(r.current, 0, Math.max(0, items.length - 1), 0)),
    activeFile: items.find(it => it.file === r.activeFile)?.file ?? null,
    items,
    lastRotate: typeof r.lastRotate === 'string' ? r.lastRotate : null,
  }
}

function normalizeUrlRefresh(raw: unknown): UrlRefreshConfig {
  const r = (raw ?? {}) as Partial<UrlRefreshConfig>
  return {
    enabled: r.enabled === true,
    // The URL is re-fetched by the HOST's own downloader on the client's
    // behalf, so only http(s) passes — the same fence writeWallpaperFromUrl
    // enforces (no data:, no javascript:, nothing the fetch would refuse).
    url: typeof r.url === 'string' && /^https?:\/\//i.test(r.url) ? r.url : '',
    last: typeof r.last === 'string' ? r.last : null,
  }
}

function normalizeSchedule(raw: unknown): ScheduleConfig {
  const r = (raw ?? {}) as Partial<ScheduleConfig>
  return {
    enabled: r.enabled === true,
    mode: r.mode === 'system' ? 'system' : 'time',
    dayProfile: typeof r.dayProfile === 'string' ? r.dayProfile : null,
    nightProfile: typeof r.nightProfile === 'string' ? r.nightProfile : null,
    dayStart: typeof r.dayStart === 'string' && HHMM_RE.test(r.dayStart) ? r.dayStart : DEFAULT_CONFIG.schedule.dayStart,
    nightStart: typeof r.nightStart === 'string' && HHMM_RE.test(r.nightStart) ? r.nightStart : DEFAULT_CONFIG.schedule.nightStart,
  }
}

// Memoized per process: every readConfig/writeConfig call used to re-issue
// the recursive mkdir syscall, and readConfig sits under every video Range
// seek. A failure stays un-memoized so a later call can retry — a transient
// EACCES must not brick persistence for the whole session.
let dirEnsured = false
async function ensureDir(): Promise<void> {
  if (dirEnsured) return
  try {
    await mkdir(dataDir(), { recursive: true })
    dirEnsured = true
  } catch (e) {
    console.warn(`dsh-any-background: cannot create data dir "${dataDir()}"`, e)
  }
}

// Parsed-config cache keyed on (mtime, size): the video/font serve routes and
// the read RPC all resolve their slot through readConfig, and a Range seek on
// a looping video otherwise re-reads and re-parses the JSON on every request.
// Invalidation is mtime-driven, plus an explicit drop in writeConfig below.
let configCacheKey: { mtimeMs: number; size: number; ino: number } | null = null
let configCacheValue: Library | null = null

function dropConfigCache(): void {
  configCacheKey = null
  configCacheValue = null
}

function legacyLibrary(single: ThemeConfig): Library {
  return { version: 4, id: '', policy: null, themes: { single } }
}

function parseLibrary(raw: unknown): Library {
  const doc = raw as Partial<Library> | null
  if (doc?.version !== 4) return legacyLibrary(normalizeConfig(raw))
  if (!isLibraryId(doc.id)) throw new Error('invalid theme library id')
  const policy = doc.policy === null ? null : normalizePolicy(doc.policy)
  const themes: Library['themes'] = {}
  for (const side of themeSides(policy)) {
    const config = doc.themes?.[side]
    if (!config || typeof config !== 'object') throw new Error(`missing theme: ${side}`)
    themes[side] = normalizeConfig(config)
  }
  return { version: 4, id: doc.id, policy, themes }
}

async function readLibrary(): Promise<Library> {
  await ensureDir()
  const file = configPath()
  // Only a genuine PARSE failure may count as corruption. A stat/read failure
  // — the missing file of a first run, or a transient EBUSY/EPERM while
  // another process holds the file — must never be treated as one: archiving a
  // perfectly good config under a timestamped name makes the next `read` see
  // "no config, first run" and write the defaults over it, which is exactly the
  // silent settings wipe the atomic write above exists to prevent.
  let text: string
  let key: NonNullable<typeof configCacheKey>
  try {
    const st = await stat(file)
    key = { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino }
    if (configCacheKey !== null && configCacheValue !== null
      && configCacheKey.mtimeMs === key.mtimeMs && configCacheKey.size === key.size && configCacheKey.ino === key.ino) {
      return configCacheValue
    }
    text = await readFile(file, 'utf8')
  } catch (error) {
    // A temporary read failure must never become the base for a write.
    dropConfigCache()
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return legacyLibrary(structuredClone(DEFAULT_CONFIG))
  }
  try {
    const parsed = parseLibrary(JSON.parse(text))
    configCacheKey = key
    configCacheValue = parsed
    return parsed
  } catch (e) {
    // Truncated or corrupt JSON (a killed write, a bad editor save). Silently
    // falling back to the defaults would quietly wipe every setting, so archive
    // the bad bytes under a timestamped name first — the user keeps them for
    // manual recovery and the log says what happened.
    try {
      const into = `${file}.corrupt-${Date.now()}`
      await rename(file, into)
      console.warn(`dsh-any-background: theme-config.json was corrupt, archived to "${into}" and reset to defaults`, e)
    } catch {
      // Unmovable file: the defaults below are still the right answer.
    }
    dropConfigCache()
    return legacyLibrary(structuredClone(DEFAULT_CONFIG))
  }
}

// The config shape is declared twice — once here (persistence sanitizer) and
// once in the browser half (the UI's own view of it). A field added to only one
// side is silently dropped by the sanitizer, which makes the matching slider
// look like it "saved" (it stays live in memory) and then revert on the next
// load. Warn once per unknown key so that drift shows up in the host log
// instead of quietly discarding a setting.
const LEGACY_CONFIG_KEYS = new Set(['opacity'])
const warnedConfigKeys = new Set<string>()

function warnUnknownConfigKeys(raw: unknown, normalized: ThemeConfig): void {
  if (raw === null || typeof raw !== 'object') return
  const r = raw as Record<string, unknown>
  const warn = (id: string): void => {
    if (warnedConfigKeys.has(id)) return
    warnedConfigKeys.add(id)
    console.warn(`dsh-any-background: ignoring unknown config field "${id}" (declared in one half only?)`)
  }
  const known = new Set(Object.keys(normalized))
  for (const key of Object.keys(r)) {
    if (known.has(key) || LEGACY_CONFIG_KEYS.has(key)) continue
    warn(key)
  }
  // Nested appearance maps drift the same way (e.g. blurs.produced).
  for (const group of ['blurs', 'opacities', 'strokes'] as const) {
    const got = r[group]
    if (got === null || typeof got !== 'object') continue
    const have = new Set(Object.keys(normalized[group] as unknown as Record<string, unknown>))
    for (const key of Object.keys(got as Record<string, unknown>)) {
      if (!have.has(key)) warn(`${group}.${key}`)
    }
  }
}

// Write through a temp file + same-volume rename: a crash or kill mid-write
// otherwise leaves a truncated JSON on disk, and readConfig's fallback then
// silently resets every setting to the defaults (which is exactly how a
// "my whole theme reverted" report looks). rename() is atomic on the same
// filesystem, so the reader always sees either the old or the new full file.
async function writeLibrary(doc: Library): Promise<boolean> {
  await ensureDir()
  // Neither a failed write nor a read racing the rename may poison the cache.
  dropConfigCache()
  const tmp = `${configPath()}.${randomUUID()}.tmp`
  try {
    // Leave existing single-theme installations in the original flat format.
    await writeFile(tmp, JSON.stringify(doc.id ? doc : doc.themes.single, null, 2), 'utf8')
    await rename(tmp, configPath())
    return true
  } catch (e) {
    console.error(`dsh-any-background: failed to write "${CONFIG_FILE}"`, e)
    // A failed write must not leave a half-written temp file next to the real
    // config: it would be picked up by any later scan of the data directory.
    try { await rm(tmp, { force: true }) } catch { /* best effort */ }
    return false
  } finally {
    dropConfigCache()
  }
}

// Serialize the read-modify-rename, not downloads. Late writes from another
// generation (including a delayed slider save) cannot replace a new import.
let pendingWrite = Promise.resolve(true)
function changeLibrary(id: string, change: (doc: Library) => Library | null | Promise<Library | null>): Promise<boolean> {
  pendingWrite = pendingWrite.then(async () => {
    const doc = await readLibrary()
    if (doc.id !== id) return false
    const next = await change(doc)
    if (next === null) return false
    return next === doc || writeLibrary(next)
  }).catch(e => { console.error('dsh-any-background: could not update themes', e); return false })
  return pendingWrite
}

function identifySlot(doc: Library, token: unknown): Slot | null {
  for (const side of themeSides(doc.policy)) {
    const slot = { id: doc.id, side }
    if (slotToken(slot) === (token ?? '')) return slot
  }
  return null
}

async function readConfig(slot: Slot): Promise<ThemeConfig> {
  const doc = await readLibrary()
  const cfg = doc.themes[slot.side]
  if (doc.id !== slot.id || !cfg) throw new Error('theme replaced; reload the page')
  return cfg
}

// In-place media replacements may leave every config field unchanged. Include
// their generation in the cheap revision check, without storing it in exports.
const mediaRev = new Map<ThemeSide, string>()
function revision(doc: Library, side: ThemeSide): string {
  return createHash('sha256').update(JSON.stringify([
    doc.id, side, doc.policy, doc.themes[side], mediaRev.get(side),
  ])).digest('hex')
}

function withConfig(doc: Library, side: ThemeSide, config: ThemeConfig): Library {
  return { ...doc, themes: { ...doc.themes, [side]: normalizeConfig(config) } }
}

/** Take the copy INSIDE the queue. Mutators may stage a file first, but must
 * never carry an earlier readConfig result across the queue boundary. */
function updateSlot(slot: Slot, edit: (draft: ThemeConfig, doc: Library) => void | false | Promise<void | false>): Promise<boolean> {
  return changeLibrary(slot.id, async doc => {
    const draft = structuredClone(doc.themes[slot.side]!)
    if (await edit(draft, doc) === false) return null
    return withConfig(doc, slot.side, draft)
  })
}

interface SettingsWrite { revision?: string; edits?: SettingEdit[]; config?: ThemeConfig; wallpaperKey?: string | null }

async function writeSettings(slot: Slot, args: SettingsWrite): Promise<SaveResult> {
  const result: SaveResult = { status: 'conflict' }
  // An old tab left open across a plugin upgrade sends only {config}. Never
  // let that snapshot restore a removed item or erase another tab's settings.
  if (!args || typeof args.revision !== 'string') return result
  const ok = await changeLibrary(slot.id, async doc => {
    const current = doc.themes[slot.side]!
    const stale = args.revision !== revision(doc, slot.side)
    let config: ThemeConfig | null
    if (args.edits !== undefined) {
      config = mergeSettings(current, args.edits)
      if (!config || config.profiles.length > MAX_PROFILES) return null
      if (args.edits.some(e => e.key === 'bgState' || e.key === 'color')
        && args.wallpaperKey !== await activeWallpaperKey(slot)) return null
    } else {
      // Explicit whole-config replacements require a matching snapshot.
      if (stale || !args.config || typeof args.config !== 'object') return null
      config = normalizeConfig(args.config)
      warnUnknownConfigKeys(args.config, config)
    }
    const next = withConfig(doc, slot.side, config)
    result.status = 'failed'
    result.revision = revision(next, slot.side)
    result.refresh = stale
    return next
  })
  if (ok) result.status = 'saved'
  return result
}

// Custom font bytes are machine-local, not embedded in a portable theme. Only
// the enable switch belongs to each side; the actual file format is shared.
const fontOwner = (doc: Library) => doc.themes.single ?? doc.themes.light!
async function recordFontMime(fontMime: string | null, tmp?: string): Promise<boolean> {
  return changeLibrary((await readLibrary()).id, async doc => {
    if (tmp || fontMime === null) {
      const target = fontMime && fontPathFor(fontMime)
      if (tmp && target) await rename(tmp, target)
      for (const name of FONT_CANDIDATES) {
        const p = dshHomePath(DATA_DIR, name)
        if (p !== target) await rm(p, { force: true })
      }
    }
    const themes = { ...doc.themes }
    for (const side of themeSides(doc.policy)) {
      themes[side] = { ...themes[side]!, fontMime }
      mediaRev.set(side, randomUUID())
    }
    return { ...doc, themes }
  })
}

/** The wallpaper slot is served over HTTP (never shipped as base64 inside the
 *  read RPC): the browser decodes it natively through the same pipeline as any
 *  <img>, so boot only transfers a tiny URL instead of the whole image. */
async function wallpaperServeUrl(slot: Slot): Promise<string | null> {
  try {
    return (await stat(wallpaperPath(slot))).size > 0 ? mediaRoute(slot, WALLPAPER_ROUTE) : null
  } catch {
    return null
  }
}

/** Content identity of the active wallpaper (issue #42).
 *
 *  The serve URL is constant and rotation copies every pool item over the same
 *  `wallpaper.jpg`, so neither the URL nor the file name can tell two pictures
 *  apart. The bytes can: a SHA-256 prefix is stable across A → B → A even though
 *  the slot's mtime/size are rewritten on every copy. Cached by stat stamp so a
 *  boot with a multi-MB wallpaper hashes once, not on every `read`. */
let wallpaperKeyCache: { stamp: string; key: string } | null = null
async function activeWallpaperKey(slot: Slot): Promise<string | null> {
  try {
    const st = await stat(wallpaperPath(slot))
    if (st.size === 0) return null
    const stamp = `${slotToken(slot)}:${st.ino}:${st.mtimeMs}:${st.size}`
    if (wallpaperKeyCache?.stamp === stamp) return wallpaperKeyCache.key
    const hash = createHash('sha256')
    await new Promise<void>((resolve, reject) => {
      const stream = createReadStream(wallpaperPath(slot))
      stream.on('data', chunk => hash.update(chunk))
      stream.on('error', reject)
      stream.on('end', () => resolve())
    })
    const key = hash.digest('hex').slice(0, 16)
    wallpaperKeyCache = { stamp, key }
    return key
  } catch {
    return null
  }
}

/** Persist a wallpaper (null removes it); false keeps the previous file. */
async function writeWallpaper(slot: Slot, dataUrl: string | null): Promise<boolean> {
  await ensureDir()
  try {
    if (dataUrl === null) return replaceWallpaper(slot, () => rm(wallpaperPath(slot), { force: true }))
    const bytes = decodeImageDataUrl(dataUrl)
    if (!bytes) return false
    return replaceWallpaper(slot, () => writeFile(wallpaperPath(slot), bytes))
  } catch (e) {
    console.error(`dsh-any-background: failed to write "${WALLPAPER_FILE}"`, e)
    return false
  }
}

/** Sniff an image's MIME from its leading magic bytes (defaults to JPEG). */
function sniffImageMime(buf: Buffer): string {
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.length >= 6 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif'
  if (buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'image/webp'
  return 'image/jpeg'
}

/** True when the leading bytes are a container the serve route knows how to
 *  sniff. The Content-Type only reflects what the server claims; validating the
 *  bytes themselves rejects a mislabeled or hostile payload with a clear error
 *  instead of persisting a file that renders as a broken image. */
function isImageBytes(buf: Buffer): boolean {
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true
  if (buf.length >= 6 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return true
  if (buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return true
  return false
}

/** Download a wallpaper from a network URL and persist it into the local
 *  wallpaper.jpg slot (replacing whatever was stored), so type switches and
 *  rotation keep working through the single active slot. The response carries
 *  the serve URL, never the bytes. null removes the wallpaper.
 *  Returns { ok, wallpaperUrl?, wallpaperKey?, error? }. */
async function writeWallpaperFromUrl(slot: Slot, url: string | null, refresh?: string): Promise<{ ok: boolean; wallpaperUrl?: string | null; wallpaperKey?: string | null; refreshedAt?: string; error?: string }> {
  if (refresh !== undefined && refresh !== revision(await readLibrary(), slot.side)) return { ok: false, error: 'stale' }
  if (url === null) {
    const ok = await writeWallpaper(slot, null)
    return { ok, wallpaperUrl: null, error: ok ? undefined : 'remove failed' }
  }
  let u: URL
  try { u = new URL(url) } catch { return { ok: false, error: 'invalid url' } }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: 'unsupported scheme' }
  let res: Response
  try {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), WALLPAPER_FETCH_TIMEOUT)
    try { res = await fetch(url, { redirect: 'follow', signal: ctl.signal }) }
    finally { clearTimeout(timer) }
  } catch (e) {
    return { ok: false, error: e instanceof Error && e.name === 'AbortError' ? 'timeout' : 'network error' }
  }
  if (!res.ok) return { ok: false, error: `http ${res.status}` }
  const ct = res.headers.get('content-type') ?? ''
  if (ct && !/^image\//.test(ct)) return { ok: false, error: 'not an image' }
  let buf: Buffer
  try {
    const arr = await res.arrayBuffer()
    if (arr.byteLength === 0) return { ok: false, error: 'empty response' }
    if (arr.byteLength > WALLPAPER_FETCH_MAX) return { ok: false, error: 'too large' }
    buf = Buffer.from(arr)
  } catch {
    return { ok: false, error: 'read failed' }
  }
  // The declared Content-Type said image/*, but the bytes must agree: a
  // mismatched or hostile payload gets a clear error instead of a slot that
  // later renders as a broken image.
  if (!isImageBytes(buf)) return { ok: false, error: 'not an image' }
  // A daily download started by a background tab may finish after another
  // page changed the source. Check the revision AGAIN at the commit point.
  const refreshedAt = refresh !== undefined ? new Date().toISOString() : undefined
  const ok = await replaceWallpaper(slot, () => writeFile(wallpaperPath(slot), buf), refresh, refreshedAt)
  if (!ok) return { ok: false, error: refresh === undefined ? 'write failed' : 'stale' }
  return { ok: true, wallpaperUrl: mediaRoute(slot, WALLPAPER_ROUTE), wallpaperKey: await activeWallpaperKey(slot), refreshedAt }
}

// ── Wallpaper rotation pool ───────────────────────────────────────────────────
// Each candidate wallpaper is its own file under rotation/; the config's
// rotation.items holds { file, thumb } entries. Advancing copies the chosen
// file over wallpaper.jpg, so every downstream path (boot restore, theme
// export, color extraction) keeps working through the single active slot.

const rotationDir = (slot: Slot): string => mediaPath(slot, ROTATION_DIR)

async function ensureRotationDir(slot: Slot): Promise<void> {
  try { await mkdir(rotationDir(slot), { recursive: true }) } catch { /* read paths tolerate absence */ }
}

function replaceWallpaper(slot: Slot, publish: () => Promise<void>, refresh?: string, refreshedAt?: string): Promise<boolean> {
  return updateSlot(slot, async (cfg, doc) => {
    if (refresh !== undefined && (refresh !== revision(doc, slot.side) || !cfg.urlRefresh.enabled || cfg.rotation.enabled)) return false
    await publish()
    wallpaperKeyCache = null
    mediaRev.set(slot.side, randomUUID())
    cfg.rotation.activeFile = null
    cfg.bgState = cfg.bgStates[await activeWallpaperKey(slot) ?? ''] ?? DEFAULT_CONFIG.bgState
    if (refreshedAt) cfg.urlRefresh.last = refreshedAt
  })
}

function imageExtFor(mime: string): string {
  if (mime === 'image/png') return 'png'
  if (mime === 'image/gif') return 'gif'
  if (mime === 'image/webp') return 'webp'
  return 'jpg'
}

/** Accept only an inline base64 image data URL (same fence as writeWallpaper). */
function decodeImageDataUrl(dataUrl: unknown): Buffer | null {
  if (typeof dataUrl !== 'string') return null
  const m = /^data:image\/[a-zA-Z0-9.+-]+;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl)
  if (!m) return null
  const buf = Buffer.from(m[1]!, 'base64')
  return buf.length <= WALLPAPER_UPLOAD_MAX && isImageBytes(buf) ? buf : null
}

/** Persist a thumbnail string only when it is a small inline image data URL. */
function sanitizeThumb(thumb: unknown): string {
  return typeof thumb === 'string' && thumb.startsWith('data:image/') && thumb.length <= MAX_THUMB_BYTES ? thumb : ''
}

async function handleRotationAdd(slot: Slot, payload: unknown): Promise<{ ok: boolean; index?: number; items?: RotationItem[]; error?: string }> {
  const buf = decodeImageDataUrl((payload as { dataUrl?: unknown } | null)?.dataUrl)
  if (buf === null) return { ok: false, error: 'invalid image' }
  const thumb = sanitizeThumb((payload as { thumb?: unknown } | null)?.thumb)
  await ensureDir()
  await ensureRotationDir(slot)
  // Millisecond timestamp + random suffix: two tabs adding in the same
  // millisecond must not overwrite each other's pool file.
  const file = `wp-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}.${imageExtFor(sniffImageMime(buf))}`
  let items: RotationItem[] = []
  const ok = await updateSlot(slot, async cfg => {
    items = cfg.rotation.items
    if (items.length >= MAX_ROTATION_ITEMS) return false
    await writeFile(mediaPath(slot, ROTATION_DIR, file), buf, { flag: 'wx' })
    items.push({ file, thumb })
  })
  return ok ? { ok, index: items.length - 1, items } : { ok, error: 'add failed' }
}

async function handleRotationRemove(slot: Slot, payload: unknown): Promise<{ ok: boolean; items?: RotationItem[]; error?: string }> {
  const { index, file } = payload as { index: number; file: string }
  let items: RotationItem[] = []
  const ok = await updateSlot(slot, cfg => {
    const rot = cfg.rotation
    if (!Number.isInteger(index) || !file || rot.items[index]?.file !== file) return false
    rot.items.splice(index, 1)
    if (rot.activeFile === file) rot.activeFile = null
    if (rot.current >= index) rot.current = Math.max(0, rot.current - 1)
    items = rot.items
  })
  if (!ok) return { ok, error: 'pool changed' }
  await rm(mediaPath(slot, ROTATION_DIR, file), { force: true }).catch(() => {})
  return { ok, items }
}

/** Activate a rotation item: copy its bytes over the active wallpaper slot and
 *  return the serve URL so the client applies it live (bytes never round-trip
 *  through the RPC response). */
interface PickRequest { index: number; file: string; auto?: boolean; due?: boolean; lastRotate?: string | null }
async function handleRotationSet(slot: Slot, pick?: PickRequest) {
  // No request means a boot advance. A deadline shared by two pages may be
  // consumed only once. Never rely on the index of a stale, re-ordered pool.
  let wallpaperKey: string | null = null
  let lastRotate: string | null = null
  let error = 'pool changed'
  const ok = await updateSlot(slot, async cfg => {
    const rot = cfg.rotation
    if ((!pick || pick.due) && !rotationDue(rot)) return false
    const index = pick ? pick.index : pickNextRotationIndex(rot)
    const item = rot.items[index]
    if (!Number.isInteger(index) || !item || (pick && pick.file !== item.file)) return false
    if (pick?.auto && (item.excluded || pick.lastRotate !== rot.lastRotate)) return false
    error = 'file missing'
    await copyFile(mediaPath(slot, ROTATION_DIR, item.file), wallpaperPath(slot))
    wallpaperKeyCache = null
    error = 'config write failed'
    wallpaperKey = await activeWallpaperKey(slot)
    cfg.bgState = cfg.bgStates[wallpaperKey ?? ''] ?? DEFAULT_CONFIG.bgState
    cfg.backgroundType = 'image'
    cfg.color = item.color ?? cfg.color
    rot.current = index
    rot.activeFile = item.file
    if (!pick || pick.auto || !rot.lastRotate) rot.lastRotate = new Date().toISOString()
    lastRotate = rot.lastRotate
  })
  return ok ? { ok, wallpaperUrl: mediaRoute(slot, WALLPAPER_ROUTE), wallpaperKey, lastRotate } : { ok, error }
}

/** Replace the whole rotation pool from an imported theme (v3 export): each
 *  entry's bytes are written under the name the exported config's metadata
 *  already points at, unused files are left for the orphan sweep,
 *  and the config's item list is rebuilt. Wholesale replacement matches import
 *  semantics — the rotation state lands exactly as it left the source machine
 *  (a v2 export could not carry pool bytes, so its entries pointed at files
 *  that never travelled and every activation failed with 'file missing'). */
async function handleRotationRestore(slot: Slot, payload: unknown): Promise<{ ok: boolean; items?: RotationItem[]; error?: string }> {
  const raw = (payload as { items?: unknown } | null)?.items
  if (!Array.isArray(raw)) return { ok: false, error: 'invalid payload' }
  if (raw.length > MAX_ROTATION_ITEMS) return { ok: false, error: 'too many items' }
  const entries: Array<RotationItem & { buf: Buffer }> = []
  for (const it of raw) {
    const e = (it ?? {}) as { file?: unknown; thumb?: unknown; dataUrl?: unknown }
    const file = safeRotationFile(e.file)
    if (file === null) return { ok: false, error: 'invalid file name' }
    if (entries.some(x => x.file === file)) continue
    const buf = decodeImageDataUrl(e.dataUrl)
    if (buf === null) return { ok: false, error: 'invalid image' }
    entries.push({ file, thumb: sanitizeThumb(e.thumb), ...itemOptions(e), buf })
  }
  await ensureDir()
  await ensureRotationDir(slot)
  const items = entries.map(({ buf: _bytes, ...item }) => item)
  const ok = await updateSlot(slot, async (cfg, doc) => {
    if ((payload as SettingsWrite).revision !== revision(doc, slot.side)) return false
    // Never sweep a live directory before its replacement has committed.
    for (const e of entries) await writeFile(mediaPath(slot, ROTATION_DIR, e.file), e.buf)
    cfg.rotation.items = items
    mediaRev.set(slot.side, randomUUID())
  })
  if (!ok) return { ok, error: 'restore failed' }
  return { ok: true, items }
}

async function videoUrl(slot: Slot): Promise<string | null> {
  return (await findVideoFile(slot)) ? mediaRoute(slot, VIDEO_ROUTE) : null
}

/** Guess a video MIME from the URL's path extension (fallback for servers that
 *  send no precise Content-Type). */
function videoMimeFromUrl(u: URL): string | null {
  const p = u.pathname.toLowerCase()
  if (/\.(mp4|m4v)$/.test(p)) return 'video/mp4'
  if (/\.webm$/.test(p)) return 'video/webm'
  if (/\.(ogg|ogv)$/.test(p)) return 'video/ogg'
  if (/\.(mov|qt)$/.test(p)) return 'video/quicktime'
  if (/\.(mkv|mk3d|mka)$/.test(p)) return 'video/x-matroska'
  return null
}

/** Download a background video from a network URL and store it in the video
 *  slot (streamed to a temp file — never buffered whole), then record the MIME
 *  in the config so findVideoFile/serve resolve immediately. */
async function writeVideoFromUrl(slot: Slot, url: string | null): Promise<{ ok: boolean; mime?: string; error?: string }> {
  if (url === null) return { ok: false, error: 'invalid url' }
  let u: URL
  try { u = new URL(url) } catch { return { ok: false, error: 'invalid url' } }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: 'unsupported scheme' }
  let res: Response
  try {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), VIDEO_FETCH_TIMEOUT)
    try { res = await fetch(url, { redirect: 'follow', signal: ctl.signal }) }
    finally { clearTimeout(timer) }
  } catch (e) {
    return { ok: false, error: e instanceof Error && e.name === 'AbortError' ? 'timeout' : 'network error' }
  }
  if (!res.ok) return { ok: false, error: `http ${res.status}` }
  let mime = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
  if (mime === '' || mime === 'application/octet-stream' || mime === 'binary/octet-stream') {
    mime = videoMimeFromUrl(u) ?? 'video/mp4'
  }
  if (!mime.startsWith('video/')) return { ok: false, error: 'not a video' }
  const declared = Number(res.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > VIDEO_FETCH_MAX) return { ok: false, error: 'too large' }
  await ensureDir()
  const tmp = mediaPath(slot, `${randomUUID()}.${VIDEO_DOWNLOAD_TMP}`)
  try {
    if (res.body === null) return { ok: false, error: 'empty response' }
    const out = createWriteStream(tmp)
    let received = 0
    let failed = false
    const nodeStream = Readable.fromWeb(res.body as any)
    // The 2 GB cap makes a hard total-time budget meaningless on slower links;
    // arm an inactivity watchdog that refreshes on every chunk instead.
    let idle: NodeJS.Timeout | null = null
    const clearIdle = (): void => { if (idle !== null) { clearTimeout(idle); idle = null } }
    const pokeIdle = (): void => {
      clearIdle()
      idle = setTimeout(() => { nodeStream.destroy(); fail() }, VIDEO_FETCH_IDLE_TIMEOUT)
    }
    const fail = (): void => {
      if (failed) return
      failed = true
      clearIdle()
      out.destroy()
      rmWhenClosed(out, tmp)
    }
    nodeStream.on('data', (chunk: Buffer) => {
      pokeIdle()
      received += chunk.byteLength
      if (received > VIDEO_FETCH_MAX) {
        nodeStream.destroy()
        fail()
      }
    })
    nodeStream.on('end', clearIdle)
    nodeStream.on('aborted', fail)
    nodeStream.on('error', fail)
    out.on('error', fail)
    pokeIdle()
    await new Promise<void>((resolve, reject) => {
      nodeStream.pipe(out)
      out.on('finish', () => resolve())
      out.on('close', () => { if (failed) reject(new Error('download failed')) })
      nodeStream.on('error', () => reject(new Error('download failed')))
    })
    if (failed) return { ok: false, error: 'read failed' }
    if (!await replaceVideo(slot, mime, target => rename(tmp, target))) throw new Error('video commit failed')
    return { ok: true, mime }
  } catch (e) {
    console.error('dsh-any-background: failed to download the background video', e)
    void rm(tmp, { force: true })
    return { ok: false, error: e instanceof Error && e.message === 'download failed' ? 'read failed' : 'write failed' }
  }
}

// Serialize publication, not the upload/download. Otherwise a second page's
// cleanup can delete the winner's bytes while leaving its MIME in the config.
function replaceVideo(slot: Slot, mime: string | null, publish?: (target: string) => Promise<void>): Promise<boolean> {
  return updateSlot(slot, async cfg => {
    const target = mime && videoPathFor(slot, mime)
    if (target && publish) await publish(target)
    for (const name of VIDEO_CANDIDATES) {
      const p = mediaPath(slot, name)
      if (p !== target) await rm(p, { force: true })
    }
    cfg.videoMime = mime
    mediaRev.set(slot.side, randomUUID())
  })
}

async function writeVideo(slot: Slot, dataUrl: string | null): Promise<boolean> {
  if (dataUrl === null) return replaceVideo(slot, null)
  const m = /^data:(video\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl)
  if (!m) return false
  return replaceVideo(slot, m[1]!, target => writeFile(target, Buffer.from(m[2]!, 'base64')))
}

/** Drop a partial upload's temp file once its sink is really closed. Windows
 *  refuses to unlink a file that still has an open handle, so removing it in the
 *  same tick as `out.destroy()` silently fails and leaves the aborted transfer
 *  on disk (up to the full limit) until some later upload overwrites it. */
function rmWhenClosed(out: any, tmp: string): void {
  const drop = (): void => { void rm(tmp, { force: true }) }
  if (out.closed === true) drop()
  else out.once('close', drop)
}

/** Reject an oversized upload with a real status and tear the transfer down.
 *  The bare req.destroy()+fail() path left the client holding a network error
 *  with no way to tell "too large" from "connection died". The body is machine
 *  readable (`error` + the enforced `limit`) so the panel can phrase the
 *  refusal in the user's own language, with `message` kept for logs. */
function rejectOversizedUpload(req: any, res: any, fail: () => void, limit: string): void {
  try {
    res.writeHead(413, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'too large', limit, message: `too large (limit ${limit})` }))
  } catch { /* response already sent */ }
  fail()
  try { req.destroy() } catch { /* already gone */ }
}

/** Stream the stored video: correct MIME, no caching, Range answers so the
 *  browser can seek (snapshot capture does). */
async function serveVideo(req: any, res: any, slot: Slot): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    // A POST here means the exact-matched upload route is missing from this
    // process (old build): tell the user to restart instead of a bare 405.
    res.writeHead(405, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'video route only serves GET/HEAD; uploads need the plugin upload route — restart the web server to load it' }))
    return
  }
  try {
    const found = await findVideoFile(slot)
    if (found === null) {
      res.writeHead(404)
      res.end('no background video stored')
      return
    }
    const st = await stat(found.path)
    const mime = found.mime ?? 'application/octet-stream'
    const baseHeaders = { 'Content-Type': mime, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' }
    const range = typeof req.headers.range === 'string' ? req.headers.range.trim() : ''
    const m = /^bytes=(\d*)-(\d*)$/.exec(range)
    if (m !== null && (m[1] !== '' || m[2] !== '')) {
      let start: number
      let end: number
      if (m[1] === '') {
        const suffix = parseInt(m[2]!, 10)
        start = Math.max(0, st.size - suffix)
        end = st.size - 1
      } else {
        start = parseInt(m[1]!, 10)
        end = m[2] !== '' ? Math.min(parseInt(m[2]!, 10), st.size - 1) : st.size - 1
      }
      if (start >= st.size || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}` })
        res.end()
        return
      }
      res.writeHead(206, { ...baseHeaders, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 })
      if (req.method === 'HEAD') { res.end(); return }
      createReadStream(found.path, { start, end }).pipe(res)
      return
    }
    res.writeHead(200, { ...baseHeaders, 'Content-Length': st.size })
    if (req.method === 'HEAD') { res.end(); return }
    createReadStream(found.path).pipe(res)
  } catch (e) {
    console.error('dsh-any-background: failed to serve the background video', e)
    try { res.writeHead(500); res.end() } catch { /* response already sent */ }
  }
}

/** Accept a raw video upload (POST): pipe the body into a temp file, then
 *  rename it into the MIME-derived slot. Aborted transfers clean up. */
async function handleVideoUpload(req: any, res: any, slot: Slot): Promise<void> {
  if (req.method !== 'POST') {
    res.writeHead(405)
    res.end()
    return
  }
  const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : ''
  const mime = contentType.split(';')[0]!.trim()
  if (!mime.startsWith('video/')) {
    req.resume()
    res.writeHead(415, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'unsupported media type, expected video/*' }))
    return
  }
  try {
    await ensureDir()
    // Own temp file: a concurrent wallpaper upload must not corrupt this one.
    const tmp = mediaPath(slot, `${randomUUID()}.${VIDEO_UPLOAD_TMP}`)
    const out = createWriteStream(tmp)
    let received = 0
    let failed = false
    const fail = () => {
      if (failed) return
      failed = true
      out.destroy()
      rmWhenClosed(out, tmp)
    }
    req.on('aborted', fail)
    req.on('error', fail)
    req.on('data', (chunk: Buffer) => {
      // Idempotent: the destroy below needs a moment, and every chunk that
      // still arrives would otherwise re-send the 413 on a finished response.
      if (failed) return
      received += chunk.byteLength
      if (received > VIDEO_UPLOAD_MAX) rejectOversizedUpload(req, res, fail, '2 GB')
    })
    out.on('error', () => {
      fail()
      try { res.writeHead(500); res.end() } catch { /* response already sent */ }
    })
    req.pipe(out)
    out.on('finish', async () => {
      if (failed) return
      try {
        if (!await replaceVideo(slot, mime, target => rename(tmp, target))) throw new Error('video commit failed')
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      } catch (e) {
        console.error('dsh-any-background: failed to finalize the uploaded video', e)
        void rm(tmp, { force: true })
        try { res.writeHead(500); res.end() } catch { /* response already sent */ }
      }
    })
  } catch (e) {
    console.error('dsh-any-background: failed to accept the video upload', e)
    try { res.writeHead(500); res.end() } catch { /* response already sent */ }
  }
}

/** Stream the stored wallpaper: sniffed MIME, no caching (uploads and rotation
 *  replace the file in place). */
async function serveWallpaper(req: any, res: any, slot: Slot): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'wallpaper route only serves GET/HEAD' }))
    return
  }
  try {
    const st = await stat(wallpaperPath(slot))
    if (st.size === 0) {
      res.writeHead(404)
      res.end()
      return
    }
    // Stream just the first 16 bytes so MIME sniffing never pulls a multi-MB
    // wallpaper into memory.
    const head = await readHead(wallpaperPath(slot), 16)
    if (head === null) {
      res.writeHead(404)
      res.end('no wallpaper stored')
      return
    }
    const mime = sniffImageMime(head)
    res.writeHead(200, { 'Content-Type': mime, 'Content-Length': st.size, 'Cache-Control': 'no-store' })
    if (req.method === 'HEAD') { res.end(); return }
    createReadStream(wallpaperPath(slot)).pipe(res)
  } catch {
    res.writeHead(404)
    res.end('no wallpaper stored')
  }
}

/** Accept a raw wallpaper upload (POST): pipe the body straight into the
 *  wallpaper slot — no base64 inflation, original pixels preserved. */
async function handleWallpaperUpload(req: any, res: any, slot: Slot): Promise<void> {
  if (req.method !== 'POST') {
    res.writeHead(405)
    res.end()
    return
  }
  const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : ''
  const mime = contentType.split(';')[0]!.trim()
  if (!mime.startsWith('image/')) {
    req.resume()
    res.writeHead(415, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'unsupported media type, expected image/*' }))
    return
  }
  try {
    await ensureDir()
    const tmp = mediaPath(slot, `${randomUUID()}.${UPLOAD_TMP}`)
    const out = createWriteStream(tmp)
    let received = 0
    let failed = false
    const fail = () => {
      if (failed) return
      failed = true
      out.destroy()
      rmWhenClosed(out, tmp)
    }
    req.on('aborted', fail)
    req.on('error', fail)
    out.on('error', () => {
      fail()
      try { res.writeHead(500); res.end() } catch { /* response already sent */ }
    })
    req.on('data', (chunk: Buffer) => {
      // Idempotent (see the video upload above).
      if (failed) return
      received += chunk.byteLength
      if (received > WALLPAPER_UPLOAD_MAX) rejectOversizedUpload(req, res, fail, '100 MB')
    })
    req.pipe(out)
    out.on('finish', async () => {
      if (failed) return
      try {
        if (received === 0) {
          fail()
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'empty upload' }))
          return
        }
        // The declared Content-Type said image/*, but the bytes must agree —
        // the same fence as writeWallpaperFromUrl and the font upload, so a
        // mislabeled or hostile body is refused instead of persisted (the
        // serve route would re-sniff it later, but the stored slot would
        // render as a broken image either way).
        const head = await readHead(tmp, 12)
        if (head === null || !isImageBytes(head)) {
          await rm(tmp, { force: true })
          res.writeHead(415, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'not an image' }))
          return
        }
        if (!await replaceWallpaper(slot, () => rename(tmp, wallpaperPath(slot)))) throw new Error('wallpaper commit failed')
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, wallpaperUrl: mediaRoute(slot, WALLPAPER_ROUTE), wallpaperKey: await activeWallpaperKey(slot) }))
      } catch (e) {
        console.error('dsh-any-background: failed to finalize the wallpaper upload', e)
        void rm(tmp, { force: true })
        try { res.writeHead(500); res.end() } catch { /* response already sent */ }
      }
    })
  } catch (e) {
    console.error('dsh-any-background: failed to accept the wallpaper upload', e)
    try { res.writeHead(500); res.end() } catch { /* response already sent */ }
  }
}

/** Serve one rotation-pool image by its `?f=<name>` query. The name goes
 *  through the same pattern fence the config sanitizer uses (bare file name
 *  with a known image extension), so there is no path traversal; unfenced like
 *  the other image serve routes (an <img> fetch carries no auth headers). */
async function serveRotationFile(req: any, res: any, slot: Slot): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405)
    res.end()
    return
  }
  let name: string | null = null
  try {
    name = safeRotationFile(new URL(req.url ?? '/', 'http://localhost').searchParams.get('f'))
  } catch {
    name = null
  }
  if (name === null) {
    res.writeHead(400)
    res.end('invalid file name')
    return
  }
  try {
    const p = mediaPath(slot, ROTATION_DIR, name)
    const st = await stat(p)
    const head = await readHead(p, 12)
    if (head === null) throw new Error('unreadable')
    res.writeHead(200, { 'Content-Type': sniffImageMime(head), 'Content-Length': st.size, 'Cache-Control': 'no-store' })
    if (req.method === 'HEAD') { res.end(); return }
    createReadStream(p).pipe(res)
  } catch {
    res.writeHead(404)
    res.end('no such rotation image')
  }
}

/** Stream the stored custom font: sniffed MIME, no caching (uploads replace
 *  the file in place). Fonts need no Range support — the browser fetches once. */
async function serveFont(req: any, res: any): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'font route only serves GET/HEAD' }))
    return
  }
  try {
    const found = await findFontFile()
    if (found === null) {
      res.writeHead(404)
      res.end('no custom font stored')
      return
    }
    const st = await stat(found.path)
    res.writeHead(200, { 'Content-Type': found.mime, 'Content-Length': st.size, 'Cache-Control': 'no-store' })
    if (req.method === 'HEAD') { res.end(); return }
    createReadStream(found.path).pipe(res)
  } catch (e) {
    console.error('dsh-any-background: failed to serve the custom font', e)
    try { res.writeHead(500); res.end() } catch { /* response already sent */ }
  }
}

/** Accept a raw font upload (POST): pipe the body into a temp file, sniff the
 *  container format from its magic bytes (rejecting anything that is not a
 *  recognizable font), then rename it into the format-derived slot and record
 *  the MIME in the config so serve/find resolve immediately. */
async function handleFontUpload(req: any, res: any): Promise<void> {
  if (req.method !== 'POST') {
    res.writeHead(405)
    res.end()
    return
  }
  try {
    await ensureDir()
    const tmp = dshHomePath(DATA_DIR, `${randomUUID()}.${FONT_UPLOAD_TMP}`)
    const out = createWriteStream(tmp)
    let received = 0
    let failed = false
    const fail = () => {
      if (failed) return
      failed = true
      out.destroy()
      rmWhenClosed(out, tmp)
    }
    req.on('aborted', fail)
    req.on('error', fail)
    out.on('error', () => {
      fail()
      try { res.writeHead(500); res.end() } catch { /* response already sent */ }
    })
    req.on('data', (chunk: Buffer) => {
      // Idempotent (see the video upload above).
      if (failed) return
      received += chunk.byteLength
      if (received > FONT_UPLOAD_MAX) rejectOversizedUpload(req, res, fail, '100 MB')
    })
    req.pipe(out)
    out.on('finish', async () => {
      if (failed) return
      try {
        if (received === 0) {
          fail()
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'empty upload' }))
          return
        }
        // Sniff the true container from the leading bytes: the browser's
        // Content-Type only reflects the file picker's guess.
        const head = await new Promise<Buffer>((resolve, reject) => {
          const chunks: Buffer[] = []
          const s = createReadStream(tmp, { start: 0, end: 15 })
          s.on('data', (c: Buffer) => chunks.push(c))
          s.on('end', () => resolve(Buffer.concat(chunks)))
          s.on('error', reject)
        })
        const mime = sniffFontMime(head)
        if (mime === null) {
          fail()
          res.writeHead(415, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'not a font (expected ttf/otf/woff/woff2)' }))
          return
        }
        if (!await recordFontMime(mime, tmp)) throw new Error('font commit failed')
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, fontUrl: FONT_ROUTE, mime }))
      } catch (e) {
        console.error('dsh-any-background: failed to finalize the font upload', e)
        void rm(tmp, { force: true })
        try { res.writeHead(500); res.end() } catch { /* response already sent */ }
      }
    })
  } catch (e) {
    console.error('dsh-any-background: failed to accept the font upload', e)
    try { res.writeHead(500); res.end() } catch { /* response already sent */ }
  }
}

const NS = 'dshAnyBackground'
const RPC_CHANNEL = '/dsh-any-background'
const RPC_BODY_MAX = 300 * 1024 * 1024

/** Only a boot read advances 'reload'; exporting and switching must never do so. */
async function themeSnapshot(doc: Library, env: ThemeEnvironment, hostInfo: Promise<HostInfo>, boot: boolean, requested?: unknown) {
  const side = doc.policy === null ? 'single'
    : requested === 'light' || requested === 'dark' ? requested : resolveVariant(doc.policy, env)
  const slot: Slot = { id: doc.id, side }
  const rotated = boot && rotationDue(doc.themes[side]!.rotation) && (await handleRotationSet(slot)).ok
  // A concurrent media operation (including MIME recovery below) may change
  // the config during lookup. Retry the *read*, never the boot advance.
  for (let attempt = 0; attempt < 4; attempt++) {
    const barrier = pendingWrite
    await barrier
    const latest = await readLibrary()
    if (latest.id !== slot.id || (requested == null && latest.policy && resolveVariant(latest.policy, env) !== side)) {
      return themeSnapshot(latest, env, hostInfo, false, requested)
    }
    const [wallpaperUrl, wallpaperKey, vidUrl, fntUrl, host, stored] = await Promise.all([
      wallpaperServeUrl(slot), activeWallpaperKey(slot), videoUrl(slot), fontUrl(), hostInfo, exists(configPath()),
    ])
    if (barrier !== pendingWrite) continue
    return {
      config: latest.themes[side]!, revision: revision(latest, side), host, rotated, firstRun: !stored,
      wallpaperUrl, wallpaperKey, videoUrl: vidUrl, fontUrl: fntUrl,
      scope: slotToken(slot), pair: latest.policy ? { ...latest.policy, id: latest.id, active: side } : null,
    }
  }
  throw new Error('theme changed while reading; retry')
}

/** Dispatch one decoded RPC method to the matching persistence routine and
 *  return the wire `result` half of the server-response envelope. */
async function handleRpcMethod(
  endpoint: string,
  payload: unknown,
  hostInfo: Promise<HostInfo>,
): Promise<{ ok: boolean; value?: unknown; error?: { code: string; message: string; details: object } }> {
  const method = endpoint.slice(`${NS}/`.length)
  try {
    const args = (payload ?? {}) as SettingsWrite & { scope?: unknown; env?: ThemeEnvironment; patch?: unknown; targets?: unknown; side?: unknown; refresh?: string }
    await pendingWrite
    const doc = await readLibrary()
    const env = args.env ?? { dark: false, minutes: 0 }
    if (method === 'read') return { ok: true, value: await themeSnapshot(doc, env, hostInfo, true) }
    if (method === 'sync') {
      const side = doc.policy ? resolveVariant(doc.policy, env) : 'single'
      return { ok: true, value: args.revision === revision(doc, side) ? null : await themeSnapshot(doc, env, hostInfo, false) }
    }
    const slot = identifySlot(doc, args.scope)
    if (!slot && method === 'writeConfig') return { ok: true, value: { status: 'conflict' } }
    if (!slot) return { ok: false, error: { code: 'stale-theme', message: 'theme replaced; reload the page', details: {} } }
    switch (method) {
      case 'peek':
        return { ok: true, value: await themeSnapshot(doc, env, hostInfo, false, args.side) }
      case 'selectTheme': {
        if (!doc.policy) return { ok: true, value: false }
        if (args.patch && typeof args.patch === 'object') {
          const patch = args.patch
          const saved = await changeLibrary(doc.id, latest => ({ ...latest, policy: normalizePolicy({ ...latest.policy, ...patch }) }))
          if (!saved) return { ok: true, value: false }
        }
        return { ok: true, value: await themeSnapshot(await readLibrary(), env, hostInfo, false) }
      }
      case 'batchThemes': {
        const { targets, patch } = args
        if (!doc.policy || !Array.isArray(targets) || !targets.length || !targets.every(t => t === 'light' || t === 'dark')
          || !patch || typeof patch !== 'object') return { ok: true, value: false }
        return { ok: true, value: await changeLibrary(doc.id, latest => {
          const themes = { ...latest.themes }
          for (const side of ['light', 'dark'] as const) {
            if (targets.includes(side)) themes[side] = applyBatchPatch(themes[side]!, patch as BatchPatch)
          }
          return { ...latest, themes }
        }) }
      }
      case 'writeConfig':
        return { ok: true, value: await writeSettings(slot, args) }
      case 'setWallpaper':
        return { ok: true, value: await writeWallpaper(slot, ((payload as { dataUrl?: unknown } | null)?.dataUrl ?? null) as string | null) }
      case 'setVideo':
        return { ok: true, value: await writeVideo(slot, ((payload as { dataUrl?: unknown } | null)?.dataUrl ?? null) as string | null) }
      case 'setWallpaperUrl':
        return { ok: true, value: await writeWallpaperFromUrl(slot, ((payload as { url?: unknown } | null)?.url ?? null) as string | null, args.refresh) }
      case 'setVideoUrl':
        return { ok: true, value: await writeVideoFromUrl(slot, ((payload as { url?: unknown } | null)?.url ?? null) as string | null) }
      case 'rotationAdd':
        return { ok: true, value: await handleRotationAdd(slot, payload) }
      case 'rotationRemove':
        return { ok: true, value: await handleRotationRemove(slot, payload) }
      case 'rotationSet':
        return { ok: true, value: await handleRotationSet(slot, (payload ?? {}) as PickRequest) }
      case 'rotationRestore':
        return { ok: true, value: await handleRotationRestore(slot, payload) }
      case 'removeFont':
        return { ok: true, value: await recordFontMime(null) }
      default:
        return { ok: false, error: { code: 'dsh-any-background/bad-request', message: `unknown endpoint ${endpoint}`, details: { issues: [] } } }
    }
  } catch (e) {
    return { ok: false, error: { code: 'dsh-any-background/internal', message: e instanceof Error ? e.message : String(e), details: {} } }
  }
}

/** The only commit point is the config rename. Never call rotationRestore on
 *  either live pool while parsing the other's media. */
async function handleThemeUpload(req: any, res: any, slot: Slot, hostInfo: Promise<HostInfo>): Promise<void> {
  if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
  const id = randomUUID().replaceAll('-', '')
  const root = dshHomePath(DATA_DIR, `themes-${id}`)
  let committed = false
  try {
    const staged = await stageImport(req, root, {
      imageMax: WALLPAPER_UPLOAD_MAX, videoMax: VIDEO_UPLOAD_MAX, isImage: isImageBytes,
      videoFile: videoFileName, normalize: normalizeConfig,
    })
    const font = await findFontFile()
    for (const side of themeSides(staged.policy)) staged.themes[side]!.fontMime = font?.mime ?? null
    const doc: Library = { version: 4, id, ...staged }
    committed = await changeLibrary(slot.id, () => doc)
    if (!committed) throw new Error('theme commit failed')
    const query = new URL(req.url, 'http://localhost').searchParams
    const env = { dark: query.get('dark') === 'true', minutes: Number(query.get('minutes')) }
    const snapshot = await themeSnapshot(doc, env, hostInfo, false)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(snapshot))
    // Only our own previous generation, never the legacy data root or fonts.
    if (isLibraryId(slot.id)) void rm(dshHomePath(DATA_DIR, `themes-${slot.id}`), { recursive: true, force: true }).catch(() => {})
  } catch (e) {
    const invalid = e instanceof ImportError || e instanceof SyntaxError
    if (!invalid) console.error('dsh-any-background: theme import failed', e)
    const limit = e instanceof ImportError ? e.limit : undefined
    req.resume()
    res.writeHead(limit ? 413 : invalid ? 400 : 500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: limit ? 'too large' : 'import failed', limit }))
  } finally {
    if (!committed) await rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

// ── Startup sweep ─────────────────────────────────────────────────────────────
// Crash leftovers and orphans the write paths cannot clean themselves:
//   · *.upload.tmp / video.download.tmp — a killed process leaves them behind
//     (the failure paths only run while the process is alive);
//   · theme-config.json.corrupt-<ts> — archived bad configs accumulate
//     forever; keep the newest few for manual recovery, drop the rest;
//   · rotation/ files the config no longer references — a pool write whose
//     config write failed (or a corrupt-config reset) strands them permanently.
// The sweep runs only at plugin load, before any user action. An unreferenced
// rotation file must also be older than the grace window, so a pool add whose
// config write is still in flight on another tab never loses its bytes.
const KEEP_CORRUPT_ARCHIVES = 3
const ORPHAN_GRACE_MS = 10 * 60 * 1000

async function sweepTemps(dir: string, names: string[]) {
  for (const name of names) {
    if (!/^(?:[a-f0-9-]{36}\.(?:(?:wallpaper|font|video)\.upload|video\.download)|theme-config\.json\.[a-f0-9-]{36})\.tmp$/.test(name)) continue
    const p = join(dir, name)
    if (Date.now() - (await stat(p)).mtimeMs >= ORPHAN_GRACE_MS) await rm(p, { force: true })
  }
}

async function sweepDataDir(): Promise<void> {
  try {
    const entries = await readdir(dataDir())
    await sweepTemps(dataDir(), entries)
    for (const name of entries) {
      if (name === UPLOAD_TMP || name === VIDEO_UPLOAD_TMP || name === FONT_UPLOAD_TMP || name === VIDEO_DOWNLOAD_TMP) {
        await rm(dshHomePath(DATA_DIR, name), { force: true })
      }
    }
    // Newest-first by mtime; everything past the keep-count goes.
    const corrupts: Array<{ name: string; mtime: number }> = []
    for (const name of entries) {
      if (!/^theme-config\.json\.corrupt-\d+$/.test(name)) continue
      try {
        const st = await stat(dshHomePath(DATA_DIR, name))
        corrupts.push({ name, mtime: st.mtimeMs })
      } catch { /* vanished mid-sweep */ }
    }
    corrupts.sort((a, b) => b.mtime - a.mtime)
    for (const c of corrupts.slice(KEEP_CORRUPT_ARCHIVES)) {
      await rm(dshHomePath(DATA_DIR, c.name), { force: true })
    }
    const doc = await readLibrary()
    if (!await exists(configPath())) return // missing/archived config: keep the media recoverable
    for (const side of themeSides(doc.policy)) {
      const slot = { id: doc.id, side }
      if (slot.id) await sweepTemps(mediaPath(slot), await readdir(mediaPath(slot)))
      if (!(await exists(rotationDir(slot)))) continue
      const referenced = new Set(doc.themes[side]!.rotation.items.map(it => it.file))
      const now = Date.now()
      for (const name of await readdir(rotationDir(slot))) {
        if (referenced.has(name)) continue
        const p = mediaPath(slot, ROTATION_DIR, name)
        try {
          if (now - (await stat(p)).mtimeMs < ORPHAN_GRACE_MS) continue
        } catch { continue }
        await rm(p, { force: true })
      }
    }
  } catch {
    // A sweep failure is never worth failing the boot over.
  }
}

export function apply(ctx: any): void {
  // Clean crash leftovers before anything else touches the data dir.
  pendingWrite = pendingWrite.then(async () => { await sweepDataDir(); return true })
  // The host release is decided once, here, from the anchor the running app was
  // composed with (`installAnchor` is that app's own package.json). A detection
  // that throws must not take the `read` RPC down with it — that is the call the
  // UI restores the whole theme from — so the failure answer is `unknown`, which
  // sends the client half back to DOM-shape probing.
  const profile = typeof ctx.get === 'function' ? ctx.get('profileContext') : ctx.profileContext
  const hostInfo: Promise<HostInfo> = resolveHostInfo(profile?.installAnchor).catch(e => {
    console.warn('dsh-any-background: host release detection failed, falling back to DOM probing', e)
    return UNKNOWN_HOST_INFO
  })
  // Register every route inside a connection+webServer-injected scope, exactly
  // as the connection plugin mounts its own `/api` transport. Doing this
  // synchronously in `apply` fails with "cannot get property webServer without
  // inject" on hosts where webServer is not yet resolvable at apply time.
  // The RPC channel is mounted here directly through `webServer.register`
  // (rather than `connection.rpc.handle`, whose effect binds to the connection
  // service's own context), mirroring the working `/api` route. Modern hosts
  // authenticate in WebServer and pass the admitted peer to the handler.
  ctx.inject(['connection', 'webServer'], (webCtx: any) => {
    // Route auth verifies the connection, not ownership of this host's files.
    // Even `read` can advance the wallpaper pool. Prefer the admitted peer;
    // only a legacy connection with no peer API uses the rejection-only fence.
    const ownerRejection = (peer: unknown): number | undefined => {
      const principal = (peer as { principal?: { kind?: unknown } } | null)?.principal
      return principal?.kind === 'owner' ? undefined : 403
    }
    const requestRejection = (req: any, peer: unknown): number | undefined => {
      if (peer !== undefined) return ownerRejection(peer)
      if (typeof webCtx.connection.admit === 'function') {
        const admission = webCtx.connection.admit(req)
        return 'rejection' in admission ? admission.rejection : ownerRejection(admission.peer)
      }
      if (typeof webCtx.connection.requestRejection === 'function') return webCtx.connection.requestRejection(req)
      return 503 // No admitted peer and no authentication capability.
    }
    webCtx.effect(
      () => webCtx.webServer.register({
        kind: 'prefix',
        path: RPC_CHANNEL,
        auth: 'required',
        handler: async (req: any, res: any, peer: unknown) => {
          const rejection = requestRejection(req, peer)
          if (rejection !== undefined) {
            res.writeHead(rejection)
            res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
            return
          }
          if (req.method !== 'POST') {
            res.writeHead(405, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: { code: 'dsh-any-background/bad-request', message: 'expected POST', details: {} } }))
            return
          }
          // Byte-carrying payloads (video / wallpaper / font uploads) stream to
          // disk over their own HTTP routes; this channel carries JSON only.
          // Reject an oversized declared length BEFORE buffering it into memory:
          // the in-loop cap below still guards a lying or chunked sender.
          const declaredLen = Number(req.headers['content-length'] ?? '')
          if (Number.isFinite(declaredLen) && declaredLen > RPC_BODY_MAX) {
            res.writeHead(413, { 'Content-Type': 'application/json', connection: 'close' })
            res.end(JSON.stringify({ ok: false, error: { code: 'dsh-any-background/too-large', message: `body exceeds ${RPC_BODY_MAX} bytes; uploads must use the binary routes`, details: {} } }))
            return
          }
          const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
          const endpoint = pathname.startsWith(`${RPC_CHANNEL}/`) ? pathname.slice(RPC_CHANNEL.length + 1) : undefined
          if (endpoint === undefined || endpoint.length === 0) {
            res.writeHead(404)
            res.end()
            return
          }
          const chunks: Buffer[] = []
          let received = 0
          for await (const chunk of req) {
            const buf = chunk as Buffer
            received += buf.byteLength
            if (received > RPC_BODY_MAX) {
              res.writeHead(413, { connection: 'close' })
              res.end()
              req.destroy()
              return
            }
            chunks.push(buf)
          }
          let env: { type?: unknown; rpcId?: unknown; method?: unknown; payload?: unknown }
          try {
            env = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: { code: 'dsh-any-background/bad-request', message: 'body is not JSON', details: {} } }))
            return
          }
          if (env === null || typeof env !== 'object' || env.type !== 'client-request' || typeof env.rpcId !== 'string' || typeof env.method !== 'string') {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: { code: 'dsh-any-background/bad-request', message: 'invalid client-request envelope', details: {} } }))
            return
          }
          if (env.method !== endpoint) {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ type: 'server-response', rpcId: env.rpcId, result: { ok: false, error: { code: 'dsh-any-background/bad-request', message: `method ${env.method} does not match endpoint ${endpoint}`, details: { issues: [] } } } }))
            return
          }
          const result = await handleRpcMethod(endpoint, env.payload, hostInfo)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ type: 'server-response', rpcId: env.rpcId, result }))
        },
      }),
      'dsh-any-background: rpc channel',
    )
    // Longest prefix wins over the RPC channel's shorter one; exact beats
    // prefix, so uploads land in the upload handler even though UPLOAD_ROUTE
    // sits inside VIDEO_ROUTE. Effects auto-dispose with the injected scope.
    // The GET/HEAD serve routes stay open (the browser's <img>/<video> fetches
    // carry no auth headers); the POST upload routes get the same Host/Origin
    // fence as the RPC channel so a stray cross-origin page cannot write files.
    const fenceUpload = (handler: (req: any, res: any) => Promise<void>) => (req: any, res: any, peer: unknown): void => {
      const rejection = requestRejection(req, peer)
      if (rejection !== undefined) {
        res.writeHead(rejection)
        res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
        return
      }
      void handler(req, res)
    }
    // Capture a validated slot once per request, including long-running uploads
    // and Range requests. An old tab must never write into a replacement pair.
    const scoped = (handler: (req: any, res: any, slot: Slot) => Promise<void>) => async (req: any, res: any) => {
      const token = new URL(req.url ?? '/', 'http://localhost').searchParams.get('scope')
      const slot = identifySlot(await readLibrary(), token)
      if (!slot) { req.resume(); res.writeHead(409); res.end('theme replaced'); return }
      await handler(req, res, slot)
    }
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: THEME_UPLOAD_ROUTE, auth: 'required', handler: fenceUpload(scoped((req, res, slot) => handleThemeUpload(req, res, slot, hostInfo))) }),
      'dsh-any-background: theme import route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'prefix', path: VIDEO_ROUTE, auth: 'anonymous', handler: scoped(serveVideo) }),
      'dsh-any-background: video route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: UPLOAD_ROUTE, auth: 'required', handler: fenceUpload(scoped(handleVideoUpload)) }),
      'dsh-any-background: upload route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'prefix', path: WALLPAPER_ROUTE, auth: 'anonymous', handler: scoped(serveWallpaper) }),
      'dsh-any-background: wallpaper route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: WALLPAPER_UPLOAD_ROUTE, auth: 'required', handler: fenceUpload(scoped(handleWallpaperUpload)) }),
      'dsh-any-background: wallpaper upload route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'prefix', path: ROTATION_FILE_ROUTE, auth: 'anonymous', handler: scoped(serveRotationFile) }),
      'dsh-any-background: rotation file route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'prefix', path: FONT_ROUTE, auth: 'anonymous', handler: serveFont }),
      'dsh-any-background: font route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: FONT_UPLOAD_ROUTE, auth: 'required', handler: fenceUpload(handleFontUpload) }),
      'dsh-any-background: font upload route',
    )
  })
}
