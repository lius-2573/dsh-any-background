import { normalizePolicy, type ImportManifest, type PairPolicy, type ThemeSide } from '../shared/themes'
import { MAX_ROTATION_ITEMS } from '../shared/rotation'
import { pair } from './state'
import { fetchTheme, mediaUrl, rotationFileUrl, themeEnvironment, type StoredTheme } from './rpc'
import type { ThemeConfig } from './types'
import { blobToDataUrl } from './utils/image'

/** v4 wraps two ordinary v3 exports, never another pair or a local disk id. */
interface PortableTheme {
  version?: number
  config: Partial<ThemeConfig>
  wallpaper?: string | null
  video?: string | null
  pool?: Array<{ file: string; thumb: string; dataUrl: string }>
}
interface PortablePair {
  version: 4
  policy: PairPolicy
  themes: { light: PortableTheme; dark: PortableTheme }
}

function single(raw: unknown): PortableTheme {
  const theme = raw as PortableTheme
  if (!theme?.config || typeof theme.config !== 'object' || Array.isArray(theme.config)
    || (theme.version !== undefined && ![1, 2, 3].includes(theme.version))) throw new Error('expected a single theme')
  return theme
}

/** Decode only embedded data; imported strings are never fetched as URLs.
 *  Chunk boundaries are multiples of four base64 characters. */
function media(value: unknown, type: 'image' | 'video'): Blob {
  const match = typeof value === 'string' && /^data:((image|video)\/[a-z0-9.+-]+);base64,/i.exec(value)
  if (!match || match[2] !== type) throw new Error('expected embedded media')
  const data = value as string
  const parts: Uint8Array<ArrayBuffer>[] = []
  for (let i = match[0].length; i < data.length; i += 65536) {
    const text = atob(data.slice(i, i + 65536))
    const bytes = new Uint8Array(text.length)
    for (let n = 0; n < text.length; n++) bytes[n] = text.charCodeAt(n)
    parts.push(bytes)
  }
  const blob = new Blob(parts, { type: match[1] })
  if (!blob.size) throw new Error('empty media')
  return blob
}

function appendTheme(manifest: ImportManifest, parts: Blob[], side: ThemeSide, theme: PortableTheme) {
  const config = theme.config
  const image = theme.wallpaper == null ? null : media(theme.wallpaper, 'image')
  const video = theme.video == null ? null : media(theme.video, 'video')
  if (image) parts.push(image)
  if (video) { parts.push(video); config.videoMime = video.type }
  if (!theme.pool && (theme.version ?? 1) < 3 && config.rotation) {
    // v1/v2 didn't embed pool bytes. Don't bind to same-named local files.
    config.rotation = { ...config.rotation, items: [], current: 0, activeFile: null }
  }
  const entries = theme.pool ?? []
  const items = config.rotation?.items ?? []
  if (!Array.isArray(entries) || !Array.isArray(items) || items.length !== entries.length) {
    throw new Error('incomplete rotation pool')
  }
  if (items.length > MAX_ROTATION_ITEMS) throw new ThemeSizeError('pool')
  const byFile = new Map(entries.map(it => [it.file, it.dataUrl]))
  // Old exports have only a cursor. Adopt that binding only if the embedded
  // wallpaper really is the cursor's image, never for an unrelated upload.
  if (config.rotation && !Object.hasOwn(config.rotation, 'activeFile')) {
    const candidate = items[config.rotation.current]
    config.rotation.activeFile = candidate && theme.wallpaper && byFile.get(candidate.file) === theme.wallpaper ? candidate.file : null
  }
  const poolBytes = items.map(it => {
    const blob = media(byFile.get(it.file), 'image')
    parts.push(blob)
    return blob.size
  })
  manifest.themes[side] = { config, imageBytes: image?.size ?? 0, videoBytes: video?.size ?? 0, poolBytes }
}

export async function importThemes(first: File, second?: File): Promise<StoredTheme> {
  const raw = JSON.parse(await first.text())
  const manifest: ImportManifest = { policy: null, themes: {} }
  const parts: Blob[] = []
  if (second) {
    manifest.policy = normalizePolicy(null)
    appendTheme(manifest, parts, 'light', single(raw))
    appendTheme(manifest, parts, 'dark', single(JSON.parse(await second.text())))
  } else if (raw?.version === 4) {
    const bundle = raw as PortablePair
    manifest.policy = normalizePolicy(bundle.policy)
    appendTheme(manifest, parts, 'light', single(bundle.themes.light))
    appendTheme(manifest, parts, 'dark', single(bundle.themes.dark))
  } else {
    appendTheme(manifest, parts, 'single', single(raw))
  }
  const header = new Blob([JSON.stringify(manifest)])
  const { dark, minutes } = themeEnvironment()
  const response = await fetch(mediaUrl(`/dsh-any-background/theme/upload?dark=${dark}&minutes=${minutes}`), {
    method: 'POST', headers: { 'X-Theme-Manifest-Size': String(header.size) },
    body: new Blob([header, ...parts], { type: 'application/octet-stream' }),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    if (response.status === 413 && body?.limit) throw new ThemeSizeError(body.limit)
    throw new Error(`theme import failed (${response.status})`)
  }
  const snapshot = await response.json() as StoredTheme
  if (!snapshot?.config) throw new Error('missing theme')
  return snapshot
}

export class ThemeSizeError extends Error {}

async function embedded(url: string): Promise<string> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`missing theme asset (${response.status})`)
  return blobToDataUrl(await response.blob())
}

async function exportSide(side: ThemeSide): Promise<PortableTheme> {
  // Never export through read: that would advance 'reload' for both sides.
  const { config, scope, wallpaperUrl, videoUrl } = await fetchTheme('peek', { side })
  // Match v3: don't inadvertently share a previously uploaded video or image
  // that the user replaced with another source. The pool is always included.
  const wallpaper = config.backgroundType === 'image' && wallpaperUrl ? await embedded(wallpaperUrl) : null
  const video = config.backgroundType === 'video' && videoUrl ? await embedded(videoUrl) : null
  if (config.backgroundType === 'video' && !video) throw new Error('missing theme video')
  const pool = []
  for (const { file, thumb } of config.rotation.items) {
    pool.push({ file, thumb, dataUrl: await embedded(rotationFileUrl(file, scope)) })
  }
  return { version: 3, config, wallpaper, video, pool }
}

export async function downloadThemes(onlyCurrent = false): Promise<void> {
  const policy = pair && !onlyCurrent ? normalizePolicy(pair) : null
  let data: PortableTheme | PortablePair
  if (policy) {
    const themes = { light: await exportSide('light'), dark: await exportSide('dark') }
    data = { version: 4, policy, themes }
  } else {
    data = await exportSide(pair?.active ?? 'single')
    if (pair) data.config.schemeOverride = pair.active
  }
  const blob = new Blob([JSON.stringify({ ...data, exportedAt: new Date().toISOString() })], { type: 'application/json' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = policy ? 'dsh-any-theme-pair.json' : 'dsh-any-theme.json'
  a.click()
  window.setTimeout(() => URL.revokeObjectURL(a.href), 4000)
}
