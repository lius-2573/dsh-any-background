/**
 * dsh-any-background — browser half entry.
 *
 * Wires the plugin lifecycle: theme registration, wallpaper layer, viewport
 * watch, i18n, settings-section injection, boot restore, watchdog. The heavy
 * lifting lives in the sibling modules (state/rpc/wallpaper/utils/components).
 */
import { defineStore } from './runtime'
import type { Ctx, RpcResultLike, BoundActions, ThemeSectionProps, PartOpacities, PartBlurs, PartStrokes, BackgroundType, GeneratedBgParams, ProfileAppearance, ProfileEntry, RotationItem, ScheduleConfig, SchemeOverride, UploadOutcome, StoreInstance } from './types'
import { NS, zh, en } from './i18n'
import { cfg, pair, rHasColor, rColor, rWp, rWpImage, rWpVideo, rBgState, rVideoBgState, setWpUrl, setWpImageUrl, setWpVideoUrl, setWpVideoSnapshot, adoptBgStateFor, seedBgStateFor, DEFAULT_CONFIG, setBgDark, rBgDark, rProfiles, rRotation, rUrlRefresh, rSchedule, rScheme, rColorScheme, rSchemeOverride, currentAppearance, applyAppearance, setPickedColor } from './state'
import {
  RPC_CHANNEL, VIDEO_SERVE_URL, FONT_SERVE_URL, fontServeUrl, initRpc, saveConfig, flushSave,
  adoptStoredTheme, fetchTheme, mediaUrl, rpcCall, themeEnvironment, type StoredTheme,
  persistWallpaper, persistVideo, persistConfig, uploadVideo, uploadFont, removeFont as rpcRemoveFont,
  rotationAdd, rotationRemove, rotationActivate, setVideoFromUrl as rpcSetVideoFromUrl, setWallpaperFromUrl,
  watchSettings, announceChange, requestSync, writeNow, acceptPool, acceptBatch, acceptFrame,
} from './rpc'
import { downloadThemes, importThemes, ThemeSizeError } from './theme-files'
import { resolveVariant, type PairPolicy, type PairState } from '../shared/themes'
import { applyWp, teardownWp, applySettingsOverrides, applyPanelOverrides, applyStrokes, applyFontFace, watchParts, watchThemeResets, regenerateGeneratedBg, setBackgroundType, updateGeneratedBg, applyThemeColor, onGeneratedSnapshot, watchWallpaperDragQuality, clearThemeTokens, onVerdictApplied, onColorAdopted, LABEL_TOKENS } from './wallpaper'
import { mountStaticStyles } from './host-compat/styles'
import { genTokens, hslToHsv, hsvToHsl, extractWallpaperColor } from './utils/color'
import { captureVideoSnapshot } from './utils/video'
import { readImgAsync, makeThumb } from './utils/image'
import { ThemeSection } from './components/ThemeSection'
import { registerThemeSidebarTab } from './sidebar/tab'
import { registerNativeSidebarTab } from './sidebar/native-tab'
import { SunIcon } from './components/icons'
import { startBetterSidebarWatch } from './env'
import { startThirdPartyWatch } from './third-party'
import { startHeaderPopoverTagging } from './header-tag'
import { rotationDue as sharedRotationDue, pickNextRotationIndex as sharedPickNext, rotationAdvancesLive as sharedRotationAdvancesLive, applyBatchPatch, patchItems } from '../shared/rotation'
import { normalizeTaskHighlight } from '../shared/task-highlight'
import { applyTaskHighlight } from './task-highlight'

export const name = 'dsh-any-background'
export const inject = ['slots', 'locale', 'theme', 'connection']

const CUSTOM_ID = 'custom-color'

export function apply(ctx: Ctx): void {
  // Bind the dedicated `/dsh-any-background` RPC caller so the persistence
  // module can reach the node half's file-backed store.
  initRpc((endpoint, payload) =>
    ctx.connection.rpc.call(RPC_CHANNEL, endpoint, payload).then((res: any) => res as RpcResultLike | undefined)
  )

  // 1. Restore custom color and register as a skin. The skin MUST go through
  // the host theme service — the host presenter paints fonts from the
  // registered theme, so a stylesheet-only override loses to it.
  //   · picked color  → genTokens in the effective scheme;
  //   · forced scheme → neutral palette in the forced direction;
  //   · auto, no color→ adopt the host's own palette in the background
  //                     brightness verdict's direction, fonts flipped to match
  //                     the wallpaper (perceptual luma, threshold 0.5).
  const [initH, initS, initL] = rColor()
  let customDispose: (() => void) | null = null
  // Records that the host theme service rejected our skin for a reason other
  // than the HMR duplicate below: logged once so the 1s watchdog's retries do
  // not spam the console (or, worse, fail in total silence while the user's
  // theme quietly never applies).
  let registerFailed = false
  // registerCustom takes HSL (the storage/wheel space and genTokens space).
  const registerCustom = (h?: number, s?: number, l?: number): boolean => {
    customDispose?.()
    try {
      let colorScheme: 'light' | 'dark'
      let tokens: Record<string, string>
      if (rHasColor()) {
        ;({ colorScheme, tokens } = genTokens(h ?? rColor()[0], s ?? rColor()[1], l ?? rColor()[2], rColorScheme()))
      } else if (rSchemeOverride() !== 'auto') {
        const dark = rScheme() === 'dark'
        ;({ colorScheme, tokens } = genTokens(220, 0.04, dark ? 0.14 : 0.92, dark ? 'dark' : 'light'))
      } else {
        const verdict = rBgDark()
        if (verdict === null) { customDispose = null; return false }
        const snap = ctx.theme.getTheme()
        const wantScheme = verdict ? 'dark' : 'light'
        const source = snap.themes.find(t => t.id !== CUSTOM_ID && t.colorScheme === wantScheme)
          ?? snap.themes.find(t => t.id !== CUSTOM_ID)
        if (source === undefined) { customDispose = null; return false }
        colorScheme = wantScheme
        tokens = { ...source.tokens }
        const font = verdict ? '#fff' : '#000'
        for (const name of LABEL_TOKENS) tokens[name] = font
      }
      customDispose = ctx.theme.register({ id: CUSTOM_ID, colorScheme, tokens })
    } catch (e) {
      // HMR tolerance: an earlier apply pass may still hold a live registration
      // for this id, and register throws on the duplicate — the registry then
      // already contains the skin, so fall through and activate it below.
      // Any OTHER failure (host API drift, version mismatch) must not be
      // swallowed here: the watchdog would retry it every second forever.
      const alreadyLive = (() => { try { return ctx.theme.getTheme().themes.some(t => t.id === CUSTOM_ID) } catch { return false } })()
      if (!alreadyLive) {
        if (!registerFailed) {
          registerFailed = true
          console.error('dsh-any-background: host theme register failed; the custom skin will stay inactive', e)
        }
        customDispose = null
        return false
      }
      customDispose = null
    }
    // Only activate the custom theme if it is actually registered.
    const present = (() => { try { return ctx.theme.getTheme().themes.some(t => t.id === CUSTOM_ID) } catch { return false } })()
    if (present) ctx.theme.setTheme(CUSTOM_ID)
    return present
  }
  // Restore saved color on boot.
  if (rHasColor()) registerCustom(initH, initS, initL)
  // A fresh background brightness verdict (wallpaper swapped in, generated bg
  // regenerated) re-registration trigger: without a picked color the adopted
  // skin must be rebuilt so its fonts follow the new wallpaper.
  const disposeVerdict = onVerdictApplied(() => {
    if (!rHasColor()) registerCustom()
  })
  // A wallpaper-extracted color adopted by the auto path (applyThemeColor's
  // no-saved-pick branch) must finish the full adaptation here: register the
  // skin in the color's direction, persist, and sync the editor wheel — the
  // bare cfg.color write in wallpaper.ts cannot reach any of those.
  const disposeColorAdopted = onColorAdopted(hsl => {
    registerCustom(hsl[0], hsl[1], hsl[2])
    saveConfig()
    colorRev++
    bound?.syncColor(hslToHsv(hsl[0], hsl[1], hsl[2]), colorRev)
  })
  // Drop this apply's listener closures on teardown: HMR re-runs apply and the
  // module-level slots would otherwise keep invoking the previous session's
  // callbacks (and the closures above hold dead `bound`/`customDispose` state).
  ctx.effect(() => () => { disposeVerdict(); disposeColorAdopted() }, 'dsh-any-background: verdict/color listeners')
  ctx.effect(() => () => {
    customDispose?.()
    if (colorTimerRef.current !== null) window.clearTimeout(colorTimerRef.current)
  }, 'dsh-any-background: skin dispose')

  // 2. The plugin's static stylesheet — the dark-mode gradient plus every
  // host-override rule. Assembled in `host-compat/styles`, which owns the rule
  // order and slots in the panel arm chosen by the host's release adapter (the
  // first sheet is the unresolved one; it is re-cut when the verdict lands).
  ctx.effect(() => mountStaticStyles(), 'dsh-any-background: stylesheet')

  // Wallpaper downscales to a low-res copy during slider drags, restored on release.
  const disposeDragQuality = watchWallpaperDragQuality()
  ctx.effect(() => () => disposeDragQuality(), 'dsh-any-background: drag quality')

  // 3. State store. defineStore is null on a host variant where neither store
  //    package resolved (see runtime.ts): keep applying theme/wallpaper and skip
  //    only the settings section rather than crashing the whole client half.
  //
  //    Supported hosts return a `{ spec, create(scopeKey) }` handle. Custom
  //    compositions may expose an observable instance directly; normalize by
  //    public capabilities and share one instance between both UI surfaces.
  let rev = 0
  let colorRev = 0
  let bgRev = 0
  let themeRev = 0
  let themeBusy = true
  let themeError: string | null = null
  let disposed = false
  ctx.effect(() => () => { disposed = true }, 'dsh-any-background: theme lifecycle')
  const colorTimerRef: { current: number | null } = { current: null }
  const storeSpec = defineStore === null ? null : defineStore({
    init: () => ({
      url: null as string | null,
      rev: -1,
      colorRev: -1,
      color: null as [number, number, number] | null,
      backgroundType: cfg.backgroundType,
      generatedBg: cfg.generatedBg,
      bgRev: -1,
      regenerateOnReload: cfg.regenerateOnReload,
      profiles: [] as ProfileEntry[],
      rotation: { ...DEFAULT_CONFIG.rotation, items: [] },
      schedule: { ...DEFAULT_CONFIG.schedule },
      schemeOverride: 'auto' as SchemeOverride,
      activeProfile: null as string | null,
      metaRev: -1,
      pair: null as PairState | null,
      themeRev: 0,
      themeBusy: true,
    }),
    actions: {
      syncTheme: (d: any, selection: PairState | null, busy: boolean, r: number) => {
        d.pair = selection; d.themeBusy = busy; d.themeRev = r
      },
      syncBg: (d: any, url: string | null, r: number, bgType?: BackgroundType, genBg?: GeneratedBgParams | null, bgr?: number, reload?: boolean) => {
        if (r > d.rev) { d.url = url; d.rev = r }
        if (bgr !== undefined && bgr > d.bgRev) { d.backgroundType = bgType!; d.generatedBg = genBg ?? null; d.bgRev = bgr }
        if (reload !== undefined) { d.regenerateOnReload = reload }
      },
      syncColor: (d: any, hsv: [number, number, number], r: number) => { if (r > d.colorRev) { d.color = hsv; d.colorRev = r } },
      syncMeta: (d: any, profiles: ProfileEntry[], rotation: typeof cfg.rotation, schedule: typeof cfg.schedule, schemeOverride: SchemeOverride, activeProfile: string | null, r: number) => {
        if (r > d.metaRev) {
          d.profiles = profiles; d.rotation = rotation; d.schedule = schedule
          d.schemeOverride = schemeOverride; d.activeProfile = activeProfile; d.metaRev = r
        }
      },
    },
  })
  /** One shared instance, whatever the host build handed back.
   *
   *  The plugin publishes a single appearance state that BOTH surfaces read —
   *  the settings section (through the renderer's `useStore`) and the
   *  better-sidebar page (through the hook in `sidebar/store-hook`). Handing the
   *  host a declaration whose `create` always returns this very instance is what
   *  keeps them from drifting: letting the renderer mint its own would give the
   *  sidebar a second, permanently empty copy of the state. */
  const storeInstance = storeSpec === null
    ? null
    : (typeof (storeSpec as { getSnapshot?: unknown }).getSnapshot === 'function'
      ? storeSpec as StoreInstance
      : (storeSpec as { create: (scopeKey?: string) => StoreInstance }).create())
  /** What gets registered: the instance on newer builds, a single-instance
   *  declaration on the ones that expect a declaration. */
  const store = storeSpec === null || storeInstance === storeSpec
    ? storeSpec
    : { spec: (storeSpec as { spec?: unknown }).spec ?? {}, create: () => storeInstance }
  // The instance's actions ARE the sync face the settings slot hands back
  // (`defineStore` bakes the draft into each action, so their signatures match
  // BoundActions exactly). Binding them here rather than waiting for the
  // settings section's first render keeps the store fed from boot: the
  // better-sidebar page can be opened without the settings panel ever having
  // been, and it must not render boot-time defaults for profiles/rotation.
  let bound: BoundActions | null = null
  if (storeInstance !== null) bound = storeInstance.actions as BoundActions
  const syncTheme = () => bound?.syncTheme(pair, themeBusy, themeRev)
  const syncBg = () => {
    rev++; bgRev++
    bound?.syncBg(rWp(), rev, cfg.backgroundType, cfg.generatedBg, bgRev, cfg.regenerateOnReload)
  }
  // When a generated background finishes its first frame, its snapshot becomes
  // the display/preview URL — re-sync the store so the preview follows.
  const disposeSnapshot = onGeneratedSnapshot(syncBg)
  ctx.effect(() => () => disposeSnapshot(), 'dsh-any-background: snapshot listener')

  /** Capture the first frame of the video now applied and finish its
   *  adaptation: the frame stands in for every still-image API (previews,
   *  color extraction) and the brightness verdict follows it. The stale guard
   *  skips a capture whose video was swapped out from under it (another
   *  upload or a rotation switch landing mid-decode). */
  const captureAndApplyVideo = (url: string | null): void => {
    if (url === null) return
    void captureVideoSnapshot(url).then(snap => {
      if (disposed || rWpVideo() !== url || cfg.backgroundType !== 'video') return
      setWpVideoSnapshot(snap)
      applyThemeColor()
      syncBg()
    })
  }

  // ── Profiles / presets / scheme / rotation / schedule ────────────────────────
  let metaRev = 0
  const syncMetaNow = (): void => {
    metaRev++
    bound?.syncMeta(rProfiles(), rRotation(), rSchedule(), rSchemeOverride(), cfg.activeProfile, metaRev)
  }

  const refreshPalette = (): void => {
    if (rHasColor()) {
      const [h, s, l] = rColor()
      registerCustom(h, s, l)
    } else if (!registerCustom()) {
      // Nothing to assert (no color, auto, no verdict): hand the palette back
      // to the host theme.
      customDispose?.()
      customDispose = null
      clearThemeTokens()
      const snap = ctx.theme.getTheme()
      const fallback = snap.themes.find(t => t.id !== CUSTOM_ID)
      if (fallback !== undefined && snap.preference === CUSTOM_ID) ctx.theme.setTheme(fallback.id)
    }
  }

  const applyAppearanceLive = (ap: ProfileAppearance): void => {
    applyAppearance(ap)
    refreshPalette()
    applyWp()
  }

  const applyProfileById = (id: string): boolean => {
    const entry = rProfiles().find(p => p.id === id)
    if (entry === undefined) return false
    applyAppearanceLive(entry.config)
    cfg.activeProfile = id
    applyWp()
    persistConfig()
    syncMetaNow()
    return true
  }

  // ── Wallpaper rotation ───────────────────────────────────────────────────────
  /** Restore an imported palette or sample the newly selected wallpaper.
   *  Both activation paths update the host skin and the editor wheel. */
  const adoptWallpaperColor = async (dataUrl: string): Promise<void> => {
    const owner = cfg, before = cfg.color
    const { items, activeFile } = rRotation()
    const saved = items.find(it => it.file === activeFile)?.color
    const hsl = saved ? [...saved] as [number, number, number] : await extractWallpaperColor(dataUrl, rBgState())
    // The wallpaper may have been swapped while the image was decoding; a stale
    // pick must not overwrite the new picture's color.
    if (disposed || owner !== cfg || before !== cfg.color || !hsl || rWp() !== dataUrl) return
    cfg.color = hsl
    registerCustom(hsl[0], hsl[1], hsl[2])
    colorRev++
    bound?.syncColor(hslToHsv(hsl[0], hsl[1], hsl[2]), colorRev)
  }

  /** Activate a rotation item: the server copies its bytes into the wallpaper
   *  slot; the client applies the returned serve URL through the normal image
   *  path, then re-extracts the theme color from the new picture so the
   *  palette follows the rotation. */
  const applyRotationIndex = async (idx: number, auto: boolean, due = false): Promise<boolean> => {
    const owner = cfg
    const rot = rRotation()
    if (idx < 0 || idx >= rot.items.length) return false
    if (!await flushSave() || disposed || owner !== cfg) return false
    const r = await rotationActivate(idx, auto, due)
    if (disposed || owner !== cfg) return false
    if (!r.ok || !r.wallpaperUrl) {
      requestSync()
      console.warn('dsh-any-background: rotation activate failed', r.error)
      return false
    }
    // The server already persisted the bytes into the wallpaper slot; mirror
    // setWpFromServer's state switch (bound is not initialized yet here).
    cfg.backgroundType = 'image'
    setBgDark(null)
    setWpImageUrl(r.wallpaperUrl)
    setWpUrl(rWpImage())
    // Restore the frame recorded for THIS picture (issue #42) — the host keys it
    // by content, so A → B → A gets A's framing back even though every pool item
    // shares one serve URL. No key = fresh picture = default frame (old behaviour).
    adoptBgStateFor(r.wallpaperKey ?? null)
    acceptFrame(rot.items[idx].color)
    cfg.rotation = { ...rRotation(), current: idx, activeFile: rot.items[idx].file, lastRotate: r.lastRotate ?? rot.lastRotate }
    // Use the active file, never the old theme color or the previous cursor.
    if (cfg.backgroundType === 'image') await adoptWallpaperColor(rWp()!)
    if (disposed || owner !== cfg) return false
    applyThemeColor()
    syncBg()
    saveConfig()
    syncMetaNow()
    return true
  }

  // The cadence math is the shared implementation (`src/shared/rotation.ts`)
  // — the same one the server advances with inside `read`, so the fallback
  // here can never disagree with the server on a day/week boundary.
  const rotationDue = (): boolean => sharedRotationDue(rRotation())

  const pickNextRotationIndex = (): number => sharedPickNext(rRotation())

  const maybeRotate = async (): Promise<void> => {
    if (!rotationDue()) return
    await applyRotationIndex(pickNextRotationIndex(), true, true)
  }

  // ── URL wallpaper daily refresh (issue #35 ②) ──────────────────────────────
  // A URL wallpaper is downloaded once into the wallpaper slot; a source that
  // serves a NEW image over time (Bing daily mirrors and the like) then sits
  // still forever. This re-fetches it on the day boundary. The fetch itself is
  // the host's `setWallpaperUrl` RPC — the browser cannot cross-origin fetch
  // an arbitrary wallpaper host, the node half has no such fence.
  const refreshUrlWallpaper = async (): Promise<boolean | null> => {
    const owner = cfg
    const ur = cfg.urlRefresh
    if (!ur.enabled || ur.url === '') return false
    const r = await setWallpaperFromUrl(ur.url, true)
    if (disposed || owner !== cfg) return false
    if (!r.ok) {
      if (r.error === 'stale') { requestSync(); return null }
      console.warn('dsh-any-background: url wallpaper refresh failed', r.error)
      return false
    }
    // Mirror setWpFromServer's state switch (bound may not exist on the boot
    // chain yet), then re-extract the theme color — the picture changed.
    cfg.backgroundType = 'image'
    setBgDark(null)
    cfg.rotation = { ...rRotation(), activeFile: null }
    setWpImageUrl(r.wallpaperUrl ?? null)
    setWpUrl(rWpImage())
    adoptBgStateFor(r.wallpaperKey ?? null)
    acceptFrame()
    cfg.urlRefresh = { ...ur, last: r.refreshedAt ?? new Date().toISOString() }
    await adoptWallpaperColor(rWp()!)
    if (disposed || owner !== cfg) return false
    applyThemeColor()
    syncBg()
    return true
  }

  /** Run the daily refresh when it is due and the wallpaper slot actually
   *  belongs to it: rotation pool enabled = rotation owns the slot; a video /
   *  generated background = nothing to refresh; no URL recorded = feature
   *  never set up. One attempt per day — a FAILED attempt is stamped too, so
   *  a dead endpoint is retried tomorrow, not every 30 s tick. */
  const maybeRefreshUrlWallpaper = async (): Promise<void> => {
    const ur = cfg.urlRefresh
    if (!ur.enabled || ur.url === '') return
    if (rRotation().enabled) return
    if (cfg.backgroundType !== 'image') return
    if (rWpImage() === null) return
    const last = ur.last !== null ? new Date(ur.last) : null
    if (last !== null && !isNaN(last.getTime()) && last.toDateString() === new Date().toDateString()) return
    const owner = cfg
    const ok = await refreshUrlWallpaper()
    if (disposed || owner !== cfg || ok === null) return
    if (!ok) cfg.urlRefresh = { ...rUrlRefresh(), last: new Date().toISOString() }
    persistConfig()
    if (ok) syncMetaNow()
  }

  // ── Theme selection and legacy day/night appearance profiles ────────────────
  let pendingTick = false
  const scheduleTick = (): void => {
    if (disposed) return
    if (themeBusy) { pendingTick = true; return }
    const env = themeEnvironment()
    if (pair && resolveVariant(pair, env) !== pair.active) {
      void switchPair()
      return
    }
    // Rotation re-checks on every tick, not only on reload: an 'hourly'
    // cadence now actually advances while the page stays open. Time-based
    // cadences only — 'reload' advances exactly once per read (the server
    // does it inside `read`; rotationDue is always true for it), so the
    // tick must not drive it or the wallpaper flips every 30 s.
    if (sharedRotationAdvancesLive(rRotation())) void maybeRotate()
    // URL wallpaper daily refresh rides the same tick; parked when rotation
    // owns the slot (see maybeRefreshUrlWallpaper's guards).
    void maybeRefreshUrlWallpaper()
    // A pair replaces, rather than stacks with, imported profile schedules.
    if (pair) return
    const sc = rSchedule()
    if (!sc.enabled) return
    const night = resolveVariant(sc, env) === 'dark'
    const want = night ? sc.nightProfile : sc.dayProfile
    if (!want || want === cfg.activeProfile) return
    applyProfileById(want)
  }

  /** Whole-theme swaps update all three store faces and both media bindings.
   *  Only a real boot may advance a reload pool or randomize generated seeds. */
  const restoreTheme = async (snapshot: StoredTheme, boot = false): Promise<boolean> => {
    if (disposed) return false
    if (colorTimerRef.current !== null) window.clearTimeout(colorTimerRef.current)
    colorTimerRef.current = null
    adoptStoredTheme(snapshot)
    const { rotated: serverRotated, firstRun, wallpaperKey } = snapshot
    if (serverRotated) announceChange()
    if (boot && firstRun) {
      // Nothing was ever persisted on this machine (no theme-config.json).
      // Materialize the host defaults with an empty edit, not a replacement:
      // a second first-run page may already have started changing them.
      persistConfig()
      if (await flushSave()) adoptStoredTheme(await fetchTheme('peek'))
      if (disposed) return false
    }
    // Restore the framing of the picture the server actually restored (issue #42;
    // on a boot after a due rotation this is the NEW pick, so the old config's
    // `bgState` describes the PREVIOUS picture and must not be blessed as the
    // new one's entry). The single legacy `bgState` is seeded only when the
    // active bytes did not change under us, so upgrading does not read as a
    // framing reset.
    if (!serverRotated) seedBgStateFor(wallpaperKey)
    adoptBgStateFor(wallpaperKey)
    themeRev++
    syncMetaNow()
    // The stored custom font (if any) applies immediately; fontEnabled gates
    // the token override without touching the file.
    applyFontFace(fontServeUrl, cfg.fontEnabled, cfg.fontMime)
    // Re-register the skin with the restored color so UI and theme never diverge.
    refreshPalette()
    if (serverRotated) {
      // Mirror live rotation, including the automatic extraction fallback.
      if (cfg.backgroundType === 'image' && rWp()) {
        await adoptWallpaperColor(rWp()!)
        saveConfig()
      }
    } else if (boot) {
      // Fallback client-side advance (server flag missing / older half), still
      // before the branch restore so the fresh wallpaper is what gets applied.
      await maybeRotate()
    }
    // A due URL-wallpaper refresh re-runs the boot chain's color adoption —
    // the rotation path above already re-applies when IT advanced.
    if (boot) await maybeRefreshUrlWallpaper()
    if (disposed) return false
    // Regenerate on reload if enabled, else reconstruct from saved params.
    if (cfg.backgroundType === 'video') {
      const v = rWpVideo()
      if (v) {
        // The frame snapshot is not persisted: re-capture it for previews.
        captureAndApplyVideo(v)
        applyWp()
      } else {
        // Stored video missing: fall back to the retained image slot.
        cfg.backgroundType = 'image'
        setWpUrl(rWpImage())
        applyThemeColor()
      }
    } else if (cfg.backgroundType !== 'image') {
      if (boot && cfg.regenerateOnReload) {
        regenerateGeneratedBg()
      } else if (cfg.generatedBg) {
        updateGeneratedBg(cfg.generatedBg)
      }
      applyWp()
      if (boot && cfg.regenerateOnReload) persistConfig()
    } else {
      // Saved pick wins; otherwise extract from the uploaded wallpaper.
      applyThemeColor()
    }
    syncBg()
    bound?.syncColor(hslToHsv(...rColor()), ++colorRev)
    return true
  }

  const finishTheme = () => {
    if (disposed) return
    themeBusy = false
    syncTheme()
    if (pendingTick) { pendingTick = false; scheduleTick() }
  }
  const themeAction = async (run: () => Promise<boolean>): Promise<boolean> => {
    if (disposed || themeBusy) return false
    themeBusy = true
    themeError = null
    syncTheme()
    try {
      if (!await flushSave() || disposed) return false
      return await run()
    } catch (e) {
      if (e instanceof ThemeSizeError) {
        const t = ctx.locale.bind(NS)
        themeError = e.message === 'pool' ? t('rotLimit') : t('uploadTooLarge').replace('{limit}', e.message)
      }
      console.warn('dsh-any-background: theme operation failed', e)
      return false
    } finally { finishTheme() }
  }
  const replaceThemes = (first: File, second?: File) => themeAction(async () => {
    const snapshot = await importThemes(first, second)
    announceChange()
    return restoreTheme(snapshot)
  })
  const switchPair = (patch?: Partial<PairPolicy>) => themeAction(async () => {
    if (!pair) return false
    const snapshot = await fetchTheme('selectTheme', { patch })
    if (patch) announceChange()
    return restoreTheme(snapshot)
  })

  // 4. Wallpaper. The server resolves the side before any boot advancement.
  applyWp(); syncBg(); watchParts()
  void fetchTheme('read').then(d => restoreTheme(d, true)).then(() => { pendingTick = true })
    .catch(e => console.warn('dsh-any-background: failed to restore theme', e)).finally(finishTheme)
  // Schedule cadence: check every 30s (covers fixed-clock switches) and react
  // immediately when the OS scheme flips in 'system' mode.
  const schemeMq = window.matchMedia?.('(prefers-color-scheme: dark)')
  const scheduleTimer = window.setInterval(scheduleTick, 30_000)
  schemeMq?.addEventListener?.('change', scheduleTick)
  ctx.effect(() => () => {
    window.clearInterval(scheduleTimer)
    schemeMq?.removeEventListener?.('change', scheduleTick)
  }, 'dsh-any-background: schedule timer')
  ctx.effect(() => () => { teardownWp() }, 'dsh-any-background: wp cleanup')
  ctx.effect(() => startBetterSidebarWatch(), 'dsh-any-background: better-sidebar watch')
  ctx.effect(() => startThirdPartyWatch(), 'dsh-any-background: third-party scan')
  ctx.effect(() => startHeaderPopoverTagging(), 'dsh-any-background: header popover tagging')
  ctx.effect(() => ctx.on('theme/change', () => {
    // The custom theme's preference lives in memory, so a host adoption can
    // silently reset it; re-assert it while the skin has anything to say (a
    // color, a brightness verdict, or a forced scheme). Guard on registry
    // presence — registerCustom disposes the old skin first, so during that
    // transient the registry lacks CUSTOM_ID.
    if (rHasColor() || rBgDark() !== null || rSchemeOverride() !== 'auto') {
      const snapshot = ctx.theme.getTheme()
      if (snapshot.preference !== CUSTOM_ID && snapshot.themes.some(t => t.id === CUSTOM_ID)) {
        ctx.theme.setTheme(CUSTOM_ID)
      }
    }
    applyWp()
  }), 'dsh-any-background: theme change')
  // Wallpaper placement is computed in absolute viewport pixels, so watch the
  // viewport itself: a fixed inset:0 sentinel's box always equals the viewport,
  // so a ResizeObserver on it catches any viewport change (window resize,
  // monitor moves, panel splitters, zoom); a resolution media query catches
  // DPI-only moves. Re-applies are coalesced to one per animation frame.
  let frame = 0
  const applySoon = (): void => {
    if (frame !== 0) return
    frame = requestAnimationFrame(() => { frame = 0; applyWp() })
  }
  const sentinel = document.createElement('div')
  sentinel.style.cssText = 'position:fixed;inset:0;pointer-events:none;visibility:hidden'
  document.body.append(sentinel)
  const viewportObserver = new ResizeObserver(applySoon)
  viewportObserver.observe(sentinel)
  // A DPI-only move changes no layout box, so the sentinel above misses it;
  // a resolution media query catches it. Optional-chained like the scheme
  // query above: an old WebView without matchMedia must not take down the
  // rest of apply (i18n, section injection, the watchdogs) with a TypeError.
  const dprQuery = window.matchMedia?.(`(resolution: ${window.devicePixelRatio}dppx)`)
  dprQuery?.addEventListener?.('change', applySoon)
  ctx.effect(() => () => {
    viewportObserver.disconnect()
    dprQuery?.removeEventListener?.('change', applySoon)
    sentinel.remove()
  }, 'dsh-any-background: viewport watch')

  // 5. Locale.
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-any-background: i18n')

  // 6. Section injection.
  /** The business face, built once on first use and shared by both surfaces
   *  (the settings section and the better-sidebar page). Memoizing is not just
   *  about cost: the face closes over per-surface state — the font preview blob
   *  URL behind releaseFontPreview — so a second build would give the sidebar
   *  its own preview slot and leak whichever copy never gets released. */
  let themeFace: Omit<ThemeSectionProps, 'useStore'> | null = null
  const buildFace = (): Omit<ThemeSectionProps, 'useStore'> => {
    if (themeFace !== null) return themeFace
    // Both surfaces open long after boot: push the current snapshots so the
    // profiles / rotation / schedule controls render live state, not the
    // store's boot-time defaults.
    syncBg()
    syncMetaNow()
    syncTheme()
    // Play a picked/imported video instantly from a local object URL while its
    // raw bytes stream to disk in the background — no upload + first-buffer
    // wait after import. The serve URL takes over on the next reload. The
    // upload's outcome is returned so the panel can report a refusal: a video
    // that streams to disk but is refused (oversized) still plays locally and
    // would otherwise look saved.
    const playVideoFromBlob = (blob: Blob, mime: string | null): Promise<UploadOutcome> => {
      const owner = cfg
      const localUrl = URL.createObjectURL(blob)
      cfg.backgroundType = 'video'
      setWpUrl(null)
      cfg.videoBgState = { ...DEFAULT_CONFIG.bgState }
      setWpVideoUrl(localUrl, mime ?? blob.type ?? 'video/mp4')
      applyWp()
      syncBg()
      captureAndApplyVideo(rWpVideo())
      return uploadVideo(blob, mime ?? blob.type ?? 'video/mp4').then(outcome => {
        if (outcome.ok && owner === cfg && !disposed) persistConfig()
        return outcome
      })
    }
    // ── Custom interface font ────────────────────────────────────────────────
    // The file itself lives in the server-side font slot (see uploadFont); the
    // UI only ever sees GTK's serve URL. A picked file is additionally rendered
    // from a local blob URL so the glyph swap is visible while the bytes are
    // still streaming to disk — that preview is released once the slot takes
    // over (a short delay lets any in-flight glyph load finish against it).
    const FONT_EXT_MIME: Record<string, string> = { woff2: 'font/woff2', woff: 'font/woff', otf: 'font/otf', ttf: 'font/ttf' }
    const fontMimeFromName = (name: string): string => {
      const ext = name.split('.').pop()?.toLowerCase() ?? ''
      return FONT_EXT_MIME[ext] ?? 'font/ttf'
    }
    let fontPreviewUrl: string | null = null
    const releaseFontPreview = (delay: number): void => {
      if (fontPreviewUrl === null) return
      const url = fontPreviewUrl
      fontPreviewUrl = null
      window.setTimeout(() => URL.revokeObjectURL(url), delay)
    }
    /** Point the @font-face at whatever is authoritative right now: the
     *  persisted slot when one exists, otherwise nothing. */
    const applyStoredFont = (): void => {
      applyFontFace(cfg.fontMime !== null ? FONT_SERVE_URL : null, cfg.fontEnabled, cfg.fontMime)
    }

    const [wh, ws, wl] = rColor()
    const [dh, ds, dv] = hslToHsv(wh, ws, wl)
    const built: Omit<ThemeSectionProps, 'useStore'> = {
      t: ctx.locale.bind(NS),
      hue: dh, sat: ds, lit: dv,
      setTaskHighlight: (patch, preview = false) => {
        cfg.taskHighlight = normalizeTaskHighlight({ ...cfg.taskHighlight, ...patch })
        applyTaskHighlight()
        if (preview) return
        saveConfig()
        syncMetaNow()
      },
      setColor: (nh: number, ns: number, nl: number) => {
        const [sh, ss, sl] = hsvToHsl(nh, ns, nl)
        setPickedColor([sh, ss, sl])
        saveConfig()
        // Preview UI stays synchronous for instant feedback; the expensive work
        // (theme registration + token writes + persist) is debounced by 80ms.
        if (colorTimerRef.current !== null) window.clearTimeout(colorTimerRef.current)
        colorTimerRef.current = window.setTimeout(() => {
          colorTimerRef.current = null
          registerCustom(sh, ss, sl)
          applyWp()
        }, 80)
        // Keep the canonical color in the store so programmatic changes and
        // remounts share one source.
        colorRev++
        bound?.syncColor([nh, ns, nl], colorRev)
      },
      // Server-side set: the wallpaper bytes are ALREADY persisted by the caller
      // (raw upload / URL download / rotation), so this only switches the theme
      // to image mode and points the display at the serve URL. null removes the
      // stored image and video.
      setWpFromServer: (u: string | null, wallpaperKey: string | null = null) => {
        cfg.backgroundType = 'image'
        cfg.rotation = { ...rRotation(), activeFile: null }
        // Retain the upload in its own slot so type switches never lose it.
        // The generated-background brightness verdict stops applying here.
        setBgDark(null)
        setWpImageUrl(u)
        // Mirror the same rev'd URL so wpUrl and the display never diverge.
        setWpUrl(rWpImage())
        // Restore the frame this picture was last given (issue #42); a picture
        // without an entry (fresh upload) or a removal starts from the default.
        adoptBgStateFor(u === null ? null : wallpaperKey)
        acceptFrame()
        if (u === null) {
          // Removing the background clears the stored video as well.
          setWpVideoUrl(null, null)
          void persistVideo(null)
          persistWallpaper(null)
        }
        applyThemeColor()
        syncBg()
        syncMetaNow()
        saveConfig()
      },
      setVideo: async (u: Blob | string | null, mime: string | null): Promise<UploadOutcome> => {
        setBgDark(null)
        if (u === null) {
          // Removing: clear the stored video and return to the image slot.
          setWpVideoUrl(null, null)
          cfg.backgroundType = 'image'
          setWpUrl(rWpImage())
          void persistVideo(null)
          applyThemeColor()
          syncBg()
          saveConfig()
          return { ok: true }
        }
        if (typeof u !== 'string') {
          // A picked file plays instantly from a local object URL while its raw
          // bytes stream to disk in the background — no upload + buffer wait.
          return playVideoFromBlob(u, mime)
        }
        // Legacy data-URL string path: persist, then play from the serve URL.
        const owner = cfg
        const ok = await persistVideo(u)
        if (owner !== cfg || disposed) return { ok: false }
        const live = ok ? mediaUrl(VIDEO_SERVE_URL) : u
        cfg.backgroundType = 'video'
        setWpUrl(null)
        cfg.videoBgState = { ...DEFAULT_CONFIG.bgState }
        setWpVideoUrl(live, mime ?? null)
        applyWp()
        saveConfig()
        syncBg()
        captureAndApplyVideo(rWpVideo())
        return { ok }
      },
      setBgType: (type: BackgroundType) => {
        setBackgroundType(type)
        // Keep the uploaded wallpaper on disk so it can be restored when the
        // user returns to the image type; it is only removed via setWpFromServer(null).
        saveConfig()
        syncBg()
      },
      setGeneratedBg: (params) => {
        updateGeneratedBg(params)
        saveConfig()
        syncBg()
      },
      regenerateBg: () => {
        regenerateGeneratedBg()
        // Immediate (non-debounced) write so the new seed survives a refresh
        // fired right after the click.
        persistConfig()
        syncBg()
      },
      setRegenerateOnReload: (v: boolean) => {
        cfg.regenerateOnReload = v
        // Immediate (non-debounced) write: a debounced save can be cut off by
        // page unload, which would revert the toggle on the next refresh.
        persistConfig()
        syncBg()
      },
      setOps: (ops: PartOpacities) => { cfg.opacities = ops; applyWp(); syncBg(); saveConfig() },
      setBlurs: (blurs: PartBlurs) => { cfg.blurs = blurs; applyWp(); syncBg(); saveConfig() },
      setStrokes: (strokes: PartStrokes) => { cfg.strokes = strokes; applyStrokes(); saveConfig() },
      // Optimistic upload: render the picked file from a local blob URL at
      // once, stream the bytes to disk, then swap the @font-face to the
      // persisted slot. A rejected upload rolls the preview back to whatever
      // was stored before (nothing, on a first failure).
      setFont: async (file: File): Promise<UploadOutcome> => {
        const owner = cfg
        releaseFontPreview(0)
        const localUrl = URL.createObjectURL(file)
        fontPreviewUrl = localUrl
        applyFontFace(localUrl, true, fontMimeFromName(file.name))
        const outcome = await uploadFont(file)
        if (disposed || owner !== cfg) { releaseFontPreview(0); return outcome }
        if (!outcome.ok || outcome.mime === undefined) {
          applyStoredFont()
          releaseFontPreview(4000)
          return { ok: false, refusal: outcome.refusal }
        }
        cfg.fontMime = outcome.mime
        cfg.fontEnabled = true
        applyFontFace(FONT_SERVE_URL, true, outcome.mime)
        releaseFontPreview(4000)
        persistConfig()
        return { ok: true }
      },
      removeFont: () => {
        releaseFontPreview(0)
        cfg.fontMime = null
        applyFontFace(null, false, null)
        void rpcRemoveFont()
        persistConfig()
      },
      setFontEnabled: (v: boolean) => {
        cfg.fontEnabled = v
        applyStoredFont()
        persistConfig()
      },
      setWop: (v: number) => { cfg.wallpaperOpacity = v; applyWp(); syncBg(); saveConfig() },
      setBl: (v: number) => { cfg.blur = v; applyWp(); syncBg(); saveConfig() },
      setSop: (v: number) => { cfg.settingsOpacity = v; applySettingsOverrides(v); saveConfig() },
      setPanelOp: (v: number) => { cfg.panelOpacity = v; applyPanelOverrides(v); saveConfig() },
      // One-click: derive a theme color from the current wallpaper. Purely
      // client-side — no RPC traffic; the sample is a 64×64 canvas.
      extractColor: async (): Promise<boolean> => {
        const url = rWp()
        if (!url) return false
        // Video mode extracts from the frame snapshot through the video's
        // placement state (rWp already returns the snapshot there).
        const st = cfg.backgroundType === 'video' ? rVideoBgState() : rBgState()
        const hsl = await extractWallpaperColor(url, st)
        if (disposed || !hsl || rWp() !== url) return false
        setPickedColor(hsl)
        registerCustom(hsl[0], hsl[1], hsl[2])
        applyWp()
        saveConfig()
        const hsv = hslToHsv(hsl[0], hsl[1], hsl[2])
        colorRev++
        bound?.syncColor(hsv, colorRev)
        return true
      },
      themeError: () => themeError,
      exportTheme: single => themeAction(async () => { await downloadThemes(single); return true }),
      importTheme: file => replaceThemes(file),
      mergeThemes: (light, dark) => replaceThemes(light, dark),
      setPairMode: patch => switchPair(patch),
      applyBatch: (targets, patch) => themeAction(async () => {
        if (!pair || await rpcCall('batchThemes', { targets, patch }) !== true) return false
        announceChange()
        if (targets.includes(pair.active)) {
          const wasEnabled = cfg.rotation.enabled
          const next = applyBatchPatch(cfg, patch)
          cfg.bgMode = next.bgMode
          cfg.rotation = next.rotation
          acceptBatch(patch)
          applyWp(); syncBg(); syncMetaNow()
          if (!wasEnabled && patch.enabled === true) await maybeRotate()
        }
        return true
      }),
      setItemOptions: (files, options) => themeAction(async () => {
        const rot = rRotation()
        const rotation = { ...rot, items: patchItems(rot.items, files, options) }
        if (!await writeNow({ ...cfg, rotation }) || disposed) return false
        cfg.rotation = rotation
        applyWp(); syncBg(); syncMetaNow()
        return true
      }),
      setBgMode: mode => {
        const rot = rRotation()
        const current = cfg.backgroundType === 'image' && rot.items.find(it => it.file === rot.activeFile)
        if (current && current.bgMode) {
          cfg.rotation = { ...rot, items: patchItems(rot.items, [current.file], { bgMode: mode }) }
          syncMetaNow()
        } else cfg.bgMode = mode
        applyWp(); syncBg(); saveConfig()
      },
      // Save the current appearance as a named profile (oldest dropped at 20).
      saveProfile: (name: string): boolean => {
        const trimmed = name.trim()
        if (!trimmed) return false
        const profiles = [...rProfiles()]
        if (profiles.length >= 20) profiles.shift()
        const id = `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
        profiles.push({ id, name: trimmed.slice(0, 60), createdAt: new Date().toISOString(), config: currentAppearance() })
        cfg.profiles = profiles
        cfg.activeProfile = id
        persistConfig()
        syncMetaNow()
        return true
      },
      applyProfile: (id: string): boolean => applyProfileById(id),
      renameProfile: (id: string, name: string): boolean => {
        const trimmed = name.trim()
        if (!trimmed) return false
        const before = rProfiles()
        if (!before.some(p => p.id === id)) return false
        cfg.profiles = before.map(p => (p.id === id ? { ...p, name: trimmed.slice(0, 60) } : p))
        persistConfig()
        syncMetaNow()
        return true
      },
      duplicateProfile: (id: string): boolean => {
        const before = rProfiles()
        const src = before.find(p => p.id === id)
        if (!src) return false
        const profiles = [...before]
        if (profiles.length >= 20) profiles.shift()
        const nid = `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
        profiles.push({ ...src, id: nid, name: `${src.name} (2)`.slice(0, 60), createdAt: new Date().toISOString() })
        cfg.profiles = profiles
        persistConfig()
        syncMetaNow()
        return true
      },
      deleteProfile: (id: string): boolean => {
        const before = rProfiles()
        if (!before.some(p => p.id === id)) return false
        cfg.profiles = before.filter(p => p.id !== id)
        if (cfg.activeProfile === id) cfg.activeProfile = null
        // Clear schedule references so the tick never targets a dead id.
        const sc = rSchedule()
        if (sc.dayProfile === id || sc.nightProfile === id) {
          cfg.schedule = {
            ...sc,
            dayProfile: sc.dayProfile === id ? null : sc.dayProfile,
            nightProfile: sc.nightProfile === id ? null : sc.nightProfile,
          }
        }
        persistConfig()
        syncMetaNow()
        return true
      },
      applyPreset: (appearance: ProfileAppearance): void => {
        applyAppearanceLive(appearance)
        cfg.activeProfile = null
        applyWp()
        persistConfig()
        syncMetaNow()
      },
      setSchemeOverride: (v: SchemeOverride): void => {
        cfg.schemeOverride = v
        // Re-register the skin in every case: with a color the palette follows
        // the forced direction; without one a neutral palette is registered so
        // the host presenter flips the fonts too.
        registerCustom()
        applyWp()
        saveConfig()
        syncMetaNow()
      },
      setSchedule: (patch: Partial<ScheduleConfig>): void => {
        cfg.schedule = { ...rSchedule(), ...patch }
        if (patch.enabled === true) scheduleTick()
        persistConfig()
        syncMetaNow()
      },
      setRotation: (patch: Partial<Pick<typeof cfg.rotation, 'enabled' | 'mode' | 'interval'>>): void => {
        cfg.rotation = { ...rRotation(), ...patch }
        persistConfig()
        syncMetaNow()
        if (patch.enabled === true) void maybeRotate()
      },
      addRotationItems: async (files: File[]): Promise<boolean> => {
        const owner = cfg
        if (!await flushSave() || disposed || owner !== cfg) return false
        let added = false
        for (const f of files) {
          if (!f.type.startsWith('image/')) continue
          const dataUrl = await readImgAsync(f)
          if (!dataUrl) continue
          const thumb = await makeThumb(dataUrl)
          if (disposed || owner !== cfg) return false
          const r = await rotationAdd(dataUrl, thumb ?? '')
          if (disposed || owner !== cfg) return false
          if (r.ok && r.items !== undefined) {
            cfg.rotation = { ...rRotation(), items: r.items as RotationItem[] }
            acceptPool(r.items)
            added = true
          }
        }
        if (added) {
          // The server owns membership. Never echo a captured pool back.
          syncMetaNow()
          syncBg()
        }
        return added
      },
      removeRotationItem: async (index: number): Promise<boolean> => {
        const owner = cfg
        if (!await flushSave() || disposed || owner !== cfg) return false
        const r = await rotationRemove(index)
        if (disposed || owner !== cfg) return false
        if (!r.ok || r.items === undefined) { requestSync(); return false }
        const rot = rRotation()
        cfg.rotation = {
          ...rot,
          items: r.items as RotationItem[],
          activeFile: rot.items[index]?.file === rot.activeFile ? null : rot.activeFile,
          current: Math.max(0, Math.min(rot.current >= index ? rot.current - 1 : rot.current, Math.max(0, r.items.length - 1))),
        }
        acceptPool(r.items)
        syncMetaNow()
        applyWp(); syncBg()
        return true
      },
      rotateNow: async (): Promise<boolean> => {
        if (rRotation().items.length === 0) return false
        return applyRotationIndex(pickNextRotationIndex(), true)
      },
      // Manual pick of one pool item (issue #35): same activation path as the
      // cadence advance, but `auto: false` — lastRotate is kept so a picked
      // image does not reset the daily/weekly clock (mirror of the host's
      // handleRotationSet cursor semantics).
      applyRotationItem: async (index: number): Promise<boolean> => {
        return applyRotationIndex(index, false)
      },
      // Network video URL: the server streams it into the video slot; the
      // client switches to video mode and plays from the serve URL, then
      // captures the preview frame through the same path as local uploads.
      setVideoFromUrl: async (url: string): Promise<boolean> => {
        const owner = cfg
        const r = await rpcSetVideoFromUrl(url)
        if (disposed || owner !== cfg) return false
        if (!r.ok || !r.mime) {
          console.warn('dsh-any-background: video url fetch failed', r.error)
          return false
        }
        setBgDark(null)
        cfg.backgroundType = 'video'
        setWpUrl(null)
        cfg.videoBgState = { ...DEFAULT_CONFIG.bgState }
        setWpVideoUrl(mediaUrl(VIDEO_SERVE_URL), r.mime)
        applyWp()
        saveConfig()
        syncBg()
        captureAndApplyVideo(rWpVideo())
        return true
      },
    }
    themeFace = built
    return built
  }
  // The settings slot's inject face: it still owns binding the actions the host
  // hands over (the very actions of the shared instance), then returns the shared
  // face so both surfaces read one instance of it.
  const sectionInject = (actions: BoundActions): Omit<ThemeSectionProps, 'useStore'> => {
    bound = actions
    return buildFace()
  }
  if (store === null) {
    // No host store module (see runtime.ts): the section needs one to bind its
    // props, so register nothing. The theme/wallpaper half above still works.
    console.error('dsh-any-background: settings panel disabled on this host (no store module)')
  } else {
    ctx.slots.inject('settings.section', () => ctx.slots.register({
      name: 'settings.section', id: name, order: 35,
      label: () => ctx.locale.bind(NS)('nav'),
      locale: NS, store, inject: sectionInject,
    }, ThemeSection))
    // Optional on older shells. The host matches the section by id and owns
    // the fallback glyph, locale changes and cleanup on unload.
    ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
      name: 'settings.section.icon', id: name,
    }, SunIcon))
  }

  // 6.1. Sidebar pages: the same five pages, registered twice by surface —
  // as a better-sidebar tab when that plugin is installed, and as a native
  // right-Sidebar tab ("主题" card on the official Sidebar's guide page) when
  // it is not. Both are runtime-optional — see the modules for how each
  // service is resolved without importing it. `storeInstance` (not the
  // declaration) is what either page's selector hook has to bind.
  registerThemeSidebarTab(ctx, { face: buildFace, store: storeInstance })
  registerNativeSidebarTab(ctx, { face: buildFace, store: storeInstance })

  // 7. Deferred boot restore: the theme service and the host settings scope
  // settle asynchronously after this apply, so the synchronous restore can be
  // observed mid-flight — a late host adoption resets the preference, or the
  // presenter re-applies over our overrides. Re-running the saved-color and
  // wallpaper restore a few ticks later guarantees the saved records land.
  const restoreSaved = (): void => {
    if (rHasColor()) {
      const snapshot = ctx.theme.getTheme()
      if (!snapshot.themes.some(t => t.id === CUSTOM_ID)) {
        // Theme missing (host adoption dropped it): re-register + activate.
        const [h, s, l] = rColor()
        registerCustom(h, s, l)
      } else if (snapshot.preference !== CUSTOM_ID) {
        // Theme present but inactive: just re-assert the preference. Calling
        // registerCustom here would dispose + re-create the skin, flashing the
        // interface back to the system theme for a frame on every boot.
        ctx.theme.setTheme(CUSTOM_ID)
      }
    }
    applyWp()
  }
  const restoreTimers = [300, 1500].map(delay => window.setTimeout(restoreSaved, delay))
  ctx.effect(() => () => { restoreTimers.forEach(id => window.clearTimeout(id)) }, 'dsh-any-background: boot restore')

  // 8. Theme watchdog: the theme service keeps only built-in preferences in
  // memory, so ANY host-scope adoption can silently drop the custom theme —
  // reverting the label colors (white/black) and the inner surfaces to the
  // system palette. While the skin has anything to say (a color, a brightness
  // verdict, or a forced scheme), re-register and re-assert the custom theme
  // on a slow interval so the theme state always matches it, independent of
  // which event resets it.
  const watchdogId = window.setInterval(() => {
    if (!rHasColor() && rBgDark() === null && rSchemeOverride() === 'auto') return
    const snapshot = ctx.theme.getTheme()
    let changed = false
    if (!snapshot.themes.some(t => t.id === CUSTOM_ID)) {
      registerCustom()
      changed = true
    } else if (snapshot.preference !== CUSTOM_ID) {
      ctx.theme.setTheme(CUSTOM_ID)
      changed = true
    }
    if (changed) applyWp()
  }, 1000)
  ctx.effect(() => () => { window.clearInterval(watchdogId) }, 'dsh-any-background: theme watchdog')

  // 8.5. Theme-reset watchdog: counter the host re-asserting its own light
  // :root/body scheme after startup (refresh, cold load, settings adoption),
  // which would paint a frame of white surfaces.
  const disposeThemeResets = watchThemeResets()
  ctx.effect(() => () => { disposeThemeResets() }, 'dsh-any-background: theme resets watch')

  // A peer change is a non-boot restore: no extra 'reload' pick, seed, or
  // automatic save. Keep the existing editor mounted for unchanged reads.
  ctx.effect(() => watchSettings(() => !themeBusy && !disposed, async snapshot => {
    themeBusy = true
    syncTheme()
    try { await restoreTheme(snapshot) } finally { finishTheme() }
  }), 'dsh-any-background: cross-tab save and refresh')
}
