/**
 * Persistence smoke test — the config round trip that issues #28/#29 broke.
 *
 * Boots the BUILT host half (`lib/index.js`) against a fake host context and a
 * real HTTP server on two ephemeral ports, using a throwaway `$DSH_HOME`, then
 * drives the plugin's own RPC channel exactly the way the browser half does:
 *
 *   writeConfig -> theme-config.json on disk -> read -> same values back
 *
 * It exists because the config shape is declared in two halves and a key that
 * only one half knows is silently dropped by the server's sanitizer: the slider
 * moves, the write succeeds, and the value reverts on the next load (v0.2.8,
 * v0.2.9, and the「标题栏」 keys in 0.3.7). Run with `npm test`.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sandbox = mkdtempSync(join(tmpdir(), 'dab-smoke-'))
const home = join(sandbox, '0.2.2-rc.5')
mkdirSync(home)
process.env.DSH_HOME = home
const RPC_PATH = '/dsh-any-background'
// The browser half calls `ctx.connection.rpc.call('/dsh-any-background',
// 'dshAnyBackground/<method>', payload)`, which the host transport turns into
// POST <channel>/<endpoint> with the endpoint repeated as the envelope method.
const NS = 'dshAnyBackground'
const legacy = process.argv.includes('--legacy-auth')
const directAdmission = process.argv.includes('--admit-auth')
const version = process.argv.includes('--rc4') ? '0.3.0-rc.4' : legacy ? '0.3.0-rc.2' : '0.4.0-rc.1'
const owner = { id: 'browser', principal: { kind: 'owner' } }
const viewer = { id: 'viewer', principal: { kind: 'share-viewer' } }
const admittedPeer = legacy || directAdmission ? undefined : owner
let admissionCalls = 0

const warnings = []
const originalWarn = console.warn
console.warn = (...args) => { warnings.push(args.join(' ')) }

const routes = new Map()
const installAnchor = join(sandbox, 'package.json')
writeFileSync(installAnchor, JSON.stringify({ name: directAdmission ? 'custom-composition' : '@deepseek-ai/dsh', version }))
const ctx = {
  ...(legacy ? { profileContext: { installAnchor } } : { get: key => key === 'profileContext' ? { installAnchor } : undefined }),
  inject: (_deps, cb) => cb({
    effect: (fn) => { fn() },
    connection: legacy
      ? { requestRejection: req => req.headers['x-smoke-reject'] === '1' ? 403 : undefined }
      : { requestRejection: () => assert.fail('admit must take precedence over an identity-free fence'), admit: req => {
        admissionCalls++
        assert.equal(directAdmission, true, 'already admitted WebServer requests must not reauthenticate')
        const rejection = Number(req.headers['x-smoke-reject'])
        if ([401, 403, 503].includes(rejection)) return { rejection }
        return { peer: req.headers['x-smoke-reject'] === 'viewer' ? viewer : owner }
      } },
    webServer: {
      register: (route) => {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
  }),
}

const plugin = await import('../lib/index.js')
plugin.apply(ctx)

// The plugin registers `/dsh-any-background` as a prefix and serves its own
// envelope protocol; a plain HTTP relay is all the test needs.
const prefix = routes.get(RPC_PATH)
assert.ok(prefix !== undefined, 'plugin did not register its RPC prefix')
assert.equal(prefix.auth, 'required', 'modern WebServer must authenticate the RPC route')
for (const route of routes.values()) {
  assert.equal(route.auth, route.path.endsWith('/upload') || route.path === RPC_PATH ? 'required' : 'anonymous',
    `${route.path}: writes require authentication; media can load without custom browser headers`)
}

const server = createServer((req, res) => {
  const route = routes.get(new URL(req.url, 'http://localhost').pathname) ?? prefix
  void route.handler(req, res, admittedPeer)
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const { port } = server.address()

async function rpc(method, payload) {
  const endpoint = `${NS}/${method}`
  const res = await fetch(`http://127.0.0.1:${port}${RPC_PATH}/${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'smoke', method: endpoint, payload }),
  })
  const body = await res.json()
  assert.equal(body.type, 'server-response', `${method}: envelope type`)
  assert.equal(body.result.ok, true, `${method}: ${JSON.stringify(body.result.error)}`)
  return body.result.value
}

const configFile = join(home, '.dsh-any-background-data', 'theme-config.json')
const onDisk = () => JSON.parse(readFileSync(configFile, 'utf8'))

// These sanitizer fixtures intentionally replace a complete snapshot. Unlike
// normal editor deltas that operation needs an exact revision match.
async function replaceConfig({ scope, config }) {
  const { revision } = await rpc('peek', { scope, side: scope?.split('-').pop() })
  const result = await rpc('writeConfig', { scope, config, revision })
  assert.equal(result.status, 'saved', 'revision-checked fixture write')
}

try {
  // Test principals are supplied by the fake host only, never by the RPC body.
  const denials = legacy ? [['1', 403]] : directAdmission
    ? [['401', 401], ['403', 403], ['503', 503], ['viewer', 403]]
    : [['viewer', 403], ['missing-principal', 403]]
  for (const route of routes.values()) {
    if (route.auth !== 'required') continue
    const rejectedServer = createServer((req, res) => {
      const peer = admittedPeer && (req.headers['x-smoke-reject'] === 'viewer' ? viewer : { id: 'malformed' })
      void route.handler(req, res, peer)
    })
    await new Promise(resolve => rejectedServer.listen(0, '127.0.0.1', resolve))
    try {
      for (const [reason, status] of denials) {
        const path = route.path === RPC_PATH ? `${RPC_PATH}/${NS}/read` : route.path
        const denied = await fetch(`http://127.0.0.1:${rejectedServer.address().port}${path}`, {
          method: 'POST', headers: { 'x-smoke-reject': reason },
          body: JSON.stringify({ type: 'client-request', rpcId: 'denied', method: `${NS}/read`, payload: owner }),
        })
        assert.equal(denied.status, status, `${path}: ${reason} must be refused before handling the body`)
      }
    } finally { await new Promise(resolve => rejectedServer.close(resolve)) }
  }
  assert.equal(existsSync(configFile), false, 'a denied read must not materialize or rotate a theme')
  // 1. A fresh home materializes defaults, including the「标题栏」keys.
  const first = await rpc('read', {})
  assert.deepEqual(first.host, directAdmission ? { version: null, channel: 'unknown' } : { version, channel: version.split('-')[0] },
    'use the DSH install anchor, never a custom manifest version or the home directory name')
  assert.equal(first.firstRun, true, 'first read should report firstRun')
  assert.equal(first.config.blurs.headerBar, 30, 'default blurs.headerBar')
  assert.equal(first.config.headerBarOpacity, 0.5, 'default headerBarOpacity')
  assert.equal(first.config.strokes.headerBar.width, 0, 'default strokes.headerBar')
  assert.equal(first.config.captionInk, 'auto', 'default captionInk')
  assert.deepEqual(first.config.taskHighlight, { color: null, noticeColor: null, opacity: 0.32 }, 'default task highlight')
  assert.equal(first.config.protectThirdParty, true, 'default protectThirdParty')
  assert.equal(first.pair, null)
  assert.equal(first.scope, '')
  assert.equal(first.config.rotation.activeFile, null)
  assert.deepEqual(first.config.bgStates, {}, 'default bgStates (no picture framed yet)')
  assert.equal(first.wallpaperKey, null, 'default read: no wallpaper content key')

  // 2. Values written through the RPC survive the sanitizer, on disk and on read.
  await replaceConfig({
    config: {
      blurs: { headerBar: 42, header: 44 },
      headerBarOpacity: 0.77,
      headerOpacity: 0.33,
      captionInk: 'theme',
      taskHighlight: { color: '#F80', noticeColor: '#A2F', opacity: 0.7 },
      protectThirdParty: false,
      bgStates: { '0123456789abcdef': { zoom: 1.5, x: 0.4, y: 0.6, iw: 800, ih: 600 } },
      strokes: { headerBar: { width: 2, color: 'theme', customColor: '#123456' } },
      profiles: [{
        id: 'smoke-profile',
        name: 'Smoke',
        createdAt: '2026-01-01T00:00:00.000Z',
        config: {
          taskHighlight: { color: '#12ABef', noticeColor: '#F30', opacity: 0.45 },
          blurs: { headerBar: 33, header: 22 },
          headerBarOpacity: 0.9,
          headerOpacity: 0.2,
          strokes: { headerBar: { width: 1, color: 'gray', customColor: '#808080' } },
        },
      }],
    },
  })

  const disk = onDisk()
  assert.equal(disk.blurs.headerBar, 42, 'disk: blurs.headerBar')
  assert.equal(disk.headerBarOpacity, 0.77, 'disk: headerBarOpacity')
  assert.equal(disk.strokes.headerBar.width, 2, 'disk: strokes.headerBar.width')
  assert.equal(disk.strokes.headerBar.color, 'theme', 'disk: strokes.headerBar.color')
  assert.equal(disk.blurs.header, 44, 'disk: existing blurs.header untouched')
  assert.equal(disk.headerOpacity, 0.33, 'disk: existing headerOpacity untouched')
  assert.equal(disk.captionInk, 'theme', 'disk: captionInk')
  assert.deepEqual(disk.taskHighlight, { color: '#ff8800', noticeColor: '#aa22ff', opacity: 0.7 }, 'disk: highlight normalized and persisted')
  assert.deepEqual(disk.profiles[0].config.taskHighlight, { color: '#12abef', noticeColor: '#ff3300', opacity: 0.45 }, 'disk: profile highlight kept')
  assert.equal(disk.protectThirdParty, false, 'disk: protectThirdParty')
  assert.deepEqual(disk.bgStates['0123456789abcdef'], { zoom: 1.5, x: 0.4, y: 0.6, iw: 800, ih: 600 }, 'disk: per-picture framing kept')
  assert.equal(disk.profiles.length, 1, 'disk: profile kept')
  assert.equal(disk.profiles[0].config.blurs.headerBar, 33, 'disk: profile blurs.headerBar')
  assert.equal(disk.profiles[0].config.blurs.header, 22, 'disk: profile blurs.header')
  assert.equal(disk.profiles[0].config.headerBarOpacity, 0.9, 'disk: profile headerBarOpacity')
  assert.equal(disk.profiles[0].config.strokes.headerBar.width, 1, 'disk: profile strokes.headerBar')

  // 3. A reload reads the same values back (the reported symptom was a reversion
  //    to defaults here).
  const reloaded = await rpc('read', {})
  assert.equal(reloaded.firstRun, false, 'second read is not a first run')
  assert.equal(reloaded.config.blurs.headerBar, 42, 'read: blurs.headerBar')
  assert.equal(reloaded.config.headerBarOpacity, 0.77, 'read: headerBarOpacity')
  assert.equal(reloaded.config.strokes.headerBar.width, 2, 'read: strokes.headerBar.width')
  assert.equal(reloaded.config.profiles[0].config.blurs.headerBar, 33, 'read: profile headerBar')
  assert.equal(reloaded.config.captionInk, 'theme', 'read: captionInk')
  assert.deepEqual(reloaded.config.taskHighlight, disk.taskHighlight, 'read: highlight round-trip')
  assert.deepEqual(reloaded.config.profiles[0].config.taskHighlight, disk.profiles[0].config.taskHighlight, 'read: profile highlight round-trip')
  assert.equal(reloaded.config.protectThirdParty, false, 'read: protectThirdParty')
  assert.deepEqual(reloaded.config.bgStates['0123456789abcdef'], { zoom: 1.5, x: 0.4, y: 0.6, iw: 800, ih: 600 }, 'read: per-picture framing round-trips')

  // 4. A value the host half does not know collapses to the default rather than
  //    reaching the browser half, where `rCaptionInk` would have to guess again.
  await replaceConfig({ config: { captionInk: 'hot-pink' } })
  assert.equal(onDisk().captionInk, 'auto', 'disk: an unknown captionInk falls back to auto')
  for (const [raw, expected] of [
    [{ color: 'red;display:none', noticeColor: 'var(--x)', opacity: '0' }, { color: null, noticeColor: null, opacity: 0.32 }],
    [{ color: '#ffffff', noticeColor: '#ABC', opacity: 4 }, { color: '#ffffff', noticeColor: '#aabbcc', opacity: 1 }],
    [{ color: '#000000', opacity: -1 }, { color: '#000000', noticeColor: null, opacity: 0 }],
    [null, { color: null, noticeColor: null, opacity: 0.32 }],
  ]) {
    await replaceConfig({ config: { taskHighlight: raw, profiles: [{ id: 'highlight', config: { taskHighlight: raw } }] } })
    assert.deepEqual(onDisk().taskHighlight, expected, 'disk: invalid highlight normalized')
    assert.deepEqual(onDisk().profiles[0].config.taskHighlight, expected, 'disk: invalid profile highlight normalized')
  }
  //    A boolean switch gets the same treatment: a string is not "truthy means on",
  //    it is an unknown value, and the pin must not silently switch itself off
  //    because some editor wrote `"false"` with quotes.
  await replaceConfig({ config: { protectThirdParty: 'yes' } })
  assert.equal(onDisk().protectThirdParty, true, 'disk: a non-boolean protectThirdParty falls back to true')
  //    The per-picture framing map is content-keyed: a non-hex key or an entry
  //    with no intrinsic size is noise, not a frame, and must not reach the disk.
  await replaceConfig({ config: { bgStates: {
    'not-a-hash': { zoom: 2, x: 0, y: 0, iw: 10, ih: 10 },
    'abcdef0123456789': { zoom: 2, x: 0, y: 0, iw: 0, ih: 0 },
  } } })
  assert.deepEqual(onDisk().bgStates, {}, 'disk: invalid / unframed bgStates entries are dropped')

  // 5. The rotation pool: same-millisecond adds get distinct file names, a
  //    manual activation persists the cursor server-side, and a remove keeps
  //    the cursor in range.
  const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  const add1 = await rpc('rotationAdd', { dataUrl: PNG_1PX, thumb: PNG_1PX })
  assert.equal(add1.items.length, 1, 'rotationAdd: one item after the first add')
  const add2 = await rpc('rotationAdd', { dataUrl: PNG_1PX, thumb: PNG_1PX })
  assert.equal(add2.items.length, 2, 'rotationAdd: two items after the second add')
  assert.notEqual(add2.items[0].file, add2.items[1].file, 'rotationAdd: same-ms adds must not collide on one file name')
  assert.match(add2.items[1].file, /^wp-[\w-]+\.png$/i, 'rotationAdd: server-generated name shape')

  const activated = await rpc('rotationSet', { index: 1, file: add2.items[1].file })
  assert.equal(activated.wallpaperUrl, '/dsh-any-background/wallpaper', 'rotationSet: serve URL returned')
  // Issue #42: the response must identify the picture by CONTENT, because the
  // serve URL and the slot file name are the same for every pool item.
  assert.match(activated.wallpaperKey, /^[0-9a-f]{16}$/, 'rotationSet: content key returned')
  assert.equal(onDisk().rotation.current, 1, 'rotationSet: cursor persisted server-side')

  const beforeRemove = await rpc('peek', {})
  const removed = await rpc('rotationRemove', { index: 0, file: add2.items[0].file })
  assert.equal(removed.items.length, 1, 'rotationRemove: one item left')
  assert.ok(onDisk().rotation.current <= removed.items.length - 1, 'rotationRemove: cursor stays in range')
  const stalePick = { index: 0, file: add2.items[0].file }
  for (const method of ['rotationSet', 'rotationRemove']) {
    assert.equal((await rpc(method, stalePick)).ok, false, `${method} cannot target a different file by stale index`)
  }
  assert.equal((await rpc('writeConfig', { config: beforeRemove.config })).status, 'conflict', 'unversioned old clients cannot revive removed files')
  assert.equal((await rpc('writeConfig', beforeRemove)).status, 'conflict', 'stale full snapshot blocked')
  assert.equal((await rpc('writeConfig', { revision: beforeRemove.revision, edits: [
    { key: `item:${stalePick.file}:excluded`, after: true },
  ] })).status, 'conflict', 'old pool edit cannot bring back a deleted file')
  assert.deepEqual(onDisk().rotation.items, removed.items)

  // 5b. Server-side advance inside `read`: a due pool advances the cursor and
  //     persists the new state — the shared cadence math (src/shared/rotation.ts)
  //     exercised end-to-end through the real handler.
  const extra = await rpc('rotationAdd', { dataUrl: PNG_1PX, thumb: PNG_1PX })
  assert.equal(extra.items.length, 2, 'rotationAdd: pool re-filled to two items')
  await replaceConfig({ config: { rotation: { enabled: true, mode: 'order', interval: 'daily', current: 0, items: extra.items, lastRotate: '2020-01-01T00:00:00.000Z' } } })
  const reads = await Promise.all([rpc('read', {}), rpc('read', {})])
  assert.equal(reads.filter(r => r.rotated).length, 1, 'two simultaneous reads consume the same deadline only once')
  assert.equal(onDisk().rotation.current, 1, 'read: advanced cursor persisted')
  assert.notEqual(onDisk().rotation.lastRotate, '2020-01-01T00:00:00.000Z', 'read: lastRotate refreshed')
  // And the steady state: a lastRotate from today must not advance again.
  await replaceConfig({ config: { rotation: { ...onDisk().rotation, lastRotate: new Date().toISOString() } } })
  const steady = await rpc('read', {})
  assert.equal(steady.rotated, false, 'read: a fresh lastRotate is not due again')

  // 5c. The 'hourly' cadence survives the sanitizer; an unknown interval still
  //     collapses to 'daily'.
  await replaceConfig({ config: { rotation: { enabled: true, mode: 'order', interval: 'hourly', current: 0, items: [], lastRotate: null } } })
  assert.equal(onDisk().rotation.interval, 'hourly', 'writeConfig: hourly interval persists')
  await replaceConfig({ config: { rotation: { enabled: true, mode: 'order', interval: 'minute', current: 0, items: [], lastRotate: null } } })
  assert.equal(onDisk().rotation.interval, 'daily', 'writeConfig: unknown interval falls back to daily')

  // 5d. rotationRestore rebuilds the pool wholesale: bytes land under the
  //     exported names, the config list matches, and activation works.
  const restored = await rpc('rotationRestore', { revision: (await rpc('peek', {})).revision, items: [{ file: 'wp-export-test.png', thumb: '', dataUrl: PNG_1PX }] })
  assert.equal(restored.ok, true, 'rotationRestore: ok')
  assert.equal(restored.items.length, 1, 'rotationRestore: item list rebuilt')
  assert.ok(existsSync(join(home, '.dsh-any-background-data', 'rotation', 'wp-export-test.png')), 'rotationRestore: file written under the exported name')
  assert.equal(onDisk().rotation.items[0].file, 'wp-export-test.png', 'rotationRestore: config points at the restored file')
  const activatedRestored = await rpc('rotationSet', { index: 0, file: 'wp-export-test.png' })
  assert.equal(activatedRestored.wallpaperUrl, '/dsh-any-background/wallpaper', 'rotationSet: a restored item activates')

  // And the name fence: a traversal-shaped name is refused at the handler
  // (the outer envelope is still ok:true — the refusal rides in value.ok).
  const badRestore = await fetch(`http://127.0.0.1:${port}${RPC_PATH}/${NS}/rotationRestore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'smoke', method: `${NS}/rotationRestore`, payload: { items: [{ file: '../evil.png', thumb: '', dataUrl: PNG_1PX }] } }),
  })
  const badBody = await badRestore.json()
  assert.equal(badBody.result.value.ok, false, 'rotationRestore: path traversal refused')

  // 5e. Issue #35 ②: the urlRefresh config round-trips and its fence holds —
  //     only http(s) URLs pass, unknown shapes collapse to the defaults, and
  //     a stored value survives the sanitizer (a key only the client declared
  //     would be dropped here with an "ignoring unknown config field" warning,
  //     which the drift check above would catch).
  await replaceConfig({ config: { urlRefresh: { enabled: true, url: 'https://example.com/daily.jpg', last: '2020-01-01T00:00:00.000Z' } } })
  assert.deepEqual(onDisk().urlRefresh, { enabled: true, url: 'https://example.com/daily.jpg', last: '2020-01-01T00:00:00.000Z' }, 'writeConfig: urlRefresh persists')
  await replaceConfig({ config: { urlRefresh: { enabled: true, url: 'javascript:alert(1)', last: 42 } } })
  assert.deepEqual(onDisk().urlRefresh, { enabled: true, url: '', last: null }, 'writeConfig: non-http url and non-string last collapse to defaults')
  await replaceConfig({ config: { urlRefresh: null } })
  assert.deepEqual(onDisk().urlRefresh, { enabled: false, url: '', last: null }, 'writeConfig: absent urlRefresh normalizes to defaults')

  // 6. The wallpaper upload route refuses a body whose bytes are not an image
  //    even when the Content-Type claims one (the same fence as the URL
  //    download), and accepts real PNG bytes.
  const uploadRoute = routes.get('/dsh-any-background/wallpaper/upload')
  assert.ok(uploadRoute !== undefined, 'wallpaper upload route registered')
  const uploadServer = createServer((req, res) => { void uploadRoute.handler(req, res, admittedPeer) })
  await new Promise(resolve => uploadServer.listen(0, '127.0.0.1', resolve))
  try {
    const uploadBase = `http://127.0.0.1:${uploadServer.address().port}/dsh-any-background/wallpaper/upload`
    const bad = await fetch(uploadBase, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: Buffer.from('this is definitely not an image'),
    })
    assert.equal(bad.status, 415, 'wallpaper upload: non-image bytes refused with 415')
    const good = await fetch(uploadBase, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: Buffer.from(PNG_1PX.slice('data:image/png;base64,'.length), 'base64'),
    })
    assert.equal(good.status, 200, 'wallpaper upload: real PNG bytes accepted')
    const goodBody = await good.json()
    assert.match(goodBody.wallpaperKey, /^[0-9a-f]{16}$/, 'wallpaper upload: content key returned')
    // The same bytes must hash to the same key through a later `read`, or the
    // client would store one frame under a key the next boot cannot find.
    const keyed = await rpc('read', {})
    assert.equal(keyed.wallpaperKey, goodBody.wallpaperKey, 'read: wallpaperKey matches the uploaded bytes')
  } finally {
    await new Promise(resolve => uploadServer.close(resolve))
  }

  // 6b. Stage two complete themes, including same-named media. A rejected
  // second side must not change the current config or any active bytes.
  const base = `http://127.0.0.1:${port}${RPC_PATH}`
  const uploadThemes = (scope, header, parts) => {
    const manifest = Buffer.from(JSON.stringify(header))
    return fetch(`${base}/theme/upload?scope=${scope}&dark=true`, {
      method: 'POST', headers: { 'X-Theme-Manifest-Size': String(manifest.length) }, body: Buffer.concat([manifest, ...parts]),
    })
  }
  const png = Buffer.from(PNG_1PX.split(',')[1], 'base64')
  const darkPng = Buffer.concat([png, Buffer.alloc(100_000)]) // split across chunks
  const video = Buffer.from('000000186674797069736f6d00000200', 'hex')
  const part = (image, hue) => ({
    config: { color: [hue, 0.6, 0.45], bgMode: 'tile', videoMime: 'video/mp4',
      rotation: { enabled: true, mode: 'order', interval: 'reload', current: 0, activeFile: 'same.png', items: [
        { file: 'same.png', bgMode: 'center', excluded: true }, { file: 'two.png', bgMode: 'invalid', excluded: 'true' },
      ] } },
    imageBytes: image.length, videoBytes: video.length, poolBytes: [image.length, png.length],
  })
  const header = { policy: { mode: 'system', dayStart: 'xx:xx' }, themes: { light: part(png, 10), dark: part(darkPng, 200) } }
  const bytes = [png, video, png, png, darkPng, video, darkPng, png]
  const beforeImport = onDisk()
  for (const body of [bytes.slice(0, -1), [...bytes, png], [...bytes.slice(0, -1), Buffer.alloc(png.length)]]) {
    const bad = await uploadThemes('', header, body)
    assert.equal(bad.status, 400, 'incomplete, extra or mislabeled asset rejected')
    assert.deepEqual(onDisk(), beforeImport)
  }
  const unsafe = structuredClone(header)
  unsafe.themes.dark.config.rotation.items[0].file = '../escape.png'
  assert.equal((await uploadThemes('', unsafe, bytes)).status, 400)
  const large = structuredClone(header)
  large.themes.dark.imageBytes = 100 * 1024 * 1024 + 1
  assert.equal((await (await uploadThemes('', large, [])).json()).limit, '100 MB')
  const paired = await (await uploadThemes('', header, bytes)).json()
  assert.equal(paired.pair?.active, 'dark', 'follow the requesting device')
  assert.equal(paired.pair.dayStart, '07:00')
  assert.equal(paired.rotated, false, 'import is not a reload')
  const { scope } = paired
  const light = await rpc('peek', { scope, side: 'light' })
  assert.notEqual(light.wallpaperKey, paired.wallpaperKey)
  assert.equal(light.config.rotation.activeFile, 'same.png')
  assert.deepEqual(light.config.rotation.items, [
    { file: 'same.png', thumb: '', bgMode: 'center', excluded: true }, { file: 'two.png', thumb: '' },
  ])
  const poolFile = async token => Buffer.from(await (await fetch(`${base}/rotation/file?scope=${token}&f=same.png`)).arrayBuffer())
  assert.deepEqual(await poolFile(scope), darkPng)
  assert.deepEqual(await poolFile(light.scope), png)
  assert.equal((await fetch(`${base}/wallpaper?scope=../../bad`)).status, 409)
  assert.deepEqual(Buffer.from(await (await fetch(new URL(paired.wallpaperUrl, base))).arrayBuffer()), darkPng)
  const range = await fetch(new URL(paired.videoUrl, base), { headers: { Range: 'bytes=4-7' } })
  assert.equal(range.status, 206)
  assert.equal(await range.text(), 'ftyp')
  const savedPair = onDisk()
  assert.equal((await uploadThemes(scope, header, bytes.slice(0, -2))).status, 400)
  assert.deepEqual(onDisk(), savedPair)
  assert.deepEqual(await poolFile(scope), darkPng, 'failed re-import preserves both pools')
  const manual = await rpc('selectTheme', { scope, patch: { mode: 'light' }, env: { dark: true } })
  assert.equal(manual.scope, light.scope)
  assert.equal(manual.config.color[0], 10)
  assert.equal(manual.config.rotation.current, 0)
  const boot = await rpc('read', { env: { dark: true } })
  assert.equal(boot.pair.active, 'light', 'manual selection persists over dark OS preference')
  assert.equal(boot.config.rotation.activeFile, 'two.png', 'reload advances only the selected side, skipping exclusions')
  assert.equal(onDisk().themes.dark.rotation.activeFile, 'same.png')
  assert.equal(await rpc('batchThemes', { scope, targets: ['light', 'dark'], patch: { bgMode: 'fill', mode: 'order', interval: 'weekly', enabled: false } }), true)
  assert.equal(await rpc('batchThemes', { scope, targets: ['light'], patch: { bgMode: 'stretch', enabled: 'invalid', items: [] } }), true)
  assert.equal(onDisk().themes.dark.bgMode, 'fill')
  assert.equal(onDisk().themes.light.bgMode, 'stretch')
  for (const config of Object.values(onDisk().themes)) {
    assert.equal(config.rotation.interval, 'weekly')
    assert.equal(config.rotation.enabled, false)
    assert.equal(config.rotation.items[0].bgMode, 'center')
    assert.equal(config.rotation.items[0].excluded, true)
  }
  await rpc('rotationSet', { scope, index: 0, file: 'same.png' })
  assert.equal(onDisk().themes.dark.rotation.activeFile, 'same.png', 'excluded images are manually selectable')
  const uploaded = await fetch(`${base}/wallpaper/upload?scope=${scope}`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png })
  assert.equal(uploaded.status, 200)
  assert.equal(onDisk().themes.dark.rotation.activeFile, null, 'a non-pool upload clears the binding')
  const timed = await rpc('selectTheme', { scope, patch: { mode: 'time', dayStart: '22:00', nightStart: '06:00' }, env: { minutes: 720 } })
  assert.equal(timed.pair.active, 'dark')
  assert.equal((await rpc('read', { env: { minutes: 0 } })).pair.active, 'light')
  await Promise.all([light.scope, scope].map((token, i) => replaceConfig({ scope: token, config: { blur: i + 5, rotation: { activeFile: 'missing.png' } } })))
  assert.equal(onDisk().themes.light.blur, 5)
  assert.equal(onDisk().themes.dark.blur, 6)
  assert.equal(onDisk().themes.dark.rotation.activeFile, null)

  // Same scope, same initial snapshot: independent edits commute even when
  // both address the same nested map. Failed or repeated saves are atomic.
  const basePage = await rpc('peek', { scope, side: 'dark' })
  const { revision, config } = basePage
  const edit = (...edits) => rpc('writeConfig', { scope, revision, edits })
  const sidebar = { key: 'blurs.sidebar', before: config.blurs.sidebar, after: 16 }
  const input = { key: 'blurs.input', before: config.blurs.input, after: 21 }
  const concurrent = await Promise.all([edit(sidebar), edit(input), rpc('rotationAdd', { scope, dataUrl: PNG_1PX }), rpc('rotationAdd', { scope, dataUrl: PNG_1PX })])
  assert.deepEqual(concurrent.slice(0, 2).map(x => x.status), ['saved', 'saved'])
  assert.deepEqual(concurrent.slice(2).map(x => x.ok), [true, true])
  const afterBoth = onDisk().themes.dark
  assert.equal(afterBoth.blurs.sidebar, 16)
  assert.equal(afterBoth.blurs.input, 21)
  assert.equal(afterBoth.rotation.items.length, 2)
  assert.equal((await edit(sidebar)).status, 'saved', 'lost acknowledgement can be retried')
  assert.equal((await edit({ key: 'blur', before: 6, after: 12 }, { ...input, after: 36 })).status, 'conflict')
  assert.deepEqual(onDisk().themes.dark, afterBoth, 'a conflict must not partially apply the other fields')
  assert.equal((await edit({ key: 'rotation.items', before: [], after: [] })).status, 'conflict')
  assert.equal((await edit({ key: '__proto__', after: { polluted: true } })).status, 'conflict')
  const fresh = await rpc('sync', { scope, revision, env: { minutes: 720 } })
  assert.deepEqual(fresh.config, afterBoth)
  assert.equal(await rpc('sync', { scope, revision: fresh.revision, env: { minutes: 720 } }), null, 'unchanged sync is cheap')
  const emptyTheme = { policy: null, themes: { single: { config: { color: [1, 0, 0] }, imageBytes: 0, videoBytes: 0, poolBytes: [] } } }
  const solo = await (await uploadThemes(scope, emptyTheme, [])).json()
  assert.equal((await edit(input)).status, 'conflict', 'an imported library invalidates an old queued write')
  assert.equal((await rpc('sync', { scope, revision })).scope, solo.scope, 'non-advancing refresh recovers across imports')
  assert.equal(solo.pair, null, 'single imports leave pair mode')
  assert.equal((await uploadThemes(scope, header, bytes)).status, 409, 'stale generation cannot overwrite newer import')
  // A full pair must survive upload and reload with its final item and color.
  const fullSide = (hue, length = 40) => ({
    config: { rotation: { enabled: true, mode: 'order', interval: 'halfHourly', current: 38, activeFile: '38.png',
      lastRotate: new Date(Date.now() - 1_801_000).toISOString(),
      items: Array.from({ length }, (_, i) => ({ file: `${i}.png`, color: [hue + i, 0.3, 0.15] })) } },
    imageBytes: png.length, videoBytes: 0, poolBytes: Array(length).fill(png.length),
  })
  const many = { policy: { mode: 'system' }, themes: { light: fullSide(10), dark: fullSide(200) } }
  const fullPair = await (await uploadThemes(solo.scope, many, Array(82).fill(png))).json()
  const halfHour = await rpc('read', { env: { dark: true } })
  assert.equal(halfHour.rotated, true)
  assert.equal(halfHour.config.rotation.activeFile, '39.png')
  assert.equal(halfHour.config.rotation.interval, 'halfHourly')
  assert.deepEqual(halfHour.config.color, [239, 0.3, 0.15])
  assert.equal(onDisk().themes.light.rotation.current, 38)
  assert.equal((await rpc('read', { env: { dark: true } })).rotated, false)
  assert.equal((await rpc('rotationSet', { scope: fullPair.scope, index: 31, file: '31.png' })).ok, true)
  assert.deepEqual(onDisk().themes.dark.color, [231, 0.3, 0.15])
  const intact = onDisk()
  many.themes.dark = fullSide(200, 41)
  assert.equal((await uploadThemes(fullPair.scope, many, Array(83).fill(png))).status, 400)
  assert.deepEqual(onDisk(), intact, 'reject overflow without truncating either side')
  if (process.argv.includes('--browser')) {
    assert.equal((await uploadThemes(fullPair.scope, emptyTheme, [])).status, 200)
    const { checkThemeUi } = await import('./theme-browser-check.mjs')
    await checkThemeUi({ origin: `http://127.0.0.1:${port}`, onDisk, host: first.host })
  }

  // 7. The sanitizer must not call any of these keys unknown — that warning is
  //    exactly what the bug report captured.
  const drift = warnings.filter(w => w.includes('ignoring unknown config field'))
  assert.deepEqual(drift, [], `unexpected config drift warnings: ${drift.join(' | ')}`)

  // 8. Version gate + bundle freshness (§C, §0). `app-boot`'s `unmetRequirements`
  //    reads `engines.dsh` ALONE when present and ignores peerDependencies, so the
  //    four manifest places can silently disagree; and `lib/` is the publishable, so
  //    a `src/` change that was never bundled ships the OLD version facts.
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const gateStrings = {
    'engines.dsh': manifest.engines.dsh,
    'dsh.compatibility.dsh': manifest.dsh.compatibility.dsh,
    'dependency @deepseek-ai/dsh-home-paths': manifest.dependencies['@deepseek-ai/dsh-home-paths'],
    ...Object.fromEntries(Object.entries(manifest.peerDependencies)
      .filter(([name]) => name.startsWith('@deepseek-ai/dsh-'))
      .map(([name, range]) => [`peer ${name}`, range])),
  }
  const verified = Object.keys(manifest.dsh.compatibility.dshReleases)
  assert.ok(verified.length > 0, 'dshReleases names no verified host build')
  assert.equal(Object.keys(gateStrings).length, 9, 'engine, compatibility, home-paths and six client peers')
  for (const [where, range] of Object.entries(gateStrings)) {
    assert.equal(range, manifest.engines.dsh, `${where} disagrees with the enforced host gate`)
    assert.ok(range.length <= 256, `${where} would be discarded by dshmarket (#47)`)
  }
  //    A FIFTH gate place lives outside package.json: `pnpm-lock.yaml` records each peer
  //    range as an importer `specifier`, and CI installs the publish job with
  //    `--frozen-lockfile`. Widen the range without re-resolving the lock and the release
  //    cuts a GitHub release whose npm publish silently never happens (`b25114a`, v0.5.1).
  const lock = readFileSync(new URL('../pnpm-lock.yaml', import.meta.url), 'utf8').replaceAll('\r\n', '\n')
  const packagesAt = lock.indexOf('\npackages:')
  const importers = packagesAt > 0 ? lock.slice(0, packagesAt) : lock
  for (const [name, range] of Object.entries({ ...manifest.peerDependencies, ...manifest.dependencies })) {
    if (!name.startsWith('@deepseek-ai/dsh')) continue
    const spec = new RegExp(`'${name}':\\n[ ]*specifier: (.+)`).exec(importers)?.[1]?.trim().replace(/^'(.*)'$/, '$1')
    assert.equal(spec, range,
      `pnpm-lock.yaml disagrees with package.json for ${name} — CI's --frozen-lockfile install fails and the release never reaches npm (§C)`)
  }
  const reactSpec = /\n      react:\n[ ]*specifier: (.+)/.exec(importers.replaceAll('\r\n', '\n'))?.[1]?.trim()
  assert.equal(reactSpec, manifest.peerDependencies.react, 'React peer range must also match the lock importer')
  // Each verified build must route to an adapter folder, through a channel the
  // client bundle actually carries — a `SUPPORTED_RELEASES` row whose channel has
  // no folder is a runtime crash the type system cannot see from here.
  const clientBundle = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const hostBundle = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  for (const release of verified) {
    assert.ok(hostBundle.includes(`'${release}'`) || hostBundle.includes(`"${release}"`),
      `lib/index.js was not rebuilt after ${release} joined SUPPORTED_RELEASES (§0: lib/ IS the release)`)
  }
  const channels = new Set(
    (hostBundle.match(/channel: (['"])(0\.[^'"]+)\1/g) ?? []).map(s => s.slice(10, -1)),
  )
  assert.ok(channels.size >= 2, `expected one channel per verified patch line, got ${[...channels].join(',') || '(none)'}`)
  for (const channel of channels) {
    assert.ok(clientBundle.includes(`'${channel}'`) || clientBundle.includes(`"${channel}"`),
      `channel ${channel} is routed by the node half but has no adapter in lib/client.js (§D)`)
  }

  // Inline `code` chips (:not(pre)>code) must never receive backdrop-filter:
  // when laid out as `display:inline` and wrapped across lines (e.g. prose
  // tables in dsh-genui or compact markdown), Chromium frosts the union
  // bounding box across lines and obscures sibling text on the same line.
  assert.doesNotMatch(
    clientBundle,
    /:not\(pre\)>code\{[^}]*backdrop-filter:var\(--dsh-any-blur-prod/,
    'lib/client.js must not apply backdrop-filter to :not(pre)>code (cross-line blur mosaic)',
  )
  assert.match(
    clientBundle,
    /:not\(pre\)>code\{background-color:color-mix\(/,
    'lib/client.js must retain alpha modulation (color-mix) for :not(pre)>code',
  )

  if (!legacy) assert.equal(admissionCalls > 0, directAdmission, 'direct admission only runs without a WebServer peer')
  originalWarn(`smoke: PASS (${first.host.version ?? 'custom'}, ${legacy ? 'requestRejection' : directAdmission ? 'connection.admit' : 'WebServer admitted peer'}) — admission, settings, profiles, paired imports, rollback, batch edits, rotation, uploads, version gate`)
} finally {
  console.warn = originalWarn
  await new Promise(resolve => server.close(resolve))
  rmSync(sandbox, { recursive: true, force: true })
}
