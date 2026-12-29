/** Read-only verification against a pinned host source tree, not a host boot. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import semver from 'semver'

const host = resolve(process.argv[2] ?? '')
assert.ok(process.argv[2], 'expected <host-root>')
const git = (...args) => execFileSync('git', args, { cwd: host, encoding: 'utf8' }).trim()
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const baselines = [
  ['0.3.0-alpha.1', '741a7ae1a55f760398cf93ae3fd9dbd97cb07e90'],
  ['0.3.0-rc.1', 'bb6cdc38265d7e445b9ae6e18ff025cc918a9b87'],
  ['0.3.0-rc.2', '3c8592f5417a5cb74e52832ac656260f3a3b58ee'],
]
const installed = process.argv[2] === '--installed'
if (installed) {
  assert.ok(process.argv[3], 'expected --installed <@deepseek-ai/dsh directory> [...]')
  for (const dir of process.argv.slice(3)) checkInstallation(resolve(dir))
}
for (const [version, expected] of installed ? [] : baselines) {
  const ref = 'dsh-v' + version
  const sha = git('rev-parse', `${ref}^{commit}`)
  assert.equal(sha, expected, ref)
  assert.equal(manifest.dsh.compatibility.dshReleases[version], 'compatible')
  checkSource(ref, sha, version)
}
// Allow the caller to check a post-tag checkout reporting the same version.
if (!installed && process.argv[3]) checkSource(process.argv[3], git('rev-parse', `${process.argv[3]}^{commit}`), baselines.at(-1)[0])

// A global npm installation can nest packages under dsh; a local one can
// hoist them. Resolve from the CLI anchor without loading any host plugins.
function checkInstallation(dir) {
  const require = createRequire(resolve(dir, 'package.json'))
  const { name, version } = require('./package.json')
  assert.equal(name, '@deepseek-ai/dsh')
  assert.ok(['0.3.0-rc.4', '0.4.0-rc.1'].includes(version), `unsupported installed fixture: ${version}`)
  assert.equal(manifest.dsh.compatibility.dshReleases[version], 'compatible')
  for (const dependency of ['@deepseek-ai/cordis', '@deepseek-ai/dsh-home-paths']) {
    const range = manifest.dependencies[dependency] ?? manifest.peerDependencies[dependency]
    assert.ok(semver.satisfies(require(`${dependency}/package.json`).version, range), dependency)
  }
  const source = path => {
    if (path === 'apps/cli/package.json') return readFileSync(resolve(dir, 'package.json'), 'utf8')
    const [, family, pkg, file] = path.match(/^packages\/(client|boot|host)\/([^/]+)\/(.+)$/)
    const id = `@deepseek-ai/dsh-${family === 'boot' ? '' : family + '-'}${pkg}`
    const anchor = require.resolve(`${id}/package.json`)
    assert.equal(require(anchor).version, version, id)
    return readFileSync(resolve(dirname(anchor), file), 'utf8')
  }
  checkSource('installed', version, version, source)
}

function checkSource(ref, sha, version, source = path => git('show', `${sha}:${path}`)) {
  const client = path => source(`packages/client/${path}`)
  const gate = source('packages/boot/app-boot/src/plugin-compatibility.ts')
  assert.match(gate, /includePrerelease: true/)
  assert.match(gate, /Object\.hasOwn\(engines, 'dsh'\)/)
  for (const path of ['apps/cli/package.json', 'packages/boot/app-boot/package.json']) {
    assert.equal(JSON.parse(source(path)).version, version, path)
  }
  // The RC4 web frontend statically links store without a separate npm module.
  const bundledStore = installed && version === '0.3.0-rc.4'
  for (const pkg of ['store', 'locale', 'connection', 'ui-settings', 'ui-theme', 'ui-sidebar-right']) {
    if (pkg === 'store' && bundledStore) continue
    const pkgManifest = JSON.parse(source(`packages/client/${pkg}/package.json`))
    assert.ok(pkgManifest.exports['.'], `${pkg}: public root export`)
    if (pkg !== 'store') assert.ok(pkgManifest.exports['./client'], `${pkg}: public client export`)
    else assert.equal(pkgManifest.exports['./client'], undefined, 'store is a static library with a root-only public entry')
  }
  if (bundledStore) console.log('RC4: verify the statically linked client store in the web host, not via Node exports')
  else {
    assert.match(client('store/src/index.ts'), /export \* from '\.\/client\/index.ts'/)
    assert.match(client('store/src/client/index.ts'), /create\(scopeKey\?: string\)/)
  }
  assert.match(client('modules/src/client/system.ts'), /private resolveModuleId/)
  assert.match(client('connection/src/client/rpc.ts'), /async call\(channel, endpoint, payload/)
  assert.match(client('connection/src/rpc-host.ts'), /admit\(request: ConnectionTrustRequest\): PeerAdmission/)
  if (installed) {
    assert.match(client('connection/src/client/index.ts'), /ctx\.provide\('connection', handle\)/)
    assert.match(client('connection/src/rpc-host.ts'), /new Peer\(ctx, \{ principal: \{ kind: 'owner' \}/)
    assert.match(client('connection/src/peer.ts'), /readonly principal: Principal/)
  }
  const web = source('packages/host/webserver/src/index.ts')
  assert.match(web, /await responder.handler\(req, res, admission.peer\)/)
  assert.match(web, /auth\?: WebAuthenticationRule/)
  assert.doesNotMatch(web, /\badmit\(/, 'admit belongs to Connection, not WebServer')
  assert.match(client('ui-settings/src/client/contract/slots.ts'), /'settings.section': \{ kind: 'list'; scope: 'root'/)
  assert.match(client('ui-settings-general/src/client/SettingsRoot.tsx'), /renderSlot\('settings.section.icon'.*?only: row.id/s)
  assert.match(client('ui-sidebar-right/src/client/contract/slots.ts'), /'sidebar.right.pane.tab'/)
  assert.match(client('ui-sidebar-right/src/client/tab-registry.ts'), /register\(definition: SidebarRightTabDefinition/)
  const theme = client('ui-theme/src/client/index.ts')
  for (const method of ['getTheme', 'setTheme', 'register', 'overrideTokens']) assert.ok(theme.includes(`${method}(`), method)
  const tokens = client('ui-theme/src/styles/design-platform.css')
  for (const name of ['--dsw-alias-brand-primary', '--dsw-alias-label-primary-inverted',
    '--dsw-alias-bg-base', '--dsw-specific-sidebar-fill', '--dsw-specific-sidebar-wash-top',
    '--dsw-specific-sidebar-wash-bottom', '--dsw-alias-bg-layer-1', '--dsw-alias-bg-layer-2', '--dsw-alias-bg-layer-3',
    '--dsw-specific-input-major', '--dsw-specific-menu', '--dsw-menu-surface-fill', '--dsw-alias-menu-group-header-fill',
    '--dsw-alias-hovercard-bg']) assert.ok(tokens.includes(`${name}:`), name)
  assert.match(client('ui-theme/src/styles/gradient-shadow-text.css'), /--dsw-menu-backdrop-filter:/)
  assert.match(client('ui-theme/src/styles/base.css'), /body\s*\{[\s\S]*?--dsw-font-family:/)
  const slots = client('ui-conversation/src/client/skeleton/ConversationSession.tsx')
  for (const key of ['conversation.session.header.actions', 'conversation.session.header.utilities',
    'conversation.session.header.corner', 'conversation.session.header.lineage']) assert.ok(slots.includes(`'${key}'`), key)
  assert.match(client('ui-renderer/src/client/scoped-slots.tsx'), /data-slot=\{slotKey\}/)
  assert.match(client('ui-renderer/src/client/styles/document-styles.ts'), /setAttribute\('data-plugin', owner\)/)
  assert.match(client('ui-primitives/src/client/HoverCard.module.css'), /\.surfaceTheme\s*\{[\s\S]*?background: var\(--dsw-alias-bg-layer-1\)/)
  const layout = client('ui-layout/src/client/AppFrame.tsx')
  assert.match(layout, /css\.sidebarCol.*<CenterColumn .*<RightbarColumn /s)
  assert.match(layout, /data-rightbar-col/)
  assert.match(client('ui-primitives/src/client/MenuSurface.tsx'), /data-menu-material/)
  assert.match(client('ui-primitives/src/client/MenuSurface.module.css'), /\.material\s*\{[^}]*z-index: -1;[^}]*background: var\(--dsw-menu-surface-fill\);[^}]*backdrop-filter: var\(--dsw-menu-backdrop-filter\)/)
  const manager = client('ui-plugin-manager/src/client/PluginManagerPage.tsx')
  assert.match(manager, /data-plugin-panel/)
  if (version === '0.4.0-rc.1') {
    const workspace = client('ui-plugin-manager/src/client/MyPluginsWorkspace.tsx')
    assert.match(workspace, /data-plugin-scroll-list.*?<section [^>]*data-mine-group=/s)
    assert.match(client('ui-workspace/src/client/rows/SearchResultItem.tsx'), /css\.searchResultHeading.*?css\.slot.*?<SessionStatusDots/s)
  } else {
    assert.match(manager, /data-plugin-scope="global".*?<ul className=\{css\.cards\}/s)
    assert.match(manager, /data-plugin-loading.*?<ul className=\{css\.cards\}/s)
  }
  console.log(`host source: PASS - ${ref} ${sha}; public exports, services, slots, tokens, layout and HTTP admission`)
}
