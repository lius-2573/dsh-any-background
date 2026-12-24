import { mkdir, open, type FileHandle } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { join } from 'node:path'
import type { ThemeConfig } from './index'
import { normalizePolicy, themeSides, type ImportManifest, type ThemeSide } from './shared/themes'

interface ImportRules {
  imageMax: number
  videoMax: number
  isImage: (buf: Buffer) => boolean
  videoFile: (mime: string | null) => string
  normalize: (raw: unknown) => ThemeConfig
}

export class ImportError extends Error {
  constructor(message: string, readonly limit?: string) { super(message) }
}

function check(test: unknown, reason = 'invalid theme'): asserts test {
  if (!test) throw new ImportError(reason)
}

function videoContainer(b: Buffer): string | null {
  if (b.length < 8) return null
  if (b.readUInt32BE() === 0x1a45dfa3) return 'video/webm' // WebM / Matroska
  if (b.toString('ascii', 0, 4) === 'OggS') return 'video/ogg'
  if (['ftyp', 'moov', 'mdat', 'wide', 'free'].includes(b.toString('ascii', 4, 8))) return 'video/mp4'
  return null
}

interface Asset { path: string; size: number; video: boolean }

/** The caller owns a fresh, unpublished generation. Only create files specified
 *  by the normalized metadata. No client-supplied directory or absolute path. */
async function plan(raw: ImportManifest, root: string, rules: ImportRules) {
  check(raw && raw.themes && (raw.policy === null || (raw.policy && typeof raw.policy === 'object')))
  const policy = raw.policy === null ? null : normalizePolicy(raw.policy)
  const themes: Partial<Record<ThemeSide, ThemeConfig>> = {}
  const assets: Asset[] = []
  for (const side of themeSides(policy)) {
    const part = raw.themes[side]
    check(part && part.config && typeof part.config === 'object' && !Array.isArray(part.config))
    const config = rules.normalize(part.config)
    check(Object.keys(part.config).some(key => Object.hasOwn(config, key) || key === 'opacity'))
    const { imageBytes, videoBytes, poolBytes } = part
    const items = config.rotation.items
    check(Array.isArray(poolBytes) && poolBytes.length === items.length)
    const original = (part.config as Partial<ThemeConfig>).rotation?.items ?? []
    check(Array.isArray(original) && original.length === items.length, 'invalid pool')
    check(new Set(items.map(it => it.file.toLowerCase())).size === items.length, 'duplicate pool file')
    const dir = join(root, side)
    await mkdir(join(dir, 'rotation'), { recursive: true })
    const add = (file: string, size: number, video = false) => {
      check(Number.isSafeInteger(size) && size > 0, 'invalid asset size')
      if (size > (video ? rules.videoMax : rules.imageMax)) throw new ImportError('too large', video ? '2 GB' : '100 MB')
      assets.push({ path: join(dir, file), size, video })
    }
    if (imageBytes !== 0) add('wallpaper.jpg', imageBytes)
    else config.rotation.activeFile = null
    if (videoBytes !== 0) {
      check(config.videoMime && /^video\/[a-z0-9.+-]+$/i.test(config.videoMime), 'invalid video type')
      add(rules.videoFile(config.videoMime), videoBytes, true)
    } else {
      check(config.backgroundType !== 'video', 'missing video')
      config.videoMime = null
    }
    if (config.backgroundType !== 'image' && config.backgroundType !== 'video') check(config.generatedBg)
    items.forEach((it, i) => add(join('rotation', it.file), poolBytes[i]))
    themes[side] = config
  }
  return { policy, themes, assets }
}

/** Separate the small UTF-8 manifest from the unencoded media without buffering
 *  a pair of videos in Node. Split headers, split files and extra/truncated
 *  bodies are all handled before the config can point at this directory. */
export async function stageImport(req: IncomingMessage, root: string, rules: ImportRules) {
  const size = Number(req.headers['x-theme-manifest-size'])
  check(Number.isSafeInteger(size) && size > 0)
  if (size > 8 * 1024 * 1024) throw new ImportError('too large', '8 MB')
  const header = Buffer.alloc(size)
  let pos = 0
  let staged: Awaited<ReturnType<typeof plan>> | undefined
  let file: FileHandle | undefined
  let index = 0
  let written = 0
  try {
    for await (const data of req.iterator({ destroyOnReturn: false })) {
      let chunk = data as Buffer
      if (!staged) {
        const n = chunk.copy(header, pos)
        pos += n
        chunk = chunk.subarray(n)
        if (pos < size) continue
        staged = await plan(JSON.parse(header.toString('utf8')), root, rules)
      }
      while (chunk.length) {
        const asset = staged.assets[index]
        check(asset, 'unexpected media bytes')
        file ??= await open(asset.path, 'wx+')
        const n = Math.min(chunk.length, asset.size - written)
        await file.writeFile(chunk.subarray(0, n))
        written += n
        chunk = chunk.subarray(n)
        if (written !== asset.size) continue
        const head = Buffer.alloc(Math.min(written, 16))
        await file.read(head, 0, head.length, 0)
        check(asset.video ? videoContainer(head) : rules.isImage(head), 'invalid media')
        await file.close()
        file = undefined
        written = 0
        index++
      }
    }
    check(staged && index === staged.assets.length, 'incomplete theme')
    return { policy: staged.policy, themes: staged.themes }
  } finally {
    await file?.close()
  }
}
