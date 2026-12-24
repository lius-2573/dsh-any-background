import type { RpcResultLike, UploadOutcome, ThemeConfig, RotationItem } from './types'
import type { PairState, ThemeEnvironment } from '../shared/themes'
import { cfg, adoptConfig, setWpUrl, setWpImageUrl, setWpVideoUrl, setWpVideoSnapshot, setBgDark, rWpImage } from './state'
import { adoptHostInfo } from './host-compat/release'

export const RPC_CHANNEL = '/dsh-any-background'
/** Same-origin serve URL of the persisted video (enough for <video src>/fetch). */
export const VIDEO_SERVE_URL = '/dsh-any-background/video'
/** Same-origin serve URL of the persisted wallpaper (native <img> loading). */
export const WALLPAPER_SERVE_URL = '/dsh-any-background/wallpaper'
/** Raw-bytes upload endpoint for the wallpaper slot (no base64 inflation). */
const WALLPAPER_UPLOAD_URL = '/dsh-any-background/wallpaper/upload'
/** HTTP route new videos are POSTed to as raw bytes (see uploadVideo). */
export const VIDEO_UPLOAD_URL = '/dsh-any-background/video/upload'
/** Same-origin serve URL of the persisted custom font (enough for @font-face). */
export const FONT_SERVE_URL = '/dsh-any-background/font'
/** HTTP route custom fonts are POSTed to as raw bytes (see uploadFont). */
export const FONT_UPLOAD_URL = '/dsh-any-background/font/upload'
const RPC_NS = 'dshAnyBackground'
const rpcEndpoint = (method: string): string => `${RPC_NS}/${method}`

let rpcCallFn: ((endpoint: string, payload: unknown) => Promise<RpcResultLike | undefined>) | null = null

/** Serve URL of the machine-local font in the last adopted snapshot. */
export let fontServeUrl: string | null = null
let scope = ''

export function mediaUrl(url: string, token = scope): string {
  return token ? `${url}${url.includes('?') ? '&' : '?'}scope=${encodeURIComponent(token)}` : url
}

export function themeEnvironment(): ThemeEnvironment {
  const now = new Date()
  return { dark: window.matchMedia?.('(prefers-color-scheme: dark)')?.matches ?? false, minutes: now.getHours() * 60 + now.getMinutes() }
}

export function initRpc(call: (endpoint: string, payload: unknown) => Promise<RpcResultLike | undefined>): void {
  rpcCallFn = (endpoint, payload) => call(endpoint, { scope, ...payload as object })
}

export async function rpcCall(method: string, payload: unknown): Promise<unknown> {
  if (!rpcCallFn) return undefined
  try {
    const res = await rpcCallFn(rpcEndpoint(method), payload)
    if (res && res.ok === true) return res.value
    console.warn(`dsh-any-background: rpc "${method}" failed`, res?.error)
    return undefined
  } catch (e) {
    console.warn(`dsh-any-background: rpc "${method}" threw`, e)
    return undefined
  }
}

// Slider drags fire dozens of events per second; coalesce writes to a trailing
// debounce and flush the last pending write on pagehide so a quick close never
// loses it.
const SAVE_DEBOUNCE_MS = 250
let saveTimer: number | undefined

/** Write the config and SURFACE a failed persist. The server answers
 *  `ok:true` with `value:false` when the DISK write failed — the transport
 *  succeeded, so `rpcCall` returns the boolean without a word and every caller
 *  used to assume the save had landed. Retry once after a beat (the common
 *  Windows cause is a transient EBUSY from an antivirus scan holding the
 *  file), then say it in the log so a "settings reverted" report has a trail. */
let lastWrite = Promise.resolve(true)
function writeNow(): Promise<boolean> {
  const payload = { scope, config: structuredClone(cfg) }
  lastWrite = lastWrite.then(async () => {
    if (await rpcCall('writeConfig', payload) === true) return true
    await new Promise(resolve => window.setTimeout(resolve, 1000))
    if (await rpcCall('writeConfig', payload) === true) return true
    console.warn('dsh-any-background: the host could not persist the config — recent settings may be lost on reload')
    return false
  })
  return lastWrite
}

export function saveConfig(): void {
  if (saveTimer !== undefined) window.clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => {
    saveTimer = undefined
    void writeNow()
  }, SAVE_DEBOUNCE_MS)
}

export function flushSave(): Promise<boolean> {
  if (saveTimer === undefined) return lastWrite.then(ok => ok || writeNow())
  window.clearTimeout(saveTimer)
  saveTimer = undefined
  return writeNow()
}

/** Persist the current config immediately (import path — no debounce). */
export function persistConfig(): void {
  window.clearTimeout(saveTimer)
  saveTimer = undefined
  void writeNow()
}

export interface StoredTheme {
  config: ThemeConfig
  pair: PairState | null
  scope: string
  wallpaperUrl: string | null
  wallpaperKey: string | null
  videoUrl: string | null
  fontUrl: string | null
  firstRun: boolean
  rotated: boolean
  host: unknown
}

export async function fetchTheme(method: 'read' | 'peek' | 'selectTheme', args: object = {}): Promise<StoredTheme> {
  const data = await rpcCall(method, { env: themeEnvironment(), ...args }) as StoredTheme | undefined
  if (!data?.config) throw new Error('theme unavailable')
  return data
}

/** Bind every media URL and future write to the same validated server slot. */
export function adoptStoredTheme(d: StoredTheme): void {
  adoptHostInfo(d.host)
  scope = d.scope ?? ''
  adoptConfig(d.config, d.pair ?? null)
  setBgDark(null)
  setWpVideoSnapshot(null)
  setWpImageUrl(d.wallpaperUrl ?? null)
  setWpVideoUrl(d.videoUrl ?? null, cfg.videoMime)
  fontServeUrl = d.fontUrl ?? null
  setWpUrl(cfg.backgroundType === 'image' ? rWpImage() : null)
}

/** Persist a wallpaper (null removes it); one-shot, no debounce. */
export function persistWallpaper(dataUrl: string | null): void {
  void rpcCall('setWallpaper', { dataUrl })
}

/** Persist a background video (null removes it); resolves true once on disk,
 *  so callers only switch playback to the serve URL after acceptance. */
export async function persistVideo(dataUrl: string | null): Promise<boolean> {
  const res = await rpcCall('setVideo', { dataUrl })
  return res === true
}

/** Download a wallpaper from a network URL and persist it into the local slot
 *  (the host replaces wallpaper.jpg). Returns the freshly stored serve URL on
 *  success, or the host's failure message. */
export async function setWallpaperFromUrl(url: string): Promise<{ ok: boolean; wallpaperUrl?: string | null; wallpaperKey?: string | null; error?: string }> {
  if (!rpcCallFn) return { ok: false, error: 'rpc not ready' }
  let res: RpcResultLike | undefined
  try {
    res = await rpcCallFn(rpcEndpoint('setWallpaperUrl'), { url })
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
  if (!res) return { ok: false, error: 'no response' }
  if (res.ok !== true) {
    const err = (res as { error?: { message?: string } }).error
    return { ok: false, error: err?.message ?? 'request failed' }
  }
  const v = res.value as { ok?: boolean; wallpaperUrl?: string | null; wallpaperKey?: string | null; error?: string }
  return v?.ok === true
    ? { ok: true, wallpaperUrl: v.wallpaperUrl ?? null, wallpaperKey: typeof v.wallpaperKey === 'string' ? v.wallpaperKey : null }
    : { ok: false, error: v?.error ?? 'failed' }
}

/** Download a background video from a network URL. The server streams it into
 *  the video slot and returns the resolved MIME for playback via the serve URL. */
export async function setVideoFromUrl(url: string): Promise<{ ok: boolean; mime?: string; error?: string }> {
  if (!rpcCallFn) return { ok: false, error: 'rpc not ready' }
  let res: RpcResultLike | undefined
  try {
    res = await rpcCallFn(rpcEndpoint('setVideoUrl'), { url })
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
  if (!res) return { ok: false, error: 'no response' }
  if (res.ok !== true) {
    const err = (res as { error?: { message?: string } }).error
    return { ok: false, error: err?.message ?? 'request failed' }
  }
  const v = res.value as { ok?: boolean; mime?: string; error?: string }
  return v?.ok === true
    ? { ok: true, mime: v.mime ?? 'video/mp4' }
    : { ok: false, error: v?.error ?? 'failed' }
}

/** Map a refused upload response onto an outcome. The body has to be read: the
 *  node half names the reason there, and an oversized transfer answers
 *  `413 { ok:false, error:'too large', limit:'100 MB' }`. Checking `res.ok`
 *  alone threw that away, so an oversized upload surfaced as a bare failure —
 *  or, on the wallpaper path, as nothing at all. */
async function refusedUpload(res: Response): Promise<UploadOutcome> {
  const body = await res.json().catch(() => null) as { error?: unknown; limit?: unknown } | null
  if (body?.error === 'too large') {
    return {
      ok: false,
      refusal: {
        kind: 'too-large',
        status: res.status,
        limit: typeof body.limit === 'string' ? body.limit : undefined,
      },
    }
  }
  return { ok: false, refusal: { kind: 'http', status: res.status } }
}

/** Localized description of a refusal for the panel's toast. `fallbackKey` is
 *  the caller's own "…upload failed" string, used for anything that is not a
 *  size refusal. */
export function uploadRefusalText(o: UploadOutcome, t: (key: string) => string, fallbackKey: string): string {
  if (o.refusal?.kind === 'too-large') {
    const limit = o.refusal.limit ?? ''
    return t('uploadTooLarge').split('{limit}').join(limit)
  }
  if (o.refusal !== undefined) return `${t(fallbackKey)} (http ${o.refusal.status})`
  return t(fallbackKey)
}

/** Upload a video's raw bytes over HTTP (MIME in Content-Type, body untouched
 *  — no base64 inflation that would blow the RPC body limit on large clips). */
export async function uploadVideo(blob: Blob, mime: string): Promise<UploadOutcome> {
  try {
    const res = await fetch(mediaUrl(VIDEO_UPLOAD_URL), {
      method: 'POST',
      headers: { 'Content-Type': mime || 'application/octet-stream' },
      body: blob,
    })
    return res.ok ? { ok: true } : await refusedUpload(res)
  } catch (e) {
    console.warn('dsh-any-background: video upload failed', e)
    return { ok: false }
  }
}

/** Upload a wallpaper's raw bytes over HTTP — same streaming model as videos,
 *  original pixels preserved, zero base64 round-trips. */
export async function uploadWallpaper(blob: Blob): Promise<UploadOutcome> {
  try {
    const res = await fetch(mediaUrl(WALLPAPER_UPLOAD_URL), {
      method: 'POST',
      headers: { 'Content-Type': blob.type || 'image/jpeg' },
      body: blob,
    })
    if (!res.ok) return await refusedUpload(res)
    // The host also returns the content key of the bytes it just stored; the
    // caller uses it to restore that picture's framing (issue #42). A missing or
    // malformed key only means "no identity", never a failed upload.
    const body = await res.json().catch(() => null) as { wallpaperKey?: unknown } | null
    return typeof body?.wallpaperKey === 'string' ? { ok: true, wallpaperKey: body.wallpaperKey } : { ok: true }
  } catch (e) {
    console.warn('dsh-any-background: wallpaper upload failed', e)
    return { ok: false }
  }
}

/** Upload a custom font's raw bytes over HTTP; resolves the sniffed MIME on
 *  success, or a refusal the caller can report (an oversized font used to be
 *  indistinguishable from a corrupt one). */
export async function uploadFont(blob: Blob): Promise<UploadOutcome & { mime?: string }> {
  try {
    const res = await fetch(FONT_UPLOAD_URL, {
      method: 'POST',
      headers: { 'Content-Type': blob.type || 'application/octet-stream' },
      body: blob,
    })
    if (!res.ok) return await refusedUpload(res)
    const data = await res.json().catch(() => null) as { mime?: string } | null
    return { ok: true, mime: typeof data?.mime === 'string' ? data.mime : 'font/ttf' }
  } catch (e) {
    console.warn('dsh-any-background: font upload failed', e)
    return { ok: false }
  }
}

/** Remove the stored custom font (server deletes every variant + clears the
 *  recorded MIME); resolves true once the slot is empty. */
export async function removeFont(): Promise<boolean> {
  const res = await rpcCall('removeFont', {})
  return res === true
}

// ── Wallpaper rotation RPCs ──────────────────────────────────────────────────

/** Serve URL of one rotation-pool image (the export path fetches its bytes). */
export function rotationFileUrl(file: string, token = scope): string {
  return mediaUrl(`/dsh-any-background/rotation/file?f=${encodeURIComponent(file)}`, token)
}

export interface RotationAddResult { ok: boolean; index?: number; items?: RotationItem[]; error?: string }

/** Add an image (data URL + small thumbnail) to the server-side rotation pool. */
export async function rotationAdd(dataUrl: string, thumb: string): Promise<RotationAddResult> {
  if (!rpcCallFn) return { ok: false, error: 'rpc not ready' }
  try {
    const res = await rpcCallFn(rpcEndpoint('rotationAdd'), { dataUrl, thumb })
    if (res && res.ok === true) return (res.value ?? { ok: false, error: 'no value' }) as RotationAddResult
    return { ok: false, error: (res as { error?: { message?: string } })?.error?.message ?? 'request failed' }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/** Remove a rotation item by index. Returns the updated items list. */
export async function rotationRemove(index: number): Promise<RotationAddResult> {
  if (!rpcCallFn) return { ok: false, error: 'rpc not ready' }
  try {
    const res = await rpcCallFn(rpcEndpoint('rotationRemove'), { index })
    if (res && res.ok === true) return (res.value ?? { ok: false, error: 'no value' }) as RotationAddResult
    return { ok: false, error: (res as { error?: { message?: string } })?.error?.message ?? 'request failed' }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/** Activate a rotation item: the server copies its bytes into the wallpaper
 *  slot and returns the serve URL for immediate display. */
export async function rotationActivate(index: number): Promise<{ ok: boolean; wallpaperUrl?: string; wallpaperKey?: string | null; error?: string }> {
  if (!rpcCallFn) return { ok: false, error: 'rpc not ready' }
  try {
    const res = await rpcCallFn(rpcEndpoint('rotationSet'), { index })
    if (res && res.ok === true) return (res.value ?? { ok: false, error: 'no value' }) as { ok: boolean; wallpaperUrl?: string; wallpaperKey?: string | null; error?: string }
    return { ok: false, error: (res as { error?: { message?: string } })?.error?.message ?? 'request failed' }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}
