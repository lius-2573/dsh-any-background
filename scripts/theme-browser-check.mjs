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

async function reactBundle() {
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
function fixture() {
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

export async function checkThemeUi({ origin, onDisk }) {
  const { chromium } = require(require.resolve('playwright-core', { paths: [process.env.DAB_PLAYWRIGHT || process.cwd()] }))
  const react = await reactBundle()
  const browser = await chromium.launch({ headless: true, executablePath: process.env.DAB_CHROMIUM })
  try {
    const errors = []
    const page = await browser.newPage({ reducedMotion: 'reduce', colorScheme: 'light' })
    page.setDefaultTimeout(5000)
    page.on('pageerror', e => errors.push(e.message))
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })
    await page.route(`${origin}/fixture`, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><style>body{margin:0;padding:0 16px;font:14px Arial}</style><div id="root"></div>' }))
    const ready = () => page.locator('.dab-root[aria-busy="false"]').waitFor()
    const launch = async lang => {
      await page.goto(`${origin}/fixture`)
      await page.addScriptTag({ content: react })
      await page.evaluate(fixture)
      await page.addScriptTag({ path: resolve('lib/client.js') })
      await page.evaluate(language => window.mount(language), lang)
      await ready()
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
        rotation: { items: pool.map(({ file, thumb }) => ({ file, thumb })), current: 0, enabled: false, mode: 'order', interval: 'reload' } }, wallpaper, pool }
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
    await batch.locator('select').nth(3).selectOption('weekly')
    if (process.env.DAB_SCREENSHOTS) {
      await page.locator('.dab-toast').waitFor({ state: 'hidden' })
      await page.setViewportSize({ width: 1060, height: 1150 })
      await page.evaluate(() => window.scrollTo(0, 0))
      await page.screenshot({ path: resolve(process.env.DAB_SCREENSHOTS, 'paired-themes.png') })
    }
    await batch.locator('button').click(); await ready()
    assert.equal(onDisk().themes.light.bgMode, 'stretch')
    assert.equal(onDisk().themes.dark.rotation.interval, 'weekly')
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
    await nav(4)
    const download = page.waitForEvent('download')
    await page.locator('.dab-profile-grid button').first().click()
    const pair = JSON.parse(readFileSync(await (await download).path(), 'utf8'))
    assert.equal(pair.version, 4)
    assert.equal(pair.themes.dark.wallpaper, b)
    assert.equal(pair.themes.light.wallpaper, c)
    assert.equal(pair.themes.light.config.rotation.items[2].bgMode, 'tile')
    const previous = onDisk().id
    await page.locator('.dab-profile-grid input[type=file]').setInputFiles(file(pair)); await ready()
    await scheme('dark')
    assert.notEqual(onDisk().id, previous)
    await page.emulateMedia({ colorScheme: 'light' }); await scheme('light')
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
    console.log(`theme browser: PASS (Chromium ${browser.version()}, both bundles, merge/switch/batch/export/restore, two surfaces × two locales × four widths)`)
  } finally { await browser.close() }
}
