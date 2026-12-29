/** Optional React/browser round trip: node scripts/smoke.mjs --browser.
 * Uses the shipped bundles, smoke's isolated home and HTTP routes, not a DSH
 * process. DAB_PLAYWRIGHT can name a directory containing playwright-core;
 * DAB_CHROMIUM may point at a locally installed Chromium executable. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const resolveModule = id => require.resolve(id, { paths: [process.cwd(), resolve('node_modules/.pnpm')] })

export async function reactBundle() {
  const { rolldown } = await import(pathToFileURL(createRequire(require.resolve('tsdown')).resolve('rolldown')).href)
  const entry = '\0theme-fixture'
  const modules = ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client']
  const bundle = await rolldown({
    input: entry, platform: 'browser', define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{
      name: 'fixture', resolveId: id => id === entry ? entry : null,
      load: id => id !== entry ? null : `window.deps = {${modules.map(name =>
        `${JSON.stringify(name)}:require(${JSON.stringify(resolveModule(name))})`).join(',')}}`,
    }],
  })
  try { return (await bundle.generate({ format: 'iife' })).output[0].code }
  finally { await bundle.close() }
}

// Minimal host services. Both the RPC envelope and rendering still pass through
// the actual plugin, including its store bindings and system media listener.
export function fixture() {
  const React = window.deps.react
  window.deps['@deepseek-ai/dsh-client-store'] = { defineStore: ({ init, actions }) => {
    let state = init()
    const listeners = new Set()
    return {
      getSnapshot: () => state,
      subscribe: cb => { listeners.add(cb); return () => listeners.delete(cb) },
      actions: Object.fromEntries(Object.entries(actions).map(([name, fn]) => [name, (...args) => {
        state = { ...state }; fn(state, ...args); listeners.forEach(cb => cb())
      }])),
    }
  } }
  window.__ModuleLoader__ = { load: ({ factory }) => { window.plugin = factory(name => window.deps[name]) } }
  window.mount = lang => {
    const cleanups = []
    let dict, section, skin, preference = 'default'
    const root = window.deps['react-dom/client'].createRoot(document.querySelector('#root'))
    window.plugin.apply({
      effect(fn) { const clean = fn(); if (typeof clean === 'function') cleanups.push(clean) },
      on: () => () => {},
      theme: {
        getTheme: () => ({ preference, themes: [{ id: 'default', colorScheme: 'light', tokens: {} }, ...(skin ? [skin] : [])] }),
        register: value => { skin = value; return () => { skin = null } },
        setTheme: id => { preference = id; document.documentElement.dataset.scheme = skin?.colorScheme ?? 'light' },
      },
      locale: { register: (_, data) => { dict = data[lang] }, bind: () => key => dict[key] ?? key },
      slots: {
        inject: (key, fn) => { if (key === 'settings.section') fn() },
        register: (meta, Component) => { section = { meta, Component } },
      },
      connection: { rpc: { call: async (channel, method, payload) => {
        const r = await fetch(`${channel}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'client-request', rpcId: 'browser', method, payload }) })
        return (await r.json()).result
      } } },
    })
    const store = section.meta.store
    const useStore = selector => React.useSyncExternalStore(store.subscribe, () => selector(store.getSnapshot()))
    const props = { ...section.meta.inject(store.actions), useStore }
    window.renderSurface = surface => {
      document.querySelector('#root').style.height = surface === 'sidebar' ? '100vh' : 'auto'
      root.render(React.createElement(section.Component, { ...props, surface }))
    }
    window.renderSurface('settings')
    window.unmount = () => { root.unmount(); cleanups.reverse().forEach(clean => clean()) }
  }
}

async function exportPair(page) {
  await page.locator('.dab-nav-item').nth(4).click()
  const download = page.waitForEvent('download')
  await page.locator('.dab-profile-grid button').first().click()
  return JSON.parse(readFileSync(await (await download).path(), 'utf8'))
}

// Independent browser contexts share only smoke's HTTP server and disk. In
// particular, neither tab can learn about the other's edits via localStorage.
async function checkTwoPages(a, b, launch, onDisk, pool) {
  const light = () => onDisk().themes.light
  const blur = page => page.getByRole('spinbutton', { name: '背景模糊' })
  const opacity = page => page.getByRole('spinbutton', { name: '背景透明度' })
  const background = page => page.locator('.dab-nav-item').nth(3).click()
  const openB = async () => { await launch('zh', b); await background(b) }
  const save = (page, input, value, persisted) => Promise.all([
    page.waitForResponse(r => r.url().endsWith('/writeConfig') && persisted(light())),
    input.fill(String(value)),
  ])
  const saveBlur = value => save(a, blur(a), value, config => config.blur === value)

  await background(a)
  await openB()
  assert.equal(light().rotation.enabled, false, 'a reload must not rotate this fixture')
  for (const page of [a, b]) {
    assert.equal(await page.locator('.dab-thumb-pick').nth(2).getAttribute('aria-current'), 'true')
  }
  await saveBlur(11)
  const first = light()
  await openB() // pagehide with no local changes
  assert.deepEqual(light(), first, 'an idle stale page must not write its snapshot on reload')
  assert.equal(await blur(b).inputValue(), '11', 'fresh boot sees the other page’s edit')

  // Change the actual wallpaper as well as a scalar. A stale whole-config
  // save would put the old cursor and palette back over the new image bytes.
  await a.locator('.dab-thumb-pick').first().click()
  await a.waitForFunction(() => document.querySelector('.dab-thumb-pick')?.getAttribute('aria-current') === 'true')
  await saveBlur(17)
  const selected = light()
  assert.equal(selected.rotation.activeFile, pool[0].file)
  assert.equal(await blur(b).inputValue(), '11', 'B still holds the previous snapshot')
  await save(b, opacity(b), 62, config => config.wallpaperOpacity === 0.62)
  await openB()
  const merged = light()
  assert.equal(merged.blur, 17, 'B changing opacity must not revert A’s saved blur')
  assert.equal(merged.wallpaperOpacity, 0.62)
  assert.deepEqual(merged.rotation, selected.rotation)
  assert.deepEqual(merged.color, selected.color)
  assert.equal(await blur(b).inputValue(), '17')
  assert.equal(await opacity(b).inputValue(), '62')
  const restored = (await exportPair(b)).themes.light
  assert.equal(restored.wallpaper, pool[0].dataUrl)
  assert.deepEqual(restored.pool, pool)

  await background(b)
  await saveBlur(23)
  assert.equal(light().wallpaperOpacity, 0.62, 'a later edit on A must also preserve B’s opacity')
  // A same-field edit from the older snapshot must not silently win. Wait
  // for its round trip even when the server rejects it without writing.
  await save(b, blur(b), 31, () => true)
  await b.locator('.dab-toast-err').waitFor()
  await b.waitForFunction(() => document.querySelector('input[aria-label="背景模糊"]')?.value === '23')
  await openB()
  assert.equal(light().blur, 23, 'a stale conflicting edit must not overwrite A')
  assert.equal(await blur(b).inputValue(), '23')

  // Also navigate inside the debounce window. The browser can cancel an
  // unload fetch; whether delivered or not, it must never roll A back.
  await saveBlur(29)
  await opacity(b).fill('47')
  await openB()
  assert.equal(await blur(b).inputValue(), '29')
  assert.equal(light().blur, 29, 'pagehide with a pending slider edit must preserve A')
  await b.close()
}

async function checkLiveTabs(a, b, launch, onDisk, png) {
  const light = () => onDisk().themes.light
  const open = async page => {
    await launch('zh', page)
    await page.locator('.dab-nav-item').nth(3).click()
  }
  await open(a); await open(b)
  const slider = (page, name) => page.getByRole('spinbutton', { name })
  const seen = (page, value) => page.waitForFunction(v => document.querySelector('input[aria-label="背景模糊"]')?.value === v, String(value))
  const before = light().rotation
  const write = a.waitForRequest(r => r.url().endsWith('/writeConfig'))
  await slider(a, '背景模糊').fill('35')
  const { payload } = (await write).postDataJSON()
  assert.equal(payload.config, undefined, 'do not echo the full pool / old theme on a slider change')
  assert.deepEqual(payload.edits, [{ key: 'blur', before: 29, after: 35 }])
  await seen(b, 35) // same browser: no focus event and no reload
  assert.deepEqual(light().rotation, before, 'peer sync must never rotate on its own')

  // Hold one edit in flight while its peer commits an unrelated one. A sync
  // arriving in this interval must not discard the unsaved opacity.
  let release
  const held = new Promise(resolve => { release = resolve })
  await b.route('**/dshAnyBackground/writeConfig', async route => { await held; await route.continue() }, { times: 1 })
  const pending = b.waitForRequest(r => r.url().endsWith('/writeConfig'))
  await slider(b, '背景透明度').fill('69')
  await pending
  try {
    const committed = a.waitForResponse(r => r.url().endsWith('/writeConfig'))
    await slider(a, '背景模糊').fill('38')
    await committed
  } finally { release() }
  await seen(b, 38)
  assert.equal(light().wallpaperOpacity, 0.69)
  assert.equal(await slider(b, '背景透明度').inputValue(), '69')
  await a.waitForFunction(() => document.querySelector('input[aria-label="背景透明度"]')?.value === '69')

  // A stale tab must not resurrect a removed file. Then immediately edit a
  // new entry, whose file identity did not exist in the original baseline.
  await a.locator('.dab-thumb-x').last().click()
  await b.waitForFunction(() => document.querySelectorAll('.dab-thumb-pick').length === 2)
  await b.locator('.dab-rotation input[type=file]').setInputFiles({ name: 'new.png', mimeType: 'image/png', buffer: Buffer.from(png.split(',')[1], 'base64') })
  await a.waitForFunction(() => document.querySelectorAll('.dab-thumb-pick').length === 3)
  await b.locator('.dab-thumb-select input').last().check()
  await b.locator('.dab-item-batch select').last().selectOption('exclude')
  await b.locator('.dab-item-batch button').click()
  await a.waitForFunction(() => document.querySelectorAll('.dab-thumb-pick')[2]?.querySelector('.dab-thumb-note'))
  assert.equal(light().rotation.items[2].excluded, true)
  assert.notEqual(light().rotation.items[2].file, before.items[2].file)
  assert.equal((await exportPair(a)).themes.light.pool[2].dataUrl, png)
  await b.close()
}

async function checkManagerSurface(page, host) {
  // Put the two generations side by side: exactly one set of native groups
  // should receive a frost plate after the read verdict replaces `unknown`.
  const actual = await page.evaluate(() => {
    const panel = document.createElement('section')
    panel.dataset.pluginPanel = ''
    panel.style.cssText = 'width:240px;--dsh-any-blur-settings:blur(13px)'
    panel.innerHTML = '<section data-plugin-scope="global"><ul></ul></section>' +
      '<section data-plugin-loading><ul></ul></section>' +
      '<div data-plugin-scroll-list><section data-mine-group="installed" style="width:100%"></section></div>'
    document.body.append(panel)
    const result = [...panel.querySelectorAll('ul, [data-mine-group]')].map(group => {
      const root = getComputedStyle(group)
      const before = getComputedStyle(group, '::before')
      const paint = [root.isolation, root.backdropFilter, before.backdropFilter, before.pointerEvents]
      group.innerHTML = '<div role="dialog"></div>'
      return [...paint, getComputedStyle(group).isolation, group.offsetWidth <= panel.clientWidth]
    })
    panel.remove()
    return result
  })
  const frosted = ['isolate', 'none', 'blur(13px)', 'none', 'auto', true]
  const untouched = ['auto', 'none', 'none', 'auto', 'auto', true]
  assert.deepEqual(actual, host.channel === '0.4.0' ? [untouched, untouched, frosted] : [frosted, frosted, untouched],
    `${host.version}: plugin manager underlay must match the host and release dialogs`)
}

export async function checkThemeUi({ origin, onDisk, host }) {
  const { chromium } = require(require.resolve('playwright-core', { paths: [process.env.DAB_PLAYWRIGHT || process.cwd()] }))
  const react = await reactBundle()
  const browser = await chromium.launch({ headless: true, executablePath: process.env.DAB_CHROMIUM })
  try {
    const errors = []
    const newPage = async context => {
      const page = await (context ?? await browser.newContext({ reducedMotion: 'reduce', colorScheme: 'light' })).newPage()
      page.setDefaultTimeout(5000)
      page.on('pageerror', e => errors.push(e.message))
      page.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })
      await page.route(`${origin}/fixture`, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><style>body{margin:0;padding:0 16px;font:14px Arial}</style><div id="root"></div>' }))
      return page
    }
    const page = await newPage()
    const ready = (target = page) => target.locator('.dab-root[aria-busy="false"]').waitFor()
    const launch = async (lang, target = page) => {
      if (target.url() === `${origin}/fixture`) await target.reload()
      else await target.goto(`${origin}/fixture`)
      await target.addScriptTag({ content: react })
      await target.evaluate(fixture)
      await target.addScriptTag({ path: resolve('lib/client.js') })
      await target.evaluate(language => window.mount(language), lang)
      await ready(target)
    }
    const file = data => ({ name: 'theme.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(data)) })
    const nav = async index => page.locator('.dab-nav-item').nth(index).click()
    const mode = async id => { await page.locator(`.dab-pair-bar [data-mode="${id}"]`).click(); await ready() }
    const scheme = async id => {
      await page.waitForFunction(side => document.documentElement.dataset.scheme === side &&
        document.querySelector('[data-dsh-any-background-wallpaper]')?.style.backgroundImage.includes(`-${side}`), id)
      await ready()
    }
    await launch('zh')
    await checkManagerSurface(page, host)
    const [a, b, c] = await page.evaluate(() => [['#e6efff', '#d0ebee'], ['#17213f', '#5e558c'], ['#f7cbac', '#8993c7']].map(colors => {
      const canvas = document.createElement('canvas'); canvas.width = 144; canvas.height = 96
      const ctx = canvas.getContext('2d')
      const gradient = ctx.createLinearGradient(0, 96, 144, 0)
      gradient.addColorStop(0, colors[0]); gradient.addColorStop(1, colors[1])
      ctx.fillStyle = gradient; ctx.fillRect(0, 0, 144, 96)
      ctx.fillStyle = '#ffffff50'; ctx.beginPath(); ctx.arc(91, 36, 17, 0, Math.PI * 2); ctx.fill()
      ctx.beginPath(); ctx.moveTo(0, 70); ctx.quadraticCurveTo(74, 88, 144, 41)
      ctx.lineTo(144, 96); ctx.lineTo(0, 96); ctx.fill()
      return canvas.toDataURL()
    }))
    const single = (wallpaper, hue) => {
      const pool = [a, b, c].map((dataUrl, i) => ({ file: `img-${i}.png`, thumb: dataUrl, dataUrl }))
      return { version: 3, config: { color: [hue, 0.52, wallpaper === a ? 0.84 : 0.16], bgMode: 'fill', backgroundType: 'image',
        rotation: { items: pool.map(({ file, thumb }, i) => ({ file, thumb, color: [hue + i, 0.4, 0.8] })),
          current: 0, enabled: false, mode: 'order', interval: 'reload' } }, wallpaper, pool }
    }
    await page.locator('.dab-color-heading button').click()
    await page.locator('[data-side=light]').setInputFiles(file(single(a, 215)))
    const original = onDisk()
    await page.locator('[data-side=dark]').setInputFiles(file({ version: 4 }))
    await page.locator('.dab-pair-merge button').click()
    await page.locator('.dab-toast-err').waitFor()
    assert.deepEqual(onDisk(), original, 'a malformed second export never touches the first')
    await page.locator('[data-side=dark]').setInputFiles(file(single(b, 190)))
    await page.locator('.dab-pair-merge button').click()
    await scheme('light')
    assert.equal(onDisk().themes.light.rotation.activeFile, 'img-0.png', 'legacy cursor matches active bytes')
    assert.equal(onDisk().themes.dark.rotation.activeFile, null, 'legacy cursor does not own an unrelated upload')
    await page.emulateMedia({ colorScheme: 'dark' }); await scheme('dark')
    await mode('light'); await scheme('light')
    assert.equal(onDisk().policy.mode, 'light')
    const batch = page.locator('.dab-pair-batch')
    await batch.locator('select').nth(0).selectOption('stretch')
    await batch.locator('select').nth(3).selectOption('halfHourly')
    if (process.env.DAB_SCREENSHOTS) {
      await page.locator('.dab-toast').waitFor({ state: 'hidden' })
      await page.setViewportSize({ width: 1060, height: 1150 })
      await page.evaluate(() => window.scrollTo(0, 0))
      await page.screenshot({ path: resolve(process.env.DAB_SCREENSHOTS, 'paired-themes.png') })
    }
    await batch.locator('button').click(); await ready()
    assert.equal(onDisk().themes.light.bgMode, 'stretch')
    assert.equal(onDisk().themes.dark.rotation.interval, 'halfHourly')
    await nav(3)
    for (const i of [0, 2]) await page.locator('.dab-thumb-select input').nth(i).check()
    await page.locator('.dab-item-batch select').first().selectOption('tile')
    await page.locator('.dab-item-batch select').last().selectOption('exclude')
    if (process.env.DAB_SCREENSHOTS) {
      await page.locator('.dab-toast').waitFor({ state: 'hidden' })
      await page.locator('.dab-rotation').screenshot({ path: resolve(process.env.DAB_SCREENSHOTS, 'bulk-wallpapers.png') })
    }
    await page.locator('.dab-item-batch button').click(); await ready()
    await page.waitForFunction(() => document.querySelector('[data-dsh-any-background-wallpaper]').style.backgroundRepeat === 'repeat')
    await page.locator('.dab-thumb-pick').nth(2).click()
    await page.waitForFunction(() => document.querySelectorAll('.dab-thumb-pick')[2].getAttribute('aria-current') === 'true')
    await mode('system'); await scheme('dark')
    assert.equal(onDisk().themes.dark.rotation.items[0].excluded, undefined)
    assert.deepEqual(onDisk().themes.light.rotation.items.map(it => !!it.excluded), [true, false, true])
    assert.equal(onDisk().themes.light.rotation.activeFile, 'img-2.png', 'switch flushes previous cursor')
    assert.deepEqual(onDisk().themes.light.color, [217, 0.4, 0.8], 'the client must not sample over curated HSL')
    const pair = await exportPair(page)
    assert.equal(pair.version, 4)
    assert.equal(pair.themes.dark.wallpaper, b)
    assert.equal(pair.themes.light.wallpaper, c)
    assert.equal(pair.themes.light.config.rotation.items[2].bgMode, 'tile')
    assert.deepEqual(pair.themes.light.config.rotation.items[2].color, [217, 0.4, 0.8])
    const previous = onDisk().id
    await page.locator('.dab-profile-grid input[type=file]').setInputFiles(file(pair)); await ready()
    await scheme('dark')
    assert.notEqual(onDisk().id, previous)
    await page.emulateMedia({ colorScheme: 'light' }); await scheme('light')
    await checkTwoPages(page, await newPage(), launch, onDisk, pair.themes.light.pool)
    await checkLiveTabs(page, await newPage(page.context()), launch, onDisk, c)
    for (const lang of ['zh', 'en']) {
      await launch(lang); await scheme('light')
      for (const width of [1280, 620, 390, 320]) {
        await page.setViewportSize({ width, height: 844 })
        for (const surface of ['settings', 'sidebar']) {
          await page.evaluate(s => window.renderSurface(s), surface)
          await page.locator(`[data-dab-surface="${surface}"]`).waitFor()
          for (const tab of [4, 3]) {
            await nav(tab)
            if (tab === 3) await page.locator('.dab-pool-selection button').click()
            const overflow = await page.evaluate(() => {
              const root = document.querySelector('.dab-root').getBoundingClientRect()
              return Array.from(document.querySelectorAll('.dab-pair-bar button,.dab-batch-fields label,.dab-batch-fields select,.dab-pair-merge button,.dab-thumb,.dab-nav-item'))
                .filter(el => { const b = el.getBoundingClientRect(); return b.left < root.left - 1 || b.right > root.right + 1 || !b.width })
                .map(el => el.className)
            })
            assert.deepEqual(overflow, [], `${lang}/${width}/${surface}/${tab} overflow: ${overflow}`)
          }
        }
      }
    }
    await page.evaluate(() => window.unmount())
    assert.equal(await page.locator('[data-dsh-any-background-wallpaper]').count(), 0)
    assert.deepEqual(errors, [])
    console.log(`theme browser: PASS (Chromium ${browser.version()}, both bundles, merge/switch/batch/export/restore, two-page saves and reloads, two surfaces × two locales × four widths)`)
  } finally { await browser.close() }
}
