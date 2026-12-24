/**
 * Pure-state checks for the client half (issue #42).
 *
 * These units need no DOM:
 *   · `adoptBgStateFor` / `rememberBgState` / `seedBgStateFor` — the per-picture
 *     framing map (content key → frame). The smoke test proves the CONFIG
 *     round-trip; this proves the runtime decision "A → B → A restores A".
 *   · `profileStamp` — the saved-at label, which must carry seconds.
 *   · Shared rotation — selection, per-item overrides and theme batch edits.
 *
 * Imported from the real TypeScript sources (Node 24 type stripping), so a copy
 * of the logic cannot drift from the shipped one.
 */
import assert from 'node:assert/strict'
import {
  cfg, adoptBgStateFor, seedBgStateFor, rememberBgState, adoptConfig, currentAppearance, applyAppearance,
  rBgMode, rScheme, rColorScheme, setBgDark, setPickedColor,
} from '../src/client/state.ts'
import { profileStamp } from '../src/client/utils/date.ts'
import { normalizeTaskHighlight } from '../src/shared/task-highlight.ts'
import { normalizePolicy, resolveVariant } from '../src/shared/themes.ts'
import { mergeSettings, settingsDiff } from '../src/shared/settings-changes.ts'
import {
  applyBatchPatch, effectiveBgMode, itemOptions, patchItems, pickNextRotationIndex, rotationAdvancesLive, rotationDue,
} from '../src/shared/rotation.ts'
import { zh, en } from '../src/client/i18n.ts'

assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort(), 'every UI label has both locales')
adoptConfig({ taskHighlight: { color: '#F80', noticeColor: '#A2F', opacity: 0.7 } })
const appearance = currentAppearance()
assert.deepEqual(appearance.taskHighlight, { color: '#ff8800', noticeColor: '#aa22ff', opacity: 0.7 })
appearance.taskHighlight.opacity = 0.4
assert.equal(cfg.taskHighlight.opacity, 0.7, 'profile snapshots do not alias live highlight settings')
applyAppearance(appearance)
assert.equal(cfg.taskHighlight.opacity, 0.4, 'profile restores highlight settings')
applyAppearance({})
assert.deepEqual(cfg.taskHighlight, { color: null, noticeColor: null, opacity: 0.32 }, 'old profiles receive highlight defaults')
for (const raw of [null, [], true, { color: 'var(--host)', opacity: NaN }, { opacity: Infinity }]) {
  assert.deepEqual(normalizeTaskHighlight(raw), { color: null, noticeColor: null, opacity: 0.32 })
}
adoptConfig({ profiles: [{ id: 'legacy', config: {} }, { id: 'custom', config: { taskHighlight: { color: '#123', opacity: 0 } } }] })
assert.deepEqual(cfg.profiles[0].config.taskHighlight, { color: null, noticeColor: null, opacity: 0.32 })
assert.deepEqual(cfg.profiles[1].config.taskHighlight, { color: '#112233', noticeColor: null, opacity: 0 })
assert.deepEqual(normalizeTaskHighlight({ color: '#abc', opacity: 0.6 }),
  { color: '#aabbcc', noticeColor: null, opacity: 0.6 }, 'legacy highlight settings retain color and strength')

// Same baseline, independent editors. Exercise the actual wire shape:
// clearing a property drops `after` from JSON; null is a real setting value.
{
  const initial = structuredClone(cfg)
  initial.rotation.items = [{ file: 'first.png', thumb: '' }, { file: 'second.png', thumb: '', excluded: true, bgMode: 'fit' }]
  initial.color = [120, 0.25, 0.5]
  const a = structuredClone(initial), b = structuredClone(initial)
  a.rotation.items.shift()
  a.rotation.items[0].color = [17, 0.2, 0.5]
  a.profiles[0].name = 'renamed on A'
  a.strokes.sidebar.width = 2
  b.color = null
  b.profiles[1].name = 'renamed on B'
  b.strokes.sidebar.color = 'gray'
  b.rotation.items = patchItems(b.rotation.items, ['second.png'], { bgMode: null, excluded: false })
  const changes = JSON.parse(JSON.stringify(settingsDiff(initial, b)))
  const result = mergeSettings(a, changes)
  assert.deepEqual(result.rotation.items, [{ file: 'second.png', thumb: '', color: [17, 0.2, 0.5] }])
  assert.deepEqual(result.profiles.map(p => p.name), ['renamed on A', 'renamed on B'])
  assert.equal(result.color, null)
  assert.equal(result.strokes.sidebar.width, 2)
  assert.equal(result.strokes.sidebar.color, 'gray')
  assert.deepEqual(mergeSettings(result, changes), result, 'duplicate delivery is idempotent')
  assert.equal(a.rotation.items[0].excluded, true, 'no mutation of cached host config')
  a.profiles.pop()
  assert.equal(mergeSettings(a, changes), null, 'rename cannot recreate a deleted profile')
  assert.equal(mergeSettings(a, [{ key: 'item:first.png:bgMode', after: 'tile' }]), null)
}

const A = 'aaaaaaaaaaaaaaaa'
const B = 'bbbbbbbbbbbbbbbb'

// ── Per-picture framing ──────────────────────────────────────────────────────

// No key (removal / host half without the field): default frame, matching the
// pre-0.6 behaviour of every wallpaper swap.
adoptBgStateFor(null)
assert.equal(cfg.bgState.iw, 0, 'null key resets to the default frame')

// Frame A, switch to unframed B, come back to A.
adoptBgStateFor(A)
rememberBgState({ zoom: 2, x: 0.25, y: 0.75, iw: 1600, ih: 900 })
assert.equal(cfg.bgStates[A]?.zoom, 2, 'A frame is remembered')
adoptBgStateFor(B)
assert.equal(cfg.bgState.iw, 0, 'B starts unframed instead of inheriting A')
adoptBgStateFor(A)
assert.deepEqual(cfg.bgState, { zoom: 2, x: 0.25, y: 0.75, iw: 1600, ih: 900 }, 'A frame is restored on switch back')

// Upgrade path: seed only when the picture has no entry yet, and only from a
// frame that describes a real picture (not the default).
seedBgStateFor('cccccccccccccccc')
assert.equal(cfg.bgStates['cccccccccccccccc']?.zoom, 2, 'seed adopts the legacy single frame')
seedBgStateFor('cccccccccccccccc')
assert.equal(Object.keys(cfg.bgStates).length, 2, 'seed is idempotent')
adoptBgStateFor('cccccccccccccccc')
assert.equal(cfg.bgState.zoom, 2, 'seeded entry resolves through adopt')

// Sanitizer: hex keys only, object values only, framed pictures only.
adoptConfig({ bgStates: {
  '0123456789abcdef': { zoom: 1.5, x: 0, y: 0, iw: 800, ih: 600 },
  'not-a-hash': { zoom: 2, x: 0, y: 0, iw: 10, ih: 10 },
  'fedcba9876543210': { zoom: 2, x: 0, y: 0, iw: 0, ih: 0 },
} })
assert.deepEqual(Object.keys(cfg.bgStates), ['0123456789abcdef'], 'sanitizer keeps only valid framed entries')
assert.equal(cfg.bgStates['0123456789abcdef']?.zoom, 1.5, 'valid entry survives normalization')

// Without a key the editor commit still renders, but must not invent an entry.
adoptBgStateFor(null)
rememberBgState({ zoom: 3, x: 0, y: 0, iw: 100, ih: 100 })
assert.equal(cfg.bgState.zoom, 3, 'frameless commit still updates the display frame')
assert.equal(Object.keys(cfg.bgStates).length, 1, 'frameless commit does not write an unreachable entry')

// A wholesale config swap — importing a theme file — replaces both the map and
// the bytes on screen. The key bound before the swap then names a picture that is
// gone, so a commit must not be filed under it (that would hand the imported
// picture's frame to the pre-import one the next time it comes up).
adoptBgStateFor(A)
rememberBgState({ zoom: 4, x: 0, y: 0, iw: 1600, ih: 900 })
assert.equal(cfg.bgStates[A]?.zoom, 4, 'A is framed and bound before the swap')
adoptConfig({
  bgState: { zoom: 1.25, x: 0, y: 0, iw: 640, ih: 480 },
  bgStates: { [B]: { zoom: 1.25, x: 0, y: 0, iw: 640, ih: 480 } },
})
rememberBgState({ zoom: 5, x: 0, y: 0, iw: 640, ih: 480 })
assert.equal(cfg.bgStates[A], undefined, 'a config swap unbinds the stale key')
assert.deepEqual(cfg.bgState, { zoom: 5, x: 0, y: 0, iw: 640, ih: 480 }, 'the post-swap edit still renders')
assert.equal(cfg.bgStates[B]?.zoom, 1.25, 'the imported entry is left alone')

// The host rebinds on the next picture change, so memory resumes after a swap.
adoptBgStateFor(B)
assert.deepEqual(cfg.bgState, { zoom: 1.25, x: 0, y: 0, iw: 640, ih: 480 }, 'the imported picture resolves its own frame')
rememberBgState({ zoom: 6, x: 0, y: 0, iw: 640, ih: 480 })
assert.equal(cfg.bgStates[B]?.zoom, 6, 'framing is remembered again once rebound')

// ── Saved-at stamp ───────────────────────────────────────────────────────────

const stamp = profileStamp('2026-01-02T03:04:05.000Z')
assert.match(stamp, /\d{2}:\d{2}:\d{2}/, 'profile stamp carries hours, minutes and seconds')
assert.match(stamp, /2026/, 'profile stamp carries the year')
assert.doesNotMatch(stamp, /AM|PM/i, 'profile stamp is 24-hour')
assert.equal(profileStamp('not-a-date'), '', 'unparseable stamp renders empty')

// ── Shared rotation and batch edits ───────────────────────────────────────────

const rotation = { enabled: true, mode: 'order', interval: 'reload', current: 0, lastRotate: null, items: [{}, {}] }
const skip = { excluded: true }
assert.equal(rotationDue(rotation), true)
assert.equal(rotationAdvancesLive(rotation), false, 'reload remains read-only, not a live timer cadence')
assert.equal(rotationDue({ ...rotation, enabled: false }), false)
const halfHour = { ...rotation, interval: 'halfHourly', lastRotate: '2026-01-01T10:29:45.000Z' }
assert.equal(rotationAdvancesLive(halfHour), true)
assert.equal(rotationDue(halfHour, new Date('2026-01-01T10:59:44.999Z')), false)
assert.equal(rotationDue(halfHour, new Date('2026-01-01T10:59:45.000Z')), true)
assert.equal(rotationDue({ ...halfHour, items: [skip] }), false)
assert.equal(applyBatchPatch({ rotation }, { interval: 'halfHourly' }).rotation.interval, 'halfHourly')
assert.equal(pickNextRotationIndex(rotation), 1)
assert.equal(pickNextRotationIndex({ ...rotation, items: [0, 'one'] }), 1, 'legacy items stay eligible')
for (const mode of ['order', 'shuffle']) {
  for (const items of [[], [skip], [skip, skip]]) {
    const empty = { ...rotation, mode, items }
    assert.equal(rotationDue(empty), false, 'nothing can advance, even on reload')
    assert.equal(pickNextRotationIndex(empty), -1)
  }
  for (const current of [0, 1]) {
    const one = { ...rotation, mode, current, items: [skip, {}, skip] }
    assert.equal(rotationDue(one), true)
    assert.equal(pickNextRotationIndex(one, () => assert.fail('no random retry for a lone candidate')), 1)
  }
}
const sparse = { ...rotation, items: [{}, skip, {}, {}, skip, skip, {}] }
assert.deepEqual(sparse.items.map((_, current) => pickNextRotationIndex({ ...sparse, current })),
  [2, 2, 3, 6, 6, 6, 0], 'order skips exclusions and wraps without reindexing the pool')
for (const [current, expected] of [[2, [0, 3, 6]], [1, [0, 2, 3, 6]]]) {
  const shuffle = { ...sparse, mode: 'shuffle', current }
  const draws = Array.from({ length: 12 }, (_, i) => pickNextRotationIndex(shuffle, () => (i + 0.5) / 12))
  for (const index of expected) assert.equal(draws.filter(i => i === index).length, 12 / expected.length,
    'each alternative has equal weight even when the cursor itself is excluded')
}

for (const raw of [null, 1, {}, { bgMode: 'zoom', excluded: 'true' }, { bgMode: null, excluded: false },
  { color: [90, NaN, 1] }, { color: [361, 0.5, 0.6] }, { color: [20, 1, -1] }, { color: [90, 0.4] }]) {
  assert.deepEqual(itemOptions(raw), {}, 'no default or invalid option keys in stored pool items')
}
for (const bgMode of ['fit', 'fill', 'tile', 'center', 'stretch']) {
  assert.deepEqual(itemOptions({ bgMode, excluded: true, other: 3 }), { bgMode, excluded: true })
}
const items = [{ file: 'a', thumb: 'A', bgMode: 'fill' }, { file: 'b', thumb: 'B', excluded: true }, { file: 'c', thumb: 'C' }]
const before = structuredClone(items)
assert.deepEqual(patchItems(items, [], { excluded: true }), items)
assert.deepEqual(patchItems(items, ['a', 'b'], { bgMode: 'invalid', excluded: 'false' }), items)
const edited = patchItems(items, ['b', 'c', 'missing'], { bgMode: 'tile' })
assert.deepEqual(edited, [items[0], { ...items[1], bgMode: 'tile' }, { ...items[2], bgMode: 'tile' }])
assert.notEqual(edited[0], items[0], 'even unselected entries do not alias the previous snapshot')
const excluded = patchItems(edited, ['a'], { excluded: true })
assert.deepEqual(excluded[0], { ...items[0], excluded: true })
assert.deepEqual(patchItems(excluded, ['a', 'b'], { bgMode: null, excluded: false }),
  [{ file: 'a', thumb: 'A' }, { file: 'b', thumb: 'B' }, edited[2]], 'clear removes both keys')
assert.deepEqual(items, before, 'editing a selection never mutates the original pool')

const theme = {
  bgMode: 'fit', backgroundType: 'image', bgStates: { a: { zoom: 2 } },
  rotation: { ...rotation, enabled: false, activeFile: 'b', items: edited },
}
assert.equal(effectiveBgMode(theme), 'tile', 'the displayed file wins, not the cursor, even if excluded or paused')
for (const activeFile of [null, 'missing']) {
  assert.equal(effectiveBgMode({ ...theme, rotation: { ...theme.rotation, activeFile } }), 'fit')
}
for (const backgroundType of ['video', 'mesh', 'shader', 'pattern']) {
  assert.equal(effectiveBgMode({ ...theme, backgroundType }), 'fit')
}
const snapshot = structuredClone(theme)
const batch = applyBatchPatch(theme, { bgMode: 'center', enabled: true, mode: 'shuffle', interval: 'weekly' })
assert.deepEqual(batch, { ...theme, bgMode: 'center', rotation: { ...theme.rotation, enabled: true, mode: 'shuffle', interval: 'weekly' } })
assert.equal(effectiveBgMode(batch), 'tile', 'changing the default preserves explicit item layouts')
assert.deepEqual(applyBatchPatch(batch, { enabled: false }), { ...batch, rotation: { ...batch.rotation, enabled: false } })
assert.deepEqual(applyBatchPatch(theme, { bgMode: 'zoom', enabled: 'true', mode: 'next', interval: 'minute', items: [], current: 9, activeFile: 'c' }), theme)
batch.rotation.items[0].bgMode = 'stretch'
batch.bgStates.a.zoom = 4
assert.deepEqual(theme, snapshot, 'batch outputs own their nested settings and pool')

const policy = normalizePolicy({ mode: 'auto', dayStart: '7:00', nightStart: '25:00' })
assert.deepEqual(policy, { mode: 'system', dayStart: '07:00', nightStart: '19:00' })
for (const [minutes, expected] of [[419, 'dark'], [420, 'light'], [1139, 'light'], [1140, 'dark']]) {
  assert.equal(resolveVariant({ ...policy, mode: 'time' }, { minutes }), expected)
}
for (const active of ['light', 'dark']) {
  assert.equal(resolveVariant(policy, { dark: active === 'dark' }), active)
  for (const color of [null, [10, 0.2, 0.1], [10, 0.2, 0.95]]) {
    for (const verdict of [null, false, true]) {
      adoptConfig({ color, schemeOverride: active === 'light' ? 'dark' : 'light' }, { ...policy, id: 'test', active })
      setBgDark(verdict)
      assert.equal(rScheme(), active, 'the selected side owns the scheme over any imported override or wallpaper')
      assert.equal(rColorScheme(), active, 'palette follows the same side')
    }
  }
}
adoptConfig({ schemeOverride: 'light', bgMode: 'center', rotation: { activeFile: 'a.png', current: 99, items: [
  { file: 'a.png', bgMode: 'tile', excluded: true }, { file: 'b.png', bgMode: 'bad', excluded: 'true' },
] } })
assert.equal(rScheme(), 'light', 'single-theme restore detaches the old pair')
assert.equal(rBgMode(), 'tile')
assert.equal(cfg.rotation.current, 1)
assert.deepEqual(cfg.rotation.items[1], { file: 'b.png', thumb: '' })
assert.equal('rotation' in currentAppearance(), false)
const full = Array.from({ length: 40 }, (_, i) => ({ file: `${i}.webp`, color: [i, 0.2, 0.15] }))
adoptConfig({ rotation: { ...halfHour, items: full, current: 39, activeFile: '39.webp' } })
assert.equal(cfg.rotation.interval, 'halfHourly')
assert.equal(cfg.rotation.items.length, 40)
assert.equal(cfg.rotation.activeFile, '39.webp')
assert.deepEqual(cfg.rotation.items[39].color, full[39].color)
assert.notEqual(cfg.rotation.items[39].color, full[39].color)
setPickedColor([245, 0.31, 0.16])
assert.deepEqual(cfg.rotation.items[39].color, cfg.color)
assert.deepEqual(cfg.rotation.items[0].color, full[0].color)
assert.equal(pickNextRotationIndex(cfg.rotation), 0)
adoptConfig({ rotation: { items: [{ file: 'a.png' }], activeFile: 'a.png' } })
setPickedColor([245, 0.31, 0.16])
assert.equal(cfg.rotation.items[0].color, undefined, 'ordinary wallpaper colors remain automatic')
adoptConfig({ rotation: { activeFile: '../other.png' } })
assert.equal(cfg.rotation.activeFile, null)
assert.equal(rBgMode(), 'fit')
console.log('state-check: PASS (task highlight, bilingual labels, framing, profile stamp, paired schemes, rotation + batch edits)')
