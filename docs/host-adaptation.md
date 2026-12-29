# 宿主适配指南

本文是 `dsh-any-background` 宿主适配的长期维护参考，记录当前版本范围、插件依赖的宿主契约、调用链、跨版本差异、适配方式和验证边界。它取代按日期追加的兼容核查流水；后续只更新本指南及对应版本 adapter，不再新建日期式 `compat-review` 文档。

## 当前基准

当前最低准入版本为 `0.2.2-alpha.2`。manifest 登记的精确构建如下：

| 宿主版本线 | 精确登记构建 | Adapter | 核查概况 |
|---|---|---|---|
| `0.2.2` | `0.2.2-alpha.2`、`0.2.2-alpha.3`、`0.2.2-rc.1` 至 `0.2.2-rc.5` | `v0-2-2` | 版本线源码核查；`rc.1`、`rc.5` 有隔离 web 宿主运行记录 |
| `0.2.3` | `0.2.3-alpha.1` 至 `0.2.3-alpha.4` | `v0-2-3` | 源码与浏览器 CSS 核查；`alpha.4` 有隔离完整 web 宿主运行记录 |
| `0.3.0` | `0.3.0-alpha.1`、`0.3.0-rc.1`、`0.3.0-rc.2`、`0.3.0-rc.4` | `v0-3-0` | 固定源码核查与浏览器 fixture；RC2 有隔离安装版和源码版 Web 实测，RC4 核对了安装包源码 |
| `0.4.0` | `0.4.0-rc.1` | `v0-4-0` | 安装包源码与浏览器 fixture；插件管理页改为导航分组 |

保留 `0.2.2-alpha.2` 至 `0.3.0` 正式版的范围，额外精确放行 `0.4.0-rc.1`；不放行 `0.3.1` 线、其他 `0.4.0` 或更新版本。`line` 分类只决定同线构建的样式，不替代准入校验。未识别的版本线使用 `unknown` adapter。

## 入口与调用链

Node 侧入口为 `src/index.ts`，浏览器侧入口为 `src/client/index.tsx`。`package.json` 导出构建产物 `lib/index.js` 与 `lib/client.js`，由 `cordis.patch.yml` 接入 profile。客户端依赖宿主提供的 module loader、React 与 DSH client packages，不在插件 bundle 内另打 React。

Node 侧从运行 profile 的 `ctx.get('profileContext')?.installAnchor` 读取 DSH 清单，也支持 launcher 布局。锚点必须指向名为 `@deepseek-ai/dsh` 的包；自定义组合的版本或 home 目录名不能证明宿主版本。版本缺失或不可解析时返回 `unknown`。`read` RPC 返回宿主版本；浏览器客户端调用 `adoptHostInfo()`，重新计算 channel，并在 verdict 变化时重建静态样式表。

```text
profile install anchor
  -> src/host-compat/detect.ts
  -> src/host-compat/channel.ts
  -> read RPC response.host
  -> src/client/rpc.ts: adoptHostInfo()
  -> src/client/host-compat/release.ts
  -> versions/registry.ts -> release adapter
  -> capabilities.ts / styles.ts / UI consumers
```

版本探测是异步的，因此第一张客户端样式表使用 `unknown` adapter；`read` 返回后再替换。下游只询问能力，例如菜单磨砂由哪层承载、侧栏引导页归谁、哪些 header slots 存在、面板模糊目标是什么。版本字符串比较留在 classifier 与版本目录中。

## 服务与端点

插件在 effect scope 中注入 `connection` 和 `webServer`。所有 HTTP 路由注册在插件自己的 WebServer 命名空间，不使用共享 `/api` transport。

| 路由 | 用途 | WebServer auth |
|---|---|---|
| `/dsh-any-background` | JSON RPC channel，具体 endpoint 附加在路径后 | `required` |
| `/dsh-any-background/video`、`/wallpaper`、`/rotation/file`、`/font` | 同源媒体与轮换文件读取 | `anonymous`，供浏览器媒体元素直接加载 |
| `/dsh-any-background/video/upload`、`/wallpaper/upload`、`/font/upload`、`/theme/upload` | 视频、壁纸、字体和整套主题上传 | `required` |

RPC 请求路径例如 `/dsh-any-background/dshAnyBackground/read`；JSON envelope 的 `method` 必须与 URL 尾段相同。RPC 只承载 JSON 与配置，大型媒体数据走独立上传路由。

### 鉴权接口迁移

DSH `0.2.3-alpha.4` 不再提供 `connection.requestRejection`。因此 RPC 和上传路由声明 `auth: 'required'`，由 WebServer 执行 Host/Origin 与认证 peer 检查；媒体路由保持 `auth: 'anonymous'`，使普通 `<img>`、`<video>` 和字体请求可用。

`auth: 'required'` 并不区分宿主 owner 与已认证的 `share-viewer`。两个目标 RC 的 WebServer 传入 peer 后，RPC 和四类上传均检查 `peer.principal.kind === 'owner'`，不重复认证；主体缺失或非 owner 时返回 403。连 `read` 也可能推进轮播，不能按方法名放开。无 peer 时优先使用 `connection.admit` 并检查其 peer；仅老服务不提供 `admit` 时才用 `requestRejection`。无任何认证能力返回 503。

`0.4.0-rc.1` 将部分内部服务名从点号改成冒号（如 `connection:authentication`、`remote:<namespace>`）。本插件只注入公开 `connection`，在私有通道调用 `connection.rpc.call`，不注册或引用这些子服务，不需要双重注册。

本仓 smoke 覆盖三种服务形状：WebServer 已传 admitted peer、旧 `requestRejection`、直接 `connection.admit`。完整宿主还应分别核对无凭证写入应为 401、有效凭证但外域 Origin 写入应为 403、正常 RPC/上传，以及匿名媒体读取。

## 客户端模块、服务与 slots

宿主 module resolver 先匹配精确 module ID，再处理 `/client` alias。`store` package 从根导出提供 client store handle；其它被消费的 client packages 提供各自公开的 client entry。不要用猜测的路径替代公开导出，也不要把宿主注入的 React 和 DSH services 打进插件 bundle。

插件当前使用：

- Theme service：`getTheme`、`setTheme`、`register`、`overrideTokens`。
- Settings list slot：`settings.section`。
- 官方右侧栏 tab slot `sidebar.right.pane.tab` 与存在时的 tab registry。
- Session header 的 `data-slot` anchors：`conversation.session.header`、`.actions`、`.utilities`、`.corner`、`.lineage`。
- Renderer style tags 的 `data-plugin` 标记；较新的 document-style pipeline 另有 `data-path`。

设置页和原生侧栏 guide 页是不同 surface。Adapter 决定宿主是否已有 guide page，以避免重复注册；若宿主没有该 surface，插件页仍能提供入口。slot 注册是可选的，并随注入 scope 清理。

## DOM、CSS 与布局契约

| 契约 | Adapter 含义 |
|---|---|
| `AppFrame` 保持 sidebar / center / rightbar 顺序，`[data-rightbar-col]` 是右栏锚点 | 列定位使用公开标记和相对结构，不依赖构建生成的 class hash |
| `[data-shell-bottom]`、drawer mask 与 dockkit markers | 官方面板 wrapper 是 `[data-sidebar-right-panel]`；dockkit 子项使用 `[data-dockkit-host="dock"]` 或 `[data-dockkit-empty]` |
| 层级 | 已核对的 web CSS 包含 handle `z-index:11`、leading seat `15`、overlay `20`；drawer `71` 高于 mask `70`，插件侧栏提层仍低于 overlay |
| `MenuSurface` root 与 material child | root 带 `[data-menu-material]`；独立、隔离且 `z-index:-1` 的 material child 承载 fill 与 backdrop filter。Adapter 提供 fill token 和 frost 所属 token；不要把 filter 放到 root |
| Theme tokens | 菜单 fill/group、侧栏 fill/washes、背景层、input/menu tokens，以及声明在 `body` 的 font family，均以宿主源码为准，不从颜色字面量推断 |
| Session/search rows | 原生前导 `StateDot[data-state=done|warning|error]` 与 row/search markers 是语义锚点。搜索结果标签随版本可能不同；fixture 应读取目标 tag 的 `Rows.tsx` 直接结构，排除 hover card 内的嵌套状态点 |
| CSS Modules | 只有在源码证据充分时才使用 local-name suffix 形状；构建 hash 不稳定。优先语义化 `data-*`、`data-slot` 与 material markers |

宿主 module resolver 按精确 ID 优先于 `/client` alias。`store` package 的 client store handle 从根导出；其它 client packages 各自公开 client entry。不要用猜测路径替换这些导出契约。

### 版本线差异

- **`0.2.2`**：共享 MenuSurface 由 material layer 承载 fill 和 frost。Plugin-manager 页面新增 `--dsw-alias-bg-base` consumer，仍由「主背景」滑块控制，不添加版本专属 pin。旧 sidebar-navigation hover token 失去宿主 consumer，因此插件继续生成该 token 不代表界面仍有对应 hover。`rc.2` / `rc.3` 加入 Darwin 专属 sidebar wash tokens，并经既有 sidebar fill 纳入侧栏透明度；host glass tokens 仍由宿主持有。菜单颜色或 font token 的字面量格式变化本身不是 adapter 输入。
- **`0.2.2-alpha.3`**：drawer mask 插在 sidebar/center/rightbar 列之前；rightbar-relative 列定位仍成立。drawer selector 的 z-71 与 specificity 高于插件 lift/reset，且高于 z-70 mask，无需增加版本专属 drawer override。
- **`0.2.3`**：client 源码位置及 `DocumentStyles` pipeline 变化，但插件使用的公开 module IDs、root/`/client` resolution、settings/theme services 和 `data-plugin` ownership marker 保留。该插件没有启用宿主可选 CSS scoping。`alpha.3` macOS fullscreen fill 派生自既有 sidebar fill，已由侧栏透明度覆盖。
- **`0.2.3-alpha.4`**：空侧栏可折叠，drawer 打开时使用 `transform:none`，固定浮层可越过 overflow 边界；插件保留该行为，只过滤宿主 underlay。Session rows 与 search headings 提供直接原生状态标记，搜索结果标签可能因版本不同而变化。
- **`0.3.0`**：在 alpha.1、rc.1、rc.2 的固定源码 commit 核对了 AppFrame 顺序、rightbar anchor、层级、MenuSurface material、theme tokens、header/settings/sidebar slots、公开 module exports 和 `data-plugin` / `data-path` styles。RC2 新增可选 `settings.section.icon`，按 section id 匹配并拥有默认图标回退；最低版本 `0.2.2-alpha.2` 没有该插槽。默认主题的 `--dsw-alias-brand-text` 可与 `--dsw-alias-brand-primary` 同色，插件按钮使用 `--dsw-alias-label-primary-inverted`，浏览器支持时按实际底色取对比色。WebServer 将 admitted peer 传给 handler；`Connection.admit` 是 Connection API，不是 WebServer 方法。
- **`0.3.0-rc.4` → `0.4.0-rc.1`**：原 `PluginManagerPage.tsx` 的 `scope/loading > ul` 在新版改为 `MyPluginsWorkspace.tsx` 的 `[data-plugin-scroll-list] > [data-mine-group]`。每个分组用 `::before` 磨砂，内含对话框时解除隔离；新分组宽 100%，边距算入盒宽。搜索结果移至 `SearchResultItem.tsx`，仍由 heading 的直接 slot 渲染主状态点，不放宽 `:has`。设置、右侧栏、主题、菜单材质和布局锚点沿用既有契约。

任务状态高亮按宿主原生 row state 工作，不根据 selection 或任意后代节点猜测。目标是未读完成项和待处理/错误通知；确认已读或处理通知后撤销。共享 selector 使用 session row 的直接前导 slot，以及 search heading 对应的直接结构。完整产品语义见[产品决策摘要](product-decisions.md)。

PR #44 的行内代码回归是跨版本 CSS fixture：行内代码不独立施加 backdrop blur，避免跨行正文被遮挡；可调半透明底色与 outline 保留，块级代码仍有 blur。这是插件行为回归，不是特定宿主版本分支。

## Adapter 设计与新增版本流程

当前 release table 在 `src/host-compat/channel.ts`，Node 侧检测在 `src/host-compat/detect.ts`，客户端 adapter 在 `src/client/host-compat/versions/`。

每条已核对 patch line 有独立 adapter 目录与 registry 项。Adapter 保存客户端实际消费的事实：菜单 fill/frost、面板 blur targets、plugin-manager page rule、sidebar guide ownership 和 session-header slots。`unknown` 不声明版本专属几何，仅使用共享规则和可识别的公开 marker；这是保守 fallback，不代表未来宿主改版仍兼容。

新增宿主版本线时：

1. 固定宿主 tag 与 commit，沿插件使用的 package source 和公开 exports 核对真实调用点。
2. 核查 module resolution、services、slots、route/admission、CSS tokens、DOM markers、布局顺序、stacking contexts，以及 adapter 使用的每个 selector literal。
3. 只有该版本线有源码依据的事实才能写入精确登记与 adapter；CSS/UI consumers 继续通过 capability 取值。
4. 同步 `SUPPORTED_RELEASES`、`engines.dsh`、`dsh.compatibility.dsh`、`dsh.compatibility.dshReleases`、六条 DSH client peer ranges、`dsh-home-paths` 依赖范围与 lockfile specifiers。范围使用短的分支区间，不枚举每个构建；精确构建只留在证据清单。
5. 将可长期复用的契约差异和验证边界更新到本指南。不要把命令输出、机器路径或一次性截图当成兼容承诺。

## 准入与升级规则

宿主提供 `engines.dsh` 时，该字段是实际 loader gate；准入比较包含 prerelease。Exact build 清单需与 classifier 和 manifest 同步；六条 DSH client peer ranges 与 lockfile specifiers 也要同步，但它们不能替代 `engines.dsh` gate。`dsh.compatibility.dshReleases` 是逐构建兼容记录，不能替代源码验证。

当前范围为 `>=0.2.2-alpha.2 <0.2.3-0 || >=0.2.3-0 <0.3.0-0 || >=0.3.0-0 <0.3.1-0 || 0.4.0-rc.1`。短声明也避免 dshmarket 丢弃超过 256 字符的范围后误读依赖版本（#47）。`dsh-home-paths` 是普通依赖，市场会独立检查它，因此与加载范围同步。安装或更新插件后要重启 DSH，因为兼容检查在 profile 组装时执行，新的客户端 bundle 也需重新加载。`0.6.2` 的配置、配对媒体、批量设置及 v4 导出格式不变，升级前可先备份，升级后沿用原 DSH 主目录。

## 验证流程与边界

修改 adapter 或客户端行为后运行：

```powershell
npm run typecheck
npm run bundle
npm test
pnpm install --lockfile-only --frozen-lockfile --offline --ignore-scripts
npm pack --dry-run --json
```

`npm test` 会先 bundle，再检查精确版本路由与 unknown fallback、state behavior、持久化/profile round trip、上传策略，以及 admitted-peer、legacy-fence、direct-admission 三种 service mode。测试运行构建后的 Node half 和真实本地 HTTP server，但注入的宿主 context 是 test double，并使用临时数据目录；它不是完整 DSH 进程。`npm pack --dry-run --json` 检查实际发布白名单。

核对两个 RC 的已安装 npm 包时，参数分别指向 **`@deepseek-ai/dsh` 包目录**。这是只读源码核查，不加载宿主。RC4 的静态客户端 store 由 Web 前端提供，不要求单独的 Node 包。浏览器回归可用 `DAB_PLAYWRIGHT` 指向含 `playwright-core` 的依赖根目录、`DAB_CHROMIUM` 指向可执行文件；两个命令均使用模拟宿主和临时数据。

```sh
node scripts/host-source-check.mjs --installed "$DSH_RC4" "$DSH_RC1"
node scripts/smoke.mjs --browser --rc4
node scripts/smoke.mjs --browser
```

历史 tag 的源码和浏览器核查需先将 `$HOST_ROOT` 设为待核对 tag 的 `deepseek-harness` checkout：

```powershell
$HOST_ROOT = "<host-source-root>"
$OUT = Join-Path $env:TEMP "dsh-any-background-compat"
node scripts/host-source-check.mjs $HOST_ROOT
node scripts/compat-browser-check.mjs $HOST_ROOT $OUT
```

仓库内 `host-source-check.mjs` 固定核对 `0.3.0` 的 alpha.1（`741a7ae1`）、rc.1（`bb6cdc38`）、rc.2（`3c8592f5`）；可传 `HEAD` 核对标签后的同版本检出。`compat-browser-check.mjs` 按 `SUPPORTED_RELEASES` 读取宿主 CSS 与插件函数，需要全部登记 tag，覆盖四种设置宽度、双语导航、按钮对比度、MenuSurface paint、wallpaper-root lifecycle 和 inline-code regression。它是浏览器 fixture，不是完整宿主启动。

### 已有验证结论

- `0.6.3` 在两个目标 RC 的模拟 profile 下运行构建后的双 bundle 和本地 HTTP。Chromium 143 检查分线插件页磨砂与对话框、亮暗配对、系统切换、批量设置、v4 导出恢复、跨页保存和两种表面 × 双语 × 四种宽度。未用这些结果代替真实宿主检查。
- DSH `0.2.2-rc.1` 与 `0.2.2-rc.5` 有隔离 web-host 检查，验证了准入与 RPC/config 或 upload 行为；未做完整像素级 blur 审核。
- DSH `0.2.3-alpha.1` 至 `alpha.3` 做过源码核查；`alpha.3` 另有基于目标宿主 CSS 的浏览器检查。这些不构成完整宿主运行证明。
- DSH `0.2.3-alpha.4` 有隔离 web-host 运行，覆盖宿主 React 19 runtime、设置交互、持久化/刷新、上传/媒体和 401/403。任务状态渲染使用 native-owner 合成事件，不证明真实模型生成或远端审批往返。
- DSH `0.3.0-rc.2` 的安装版和标签后源码检出都实际装载了同一发布 tarball。隔离 Web 验证了设置交互、主背景模糊开关、图片上传、取色、刷新恢复、移除壁纸、401/403 和关闭后的样式清理。两套 `headless`/`web` 配置均通过组合解析，schema 保持宿主的原有部分导出诊断，没有新增诊断。首次启动的登录提示与预览提示是宿主流程。

目前没有证据证明 Windows/macOS 原生桌面合成或 OS compositor 行为。Browser 截图和 web smoke 不能当作 desktop 验证。用户壁纸的对比度随图片变化，fixture 中的对比度数字不是普适可读性保证。
