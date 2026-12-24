/**
 * Rotation settings and cadence math shared by BOTH halves.
 *
 * The client used to carry a hand-mirrored copy of this logic, and a drift
 * between the two (the server advancing on one week boundary, the client's
 * fallback on another) would make them fight over `current`/`lastRotate`.
 * One implementation, inlined into both bundles by tsdown — change daily/weekly
 * semantics here only.
 */

const BG_MODES = ['fit', 'fill', 'stretch', 'tile', 'center'] as const
export type BgMode = typeof BG_MODES[number]
const isBgMode = (value: unknown): value is BgMode => BG_MODES.includes(value as BgMode)

export const MAX_ROTATION_ITEMS = 40
const INTERVALS = ['reload', 'halfHourly', 'hourly', 'daily', 'weekly'] as const
export type RotationInterval = typeof INTERVALS[number]
export const isRotationInterval = (value: unknown): value is RotationInterval => INTERVALS.includes(value as RotationInterval)

interface StoredOptions {
  bgMode?: BgMode
  excluded?: boolean
  /** Optional curated HSL. Ordinary pool images still use automatic extraction. */
  color?: [number, number, number]
}
export interface RotationItem extends StoredOptions { file: string; thumb: string }

/** Omitted fields are untouched. null and false explicitly clear their overrides. */
export interface ItemOptions { bgMode?: BgMode | null; excluded?: boolean }

/** Only non-default options travel with an item in the config / exported pool. */
export function itemOptions(raw: unknown): StoredOptions {
  const options: StoredOptions = {}
  if (!raw || typeof raw !== 'object') return options
  const { bgMode, excluded, color } = raw as StoredOptions
  if (isBgMode(bgMode)) options.bgMode = bgMode
  if (excluded === true) options.excluded = true
  if (Array.isArray(color) && color.length === 3 && color.every(Number.isFinite)
    && color[0] >= 0 && color[0] <= 360 && color[1] >= 0 && color[1] <= 1 && color[2] >= 0 && color[2] <= 1) {
    options.color = [...color]
  }
  return options
}

export function patchItems(items: RotationItem[], files: readonly string[], patch: ItemOptions): RotationItem[] {
  const selected = new Set(files)
  const options = itemOptions({ bgMode: patch?.bgMode, excluded: patch?.excluded })
  const next = structuredClone(items)
  for (const item of next) {
    if (!selected.has(item.file)) continue
    if (patch?.bgMode === null) delete item.bgMode
    if (patch?.excluded === false) delete item.excluded
    Object.assign(item, options)
  }
  return next
}

/** The cursor survives non-pool uploads. Only the actual image may override
 *  its theme's default, even when manually picked while excluded or paused. */
export function effectiveBgMode(config: {
  bgMode: BgMode
  backgroundType: string
  rotation: { activeFile: string | null; items: readonly RotationItem[] }
}): BgMode {
  const { activeFile, items } = config.rotation
  if (config.backgroundType !== 'image' || !activeFile) return config.bgMode
  return itemOptions(items.find(item => item.file === activeFile)).bgMode ?? config.bgMode
}

/** Everything the cadence math needs; both halves' RotationConfig satisfy it. */
export interface RotationCadence {
  enabled: boolean
  mode: 'shuffle' | 'order'
  interval: RotationInterval
  current: number
  items: ReadonlyArray<unknown>
  lastRotate: string | null
}

type RotationSettings = Pick<RotationCadence, 'enabled' | 'mode' | 'interval'>
export type BatchPatch = Partial<RotationSettings & { bgMode: BgMode }>

/** Clone the whole branch: editing one theme's pool or framing later must not
 *  mutate its pre-batch snapshot. Never spread arbitrary RPC keys into it. */
export function applyBatchPatch<T extends { bgMode: BgMode; rotation: RotationSettings }>(config: T, patch: BatchPatch): T {
  const next = structuredClone(config)
  const { bgMode, enabled, mode, interval } = patch ?? {}
  if (isBgMode(bgMode)) next.bgMode = bgMode
  if (typeof enabled === 'boolean') next.rotation.enabled = enabled
  if (mode === 'order' || mode === 'shuffle') next.rotation.mode = mode
  if (isRotationInterval(interval)) next.rotation.interval = interval
  return next
}

/** Legacy pools and cadence-only callers need not supply item metadata. */
const included = (item: unknown): boolean => (item as StoredOptions | null)?.excluded !== true

/** ISO week key (Monday-first). */
export function isoWeekKey(d: Date): string {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()))
  const day = t.getUTCDay() || 7
  t.setUTCDate(t.getUTCDate() + 4 - day)
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1))
  const week = Math.ceil(((t.getTime() - yearStart.getTime()) / 86400000 + 1) / 7)
  return `${t.getUTCFullYear()}-W${week}`
}

/** Whether the pool should advance right now. */
export function rotationDue(rot: RotationCadence, now: Date = new Date()): boolean {
  if (!rot.enabled || !rot.items.some(included)) return false
  if (rot.interval === 'reload') return true
  const last = rot.lastRotate !== null ? new Date(rot.lastRotate) : null
  if (last === null || isNaN(last.getTime())) return true
  // An elapsed interval, not a wall-clock boundary: 10:29 must last until 10:59.
  if (rot.interval === 'halfHourly') return now.getTime() - last.getTime() >= 30 * 60_000
  if (rot.interval === 'hourly') return hourKey(last) !== hourKey(now)
  if (rot.interval === 'daily') return last.toDateString() !== now.toDateString()
  return isoWeekKey(last) !== isoWeekKey(now)
}

/** Epoch-hour bucket: hourly cadence advances on each full hour boundary
 *  (in whole-hour timezones — UTC+8 among them — that is exactly the local
 *  on-the-hour tick). */
const hourKey = (d: Date): number => Math.floor(d.getTime() / 3_600_000)

/** Whether an OPEN page should keep advancing this cadence on its timer.
 *  Only the time-based cadences tick live; 'reload' is a once-per-READ pick
 *  (the server advances it inside the `read` itself), so a live tick driving
 *  it would flip the wallpaper every 30 s — exactly the v0.4.0 regression
 *  (rotationDue is always true for an enabled 'reload' pool with eligible items). */
export function rotationAdvancesLive(rot: Pick<RotationCadence, 'interval'>): boolean {
  return rot.interval !== 'reload'
}

/** Return an ORIGINAL pool index. Draw directly among eligible alternatives
 *  rather than retrying or skipping forward from a random excluded item. */
export function pickNextRotationIndex(rot: RotationCadence, random = Math.random): number {
  const eligible: number[] = []
  rot.items.forEach((item, i) => { if (included(item)) eligible.push(i) })
  if (eligible.length < 2) return eligible[0] ?? -1
  if (rot.mode === 'shuffle') {
    const alternatives = eligible.filter(i => i !== rot.current)
    return alternatives[Math.floor(random() * alternatives.length)]!
  }
  return eligible.find(i => i > rot.current) ?? eligible[0]!
}
