/** A pair is a container of complete themes, not a pair of appearance profiles.
 *  The browser supplies both clock and scheme: the Node host may be remote. */
export type Variant = 'light' | 'dark'
export type ThemeSide = 'single' | Variant
export interface PairPolicy {
  mode: Variant | 'system' | 'time'
  dayStart: string
  nightStart: string
}
export interface PairState extends PairPolicy { id: string; active: Variant }
export interface ThemeEnvironment { dark: boolean; minutes: number }

const clock = /^([01]\d|2[0-3]):[0-5]\d$/
export function normalizePolicy(raw: unknown): PairPolicy {
  const p = (raw ?? {}) as Partial<PairPolicy>
  return {
    mode: p.mode === 'light' || p.mode === 'dark' || p.mode === 'time' ? p.mode : 'system',
    dayStart: typeof p.dayStart === 'string' && clock.test(p.dayStart) ? p.dayStart : '07:00',
    nightStart: typeof p.nightStart === 'string' && clock.test(p.nightStart) ? p.nightStart : '19:00',
  }
}

export function resolveVariant(policy: PairPolicy, env: ThemeEnvironment): Variant {
  if (policy.mode === 'light' || policy.mode === 'dark') return policy.mode
  if (policy.mode === 'system') return env.dark === true ? 'dark' : 'light'
  const minutes = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3))
  const start = minutes(policy.dayStart)
  const end = minutes(policy.nightStart)
  const now = env.minutes
  const day = start <= end ? now >= start && now < end : now >= start || now < end
  return day ? 'light' : 'dark'
}

export function themeSides(policy: PairPolicy | null): ThemeSide[] {
  return policy ? ['light', 'dark'] : ['single']
}

/** Import transport: one bounded UTF-8 JSON manifest followed by raw media in
 *  themeSides order. This keeps two pools and large videos out of the RPC body. */
export interface ImportPart {
  config: unknown
  imageBytes: number
  videoBytes: number
  poolBytes: number[]
}
export interface ImportManifest {
  policy: PairPolicy | null
  themes: Partial<Record<ThemeSide, ImportPart>>
}
