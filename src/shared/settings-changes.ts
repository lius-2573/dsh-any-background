import type { ThemeConfig } from '../client/types'

/** A save describes what this particular editor changed, not its whole old
 * view of the library. Omitted `before` / `after` means absent, not null. */
export interface SettingEdit { key: string; before?: unknown; after?: unknown }
export interface SaveResult { status: 'saved' | 'conflict' | 'failed'; revision?: string; refresh?: boolean }

// Treat colors, frames and generated settings as units. Individual controls in
// the same panel, different profiles and different pool files are independent.
// Use a fixed lookup table, never interpret client input as a JS property path.
interface Cell { value: unknown; set: (value: unknown) => void }
function cells(cfg: ThemeConfig) {
  const fields = new Map<string, Cell>()
  function bind(obj: object, name: string, key = name) {
    const record = obj as Record<string, unknown>
    fields.set(key, { value: record[name], set(value) {
      if (value === undefined) delete record[name]
      else record[name] = value
    } })
  }
  for (const [name, value] of Object.entries(cfg)) {
    switch (name) {
      case 'profiles': case 'rotation': case 'bgStates':
      case 'videoMime': case 'fontMime': break // membership, cursor and MIME belong to media operations
      case 'opacities': case 'blurs': case 'taskHighlight': case 'schedule': case 'urlRefresh':
        for (const prop of Object.keys(value)) bind(value, prop, `${name}.${prop}`)
        break
      case 'strokes':
        for (const [part, stroke] of Object.entries(cfg.strokes)) {
          for (const prop of Object.keys(stroke)) bind(stroke, prop, `strokes.${part}.${prop}`)
        }
        break
      default: bind(cfg, name)
    }
  }
  for (const key of Object.keys(cfg.bgStates)) bind(cfg.bgStates, key, `frame:${key}`)
  for (const profile of cfg.profiles) fields.set(`profile:${profile.id}`, {
    value: profile, set: value => {
      const i = cfg.profiles.indexOf(profile)
      if (value === undefined) cfg.profiles.splice(i, 1)
      else cfg.profiles[i] = value as typeof profile
    },
  })
  for (const name of ['enabled', 'mode', 'interval']) bind(cfg.rotation, name, `rotation.${name}`)
  for (const item of cfg.rotation.items) {
    for (const prop of ['bgMode', 'excluded', 'color']) bind(item, prop, `item:${item.file}:${prop}`)
  }
  return fields
}

// The two normalizers need not construct a profile's fields in the same order.
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k)
    && same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
}

export function settingsDiff(base: ThemeConfig, local: ThemeConfig): SettingEdit[] {
  const old = cells(base), next = cells(local)
  const edits: SettingEdit[] = []
  for (const key of new Set([...old.keys(), ...next.keys()])) {
    // Adding/removing a file uses its dedicated RPC; never infer deletion
    // from a stale array, or write a thumbnail back from a browser cache.
    if (key.startsWith('item:') && (!old.has(key) || !next.has(key))) continue
    const before = old.get(key)?.value, after = next.get(key)?.value
    if (!same(before, after)) edits.push({ key, before, after })
  }
  return edits
}

/** Compare against the latest *inside* the host write queue. Either the whole
 * edit is applicable or none of it is. A lost acknowledgement is safe to retry. */
export function mergeSettings(current: ThemeConfig, edits: SettingEdit[]): ThemeConfig | null {
  if (!Array.isArray(edits) || edits.length > 512) return null
  const next = structuredClone(current)
  const fields = cells(next)
  const seen = new Set<string>()
  for (const edit of edits) {
    if (!edit || typeof edit.key !== 'string' || seen.has(edit.key)) return null
    const { key, before, after } = edit
    seen.add(key)
    const cell = fields.get(key)
    if (key.startsWith('profile:') && after !== undefined && (after as { id?: unknown } | null)?.id !== key.slice(8)) return null
    if (!cell) {
      // Only profile creation and new content-keyed frames may add keys.
      if (before === undefined && after !== undefined) {
        if (/^frame:[0-9a-f]{8,64}$/.test(key)) next.bgStates[key.slice(6)] = after as ThemeConfig['bgState']
        else if (key.startsWith('profile:')) next.profiles.push(after as ThemeConfig['profiles'][number])
        else return null
      } else if (after !== undefined || !(key.startsWith('profile:') || key.startsWith('frame:'))) return null
      continue
    }
    if (same(cell.value, after)) continue
    if (!same(cell.value, before)) return null
    cell.set(after)
  }
  if (seen.has('activeProfile') && next.activeProfile && !next.profiles.some(p => p.id === next.activeProfile)) return null
  return next
}
