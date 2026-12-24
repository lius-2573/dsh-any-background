import type { RpcResultLike, UploadOutcome, ThemeConfig, RotationItem } from './types'
import type { PairState, ThemeEnvironment } from '../shared/themes'
import { cfg, adoptConfig, setWpUrl, setWpImageUrl, setWpVideoUrl, setWpVideoSnapshot, setBgDark, rWpImage, rActiveBgKey } from './state'
import { settingsDiff, type SaveResult } from '../shared/settings-changes'
import { applyBatchPatch, type BatchPatch } from '../shared/rotation'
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
  rpcCallFn = (endpoint, payload) => {
    const result = call(endpoint, { scope, ...payload as object })
    if (!mediaOperations.has(endpoint)) return result
    return trackMedia(result, r => r?.ok === true && (r.value === true || r.value?.ok === true))
  }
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

// A baseline belongs to ONE adoption, even if a later import or switch selects
// the same side again. Never derive the diff from a new read: that would turn
// remote-only changes into local edits in the opposite direction.
interface Editor { base: ThemeConfig; revision: string; first: boolean; conflict: boolean }
let editor: Editor | undefined
let activity = 0
let writing = 0
let onChange: ((local: boolean, refresh: boolean) => void) | undefined
const SAVE_DEBOUNCE_MS = 250
let saveTimer: number | undefined
let lastWrite = Promise.resolve(true)

function changedElsewhere(): boolean { return editor?.conflict ?? false }
export function announceChange(): void { onChange?.(true, false) }
export function requestSync(): void { onChange?.(false, true) }

const mediaOperations = new Set(['setWallpaper', 'setWallpaperUrl', 'setVideo', 'setVideoUrl', 'rotationAdd', 'rotationRemove', 'rotationSet', 'removeFont'].map(rpcEndpoint))
async function trackMedia<T>(request: Promise<T>, accepted: (r: T) => boolean): Promise<T> {
  activity++
  writing++
  try {
    const result = await request
    if (accepted(result)) announceChange()
    return result
  } finally { writing-- }
}

// The server already committed these values through a dedicated operation.
// A subsequent edit (e.g. exclude a just-added image, undo a batch change)
// must be compared against that result, not the last full boot snapshot.
export function acceptPool(items: RotationItem[]): void {
  if (editor) editor.base.rotation.items = structuredClone(items)
}
export function acceptBatch(patch: BatchPatch): void {
  if (editor) editor.base = applyBatchPatch(editor.base, patch)
}
export function acceptFrame(color?: ThemeConfig['color']): void {
  if (!editor) return
  editor.base.bgState = { ...cfg.bgState }
  if (color) editor.base.color = [...color]
}

/** An authenticated keepalive uses the same envelope and origin as normal
 * RPC. Only the small, final slider patch needs to outlive this document. */
async function sendEdits(payload: object, leaving: boolean): Promise<SaveResult | undefined> {
  if (leaving) {
    const method = rpcEndpoint('writeConfig')
    const body = JSON.stringify({ type: 'client-request', rpcId: 'flush', method, payload })
    if (new Blob([body]).size < 60 * 1024) {
      try {
        const res = await fetch(`${RPC_CHANNEL}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true })
        return (await res.json()).result?.value
      } catch { return undefined }
    }
  }
  return await rpcCall('writeConfig', payload) as SaveResult | undefined
}

export function writeNow(config = cfg, leaving = false): Promise<boolean> {
  const owner = editor
  // Also protects a new client connected to a pre-patch host: never send a
  // patch to an old writeConfig which would treat it as an empty snapshot.
  if (!owner?.revision || owner.conflict) return Promise.resolve(false)
  const snapshot = structuredClone(config), token = scope, wallpaperKey = rActiveBgKey()
  activity++
  writing++
  lastWrite = lastWrite.then(async () => {
    if (owner !== editor || owner.conflict) return false
    // Construct after the previous acknowledgement, not at enqueue time.
    const edits = settingsDiff(owner.base, snapshot)
    if (!edits.length && !owner.first) return true
    const payload = { scope: token, revision: owner.revision, edits, wallpaperKey }
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await new Promise(resolve => window.setTimeout(resolve, 1000))
      if (owner !== editor) return false
      const result = await sendEdits(payload, leaving)
      if (owner !== editor) return false
      if (result?.status === 'saved' && result.revision) {
        owner.base = snapshot
        owner.first = false
        if (!result.refresh) owner.revision = result.revision
        onChange?.(true, !!result.refresh)
        return true
      }
      if (result?.status === 'conflict') {
        owner.conflict = true
        window.dispatchEvent(new Event('dsh-any-background:conflict'))
        requestSync()
        return false // a conflict is NOT a transient I/O error
      }
    }
    console.warn('dsh-any-background: the host could not persist the config — recent settings may be lost on reload')
    return false
  }).catch(error => {
    console.warn('dsh-any-background: settings write failed', error)
    return false
  }).finally(() => { writing-- })
  return lastWrite
}

export function saveConfig(): void {
  activity++
  if (saveTimer !== undefined) window.clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => {
    saveTimer = undefined
    void writeNow()
  }, SAVE_DEBOUNCE_MS)
}

export function flushSave(leaving = false): Promise<boolean> {
  if (saveTimer === undefined) return lastWrite.then(ok => ok || (!leaving && !changedElsewhere() && writeNow()))
  window.clearTimeout(saveTimer)
  saveTimer = undefined
  return writeNow(cfg, leaving)
}

/** Commit pending edits immediately (no debounce). */
export function persistConfig(): void {
  window.clearTimeout(saveTimer)
  saveTimer = undefined
  void writeNow()
}

export interface StoredTheme {
  config: ThemeConfig
  revision: string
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
  activity++
  window.clearTimeout(saveTimer)
  saveTimer = undefined
  lastWrite = Promise.resolve(true)
  adoptHostInfo(d.host)
  scope = d.scope ?? ''
  adoptConfig(d.config, d.pair ?? null)
  setBgDark(null)
  setWpVideoSnapshot(null)
  setWpImageUrl(d.wallpaperUrl ?? null)
  setWpVideoUrl(d.videoUrl ?? null, cfg.videoMime)
  fontServeUrl = d.fontUrl ?? null
  setWpUrl(cfg.backgroundType === 'image' ? rWpImage() : null)
  editor = { base: structuredClone(cfg), revision: d.revision, first: d.firstRun, conflict: false }
}

/** Broadcast only invalidations; never put config, pictures or paths on a
 * shared browser channel. Focus/pageshow also work across browser profiles.
 * The server check is non-advancing and returns no payload if unchanged. */
export function watchSettings(canAdopt: () => boolean, adopt: (data: StoredTheme) => Promise<void>): () => void {
  let channel: BroadcastChannel | undefined
  try { channel = new BroadcastChannel('dsh-any-background:updates') } catch { /* optional */ }
  let active = true, syncing = false, timer: number | undefined
  const queue = () => {
    if (!active || timer !== undefined) return
    timer = window.setTimeout(() => { timer = undefined; void sync() }, 100)
  }
  const busy = () => !canAdopt() || writing || saveTimer !== undefined
  const sync = async () => {
    if (syncing || busy()) { queue(); return }
    const token = activity
    syncing = true
    try {
      if (!await lastWrite && !changedElsewhere()) return // don't discard a failed save
      const snapshot = await rpcCall('sync', { revision: changedElsewhere() ? undefined : editor?.revision, env: themeEnvironment() }) as StoredTheme | null | undefined
      if (!active || !snapshot?.config) return
      if (token !== activity || busy()) { queue(); return }
      await adopt(snapshot)
    } catch (error) {
      console.warn('dsh-any-background: could not sync settings', error)
    } finally { syncing = false }
  }
  const flush = () => { if (saveTimer !== undefined) void flushSave(true) }
  const visibility = () => document.hidden ? flush() : queue()
  const show = (e: PageTransitionEvent) => { if (e.persisted) queue() }
  onChange = (local, refresh) => {
    if (local) channel?.postMessage('changed')
    if (refresh) queue()
  }
  if (channel) {
    channel.onmessage = e => { if (e.data === 'changed') queue(); else if (e.data === 'opening') flush() }
    channel.postMessage('opening')
  }
  window.addEventListener('focus', queue)
  window.addEventListener('blur', flush)
  window.addEventListener('pagehide', flush)
  window.addEventListener('pageshow', show)
  document.addEventListener('visibilitychange', visibility)
  return () => {
    active = false
    window.clearTimeout(timer)
    window.removeEventListener('focus', queue)
    window.removeEventListener('blur', flush)
    window.removeEventListener('pagehide', flush)
    window.removeEventListener('pageshow', show)
    document.removeEventListener('visibilitychange', visibility)
    onChange = undefined
    channel?.close()
    flush()
  }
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
export async function setWallpaperFromUrl(url: string, daily = false): Promise<{ ok: boolean; wallpaperUrl?: string | null; wallpaperKey?: string | null; refreshedAt?: string; error?: string }> {
  if (!rpcCallFn) return { ok: false, error: 'rpc not ready' }
  let res: RpcResultLike | undefined
  try {
    res = await rpcCallFn(rpcEndpoint('setWallpaperUrl'), { url, refresh: daily ? editor?.revision : undefined })
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
  if (!res) return { ok: false, error: 'no response' }
  if (res.ok !== true) {
    const err = (res as { error?: { message?: string } }).error
    return { ok: false, error: err?.message ?? 'request failed' }
  }
  const v = res.value as { ok?: boolean; wallpaperUrl?: string | null; wallpaperKey?: string | null; refreshedAt?: string; error?: string }
  return v?.ok === true
    ? { ok: true, wallpaperUrl: v.wallpaperUrl ?? null, wallpaperKey: typeof v.wallpaperKey === 'string' ? v.wallpaperKey : null, refreshedAt: v.refreshedAt }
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
    const res = await trackMedia(fetch(mediaUrl(VIDEO_UPLOAD_URL), {
      method: 'POST',
      headers: { 'Content-Type': mime || 'application/octet-stream' },
      body: blob,
    }), r => r.ok)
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
    const res = await trackMedia(fetch(mediaUrl(WALLPAPER_UPLOAD_URL), {
      method: 'POST',
      headers: { 'Content-Type': blob.type || 'image/jpeg' },
      body: blob,
    }), r => r.ok)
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
    const res = await trackMedia(fetch(FONT_UPLOAD_URL, {
      method: 'POST',
      headers: { 'Content-Type': blob.type || 'application/octet-stream' },
      body: blob,
    }), r => r.ok)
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
    const res = await rpcCallFn(rpcEndpoint('rotationRemove'), { index, file: cfg.rotation.items[index]?.file })
    if (res && res.ok === true) return (res.value ?? { ok: false, error: 'no value' }) as RotationAddResult
    return { ok: false, error: (res as { error?: { message?: string } })?.error?.message ?? 'request failed' }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/** Activate a rotation item: the server copies its bytes into the wallpaper
 *  slot and returns the serve URL for immediate display. */
export async function rotationActivate(index: number, auto: boolean, due: boolean): Promise<{ ok: boolean; wallpaperUrl?: string; wallpaperKey?: string | null; lastRotate?: string; error?: string }> {
  if (!rpcCallFn) return { ok: false, error: 'rpc not ready' }
  try {
    const res = await rpcCallFn(rpcEndpoint('rotationSet'), { index, file: cfg.rotation.items[index]?.file, auto, due, lastRotate: cfg.rotation.lastRotate })
    if (res && res.ok === true) return (res.value ?? { ok: false, error: 'no value' }) as { ok: boolean; wallpaperUrl?: string; wallpaperKey?: string | null; error?: string }
    return { ok: false, error: (res as { error?: { message?: string } })?.error?.message ?? 'request failed' }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}
