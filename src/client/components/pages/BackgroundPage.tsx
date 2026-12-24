import { useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import type { ThemeSectionProps, ThemeStoreState, BackgroundType, GeneratedBgParams } from '../../types'
import { cfg, rWop, rBl, rBgMode, rUrlRefresh, rememberBgState } from '../../state'
import { saveConfig, setWallpaperFromUrl, uploadWallpaper, uploadRefusalText, WALLPAPER_SERVE_URL, mediaUrl } from '../../rpc'
import { applyWp, setWpOpacity, setWpBlur, pauseGeneratedBg, resumeGeneratedBg } from '../../wallpaper'
import { defaultParamsFor } from '../../utils/bg-generators'
import { BgEditor } from '../BgEditor'
import { BG_MODES } from '../BatchField'
import { LiveSlider } from '../LiveSlider'
import { RotationPool } from '../RotationPool'
import { LockIcon, CheckIcon, PhotoIcon, RefreshIcon, SparkleIcon, TrashIcon, UploadIcon, EditIcon, VideoIcon, LinkIcon, PlayIcon, PauseIcon } from '../icons'

const SEG_W = 108

export function BackgroundPage({ p, notify, busy }: {
  p: ThemeSectionProps; notify: (msg: string, ok?: boolean) => void; busy: boolean
}) {
  const { t, setWpFromServer, setVideo, setWop, setBl, setBgType, setGeneratedBg, regenerateBg, setRegenerateOnReload, setVideoFromUrl, useStore } = p
  // Field-level store subscriptions: dragging sliders / picking colors changes
  // only the color fields, and the background page has no reason to re-render
  // for those — full-state subscription re-renders this whole page (hero img,
  // thumbnails, sliders) on every unrelated store write.
  const storeUrl = useStore((s: ThemeStoreState) => s.url)
  const backgroundType = useStore((s: ThemeStoreState) => s.backgroundType)
  const generatedBg = useStore((s: ThemeStoreState) => s.generatedBg)
  const regenerateOnReload = useStore((s: ThemeStoreState) => s.regenerateOnReload)
  const rotation = useStore((s: ThemeStoreState) => s.rotation)

  const fileRef = useRef<HTMLInputElement>(null)
  const [editorOpen, setEditorOpen] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [spinTick, setSpinTick] = useState(0)
  const [sourceTask, setSourceTask] = useState<'upload' | 'url' | 'pool' | null>(null)
  const [urlOpen, setUrlOpen] = useState(false)
  const [urlVal, setUrlVal] = useState('')
  const [urlErr, setUrlErr] = useState<string | null>(null)
  // File uploads, URL downloads and pool activation share the wallpaper slot.
  const sourceBusy = busy || sourceTask !== null
  // Local mirror of cfg.urlRefresh so the 每日自动刷新 toggle re-renders.
  const [urlRefresh, setUrlRefreshLocal] = useState(rUrlRefresh())
  // A pool override, another surface or a bulk edit can change the effective
  // layout without changing the URL. Use the same source as the renderer.
  useStore(s => s.bgRev)
  useStore(s => s.metaRev)
  const mode = rBgMode()
  const overridden = backgroundType === 'image' && rotation.items.some(it => it.file === rotation.activeFile && it.bgMode)

  const isVideo = backgroundType === 'video'
  const isStatic = backgroundType === 'image' || isVideo
  const isGenerated = !isStatic
  const activeGenType: Exclude<BackgroundType, 'image' | 'video'> = isGenerated && generatedBg ? generatedBg.type : 'mesh'

  // Session-only pause state; any controller swap (type switch, regenerate)
  // recreates the loop running, so reset the button to match.
  const [paused, setPaused] = useState(false)
  const genPreset = generatedBg !== null && generatedBg.type !== 'mesh' ? generatedBg.preset : undefined
  useEffect(() => { setPaused(false) }, [activeGenType, genPreset, generatedBg?.seed])

  const onFileSelect = async (f: File): Promise<void> => {
    if (sourceBusy) return
    const owner = cfg
    const video = f.type.startsWith('video/')
    const failure = video ? 'videoUploadFail' : 'bgUploadFail'
    setSourceTask('upload')
    try {
      // Stream original bytes. The video action also handles local playback.
      const outcome = await (video ? setVideo(f, f.type) : uploadWallpaper(f))
      if (owner !== cfg) return
      if (!outcome.ok) notify(uploadRefusalText(outcome, t, failure), false)
      else if (!video) setWpFromServer(mediaUrl(WALLPAPER_SERVE_URL), outcome.wallpaperKey)
    } catch {
      if (owner === cfg) notify(t(failure), false)
    } finally {
      if (owner === cfg) setSourceTask(null)
    }
  }

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault()
    setDragOver(false)
    const f = e.dataTransfer.files?.[0]
    if (f && (f.type.startsWith('image/') || f.type.startsWith('video/'))) void onFileSelect(f)
  }

  const applyUrl = async () => {
    if (sourceBusy) return
    const owner = cfg
    const u = urlVal.trim()
    if (!/^https?:\/\//i.test(u)) { setUrlErr(t('bgUrlBadHttp')); return }
    setSourceTask('url')
    setUrlErr(null)
    try {
      const r = await setWallpaperFromUrl(u)
      if (owner !== cfg) return
      if (r.ok) {
        setWpFromServer(r.wallpaperUrl ?? null, r.wallpaperKey ?? null)
        // Only the theme that started the download may own its daily refresh.
        cfg.urlRefresh = { ...rUrlRefresh(), url: u }
        setUrlRefreshLocal(cfg.urlRefresh)
        saveConfig()
      } else if (r.error === 'not an image') {
        const ok = await setVideoFromUrl(u)
        if (owner !== cfg) return
        if (!ok) { setUrlErr(t('bgUrlVideoFail')); return }
      } else {
        setUrlErr(r.error === 'invalid url' || r.error === 'unsupported scheme'
          ? t('bgUrlBadHttp')
          : (r.error ?? t('bgUrlFail')))
        return
      }
      setUrlOpen(false)
      setUrlVal('')
    } catch {
      if (owner === cfg) setUrlErr(t('bgUrlFail'))
    } finally {
      if (owner === cfg) setSourceTask(null)
    }
  }

  const switchToStatic = () => {
    if (isStatic) return
    setBgType(isVideo || cfg.videoMime !== null ? 'video' : 'image')
  }

  /** Remove the stored wallpaper and its URL-refresh source with it — a
   *  refresh firing after removal would re-download and re-apply the picture
   *  the user just deleted. */
  const removeWallpaper = () => {
    setWpFromServer(null)
    cfg.urlRefresh = { enabled: false, url: '', last: null }
    setUrlRefreshLocal(cfg.urlRefresh)
    saveConfig()
  }

  const setGenType = (type: Exclude<BackgroundType, 'image' | 'video'>) => {
    if (type === activeGenType) return
    setPaused(false)
    setBgType(type)
  }

  const ensureGenParams = (): GeneratedBgParams => generatedBg ?? defaultParamsFor(activeGenType)

  const updateGenerated = (patch: Partial<GeneratedBgParams>) => {
    // Any parameter change rebuilds the live controller, which restarts the
    // animation loop — reset the paused state so the button stays truthful.
    setPaused(false)
    setGeneratedBg({ ...ensureGenParams(), ...patch } as GeneratedBgParams)
  }

  const typeMeta: Array<{ type: Exclude<BackgroundType, 'image' | 'video'>; labelKey: string; descKey: string; thumb: string }> = [
    { type: 'mesh', labelKey: 'bgTypeMesh', descKey: 'bgMeshDesc', thumb: 'dab-thumb-mesh' },
    { type: 'shader', labelKey: 'bgTypeShader', descKey: 'bgShaderDesc', thumb: 'dab-thumb-shader' },
    { type: 'pattern', labelKey: 'bgTypePattern', descKey: 'bgPatternDesc', thumb: 'dab-thumb-pattern' },
  ]

  const presetLabel = (key: string) => {
    switch (key) {
      case 'aurora': return t('presetAurora')
      case 'nebula': return t('presetNebula')
      case 'noise': return t('presetNoise')
      case 'starfield': return t('presetStarfield')
      case 'dots': return t('presetDots')
      case 'waves': return t('presetWaves')
      case 'poly': return t('presetPoly')
      case 'rain': return t('presetRain')
      case 'contour': return t('presetContour')
      case 'meta': return t('presetMeta')
      default: return key
    }
  }

  return (
    <>
      <header className="dab-head dab-rise" style={{ '--d': 0 } as CSSProperties}>
        <div className="dab-overline">Canvas</div>
        <h2 className="dab-h1">{t('bgTitle')}</h2>
        <p className="dab-desc">{t('descBackground')}</p>
      </header>

      {/* Preview hero with hover veil */}
      <section className="dab-rise" style={{ '--d': 1 } as CSSProperties}>
        <div className="dab-hero">
          {storeUrl ? (
            <>
              <img className="dab-hero-img" src={storeUrl} alt="" draggable={false} />
              {isGenerated ? (
                <span className="dab-hero-badge"><SparkleIcon size={11} />{t('liveBadge')}</span>
              ) : isVideo ? (
                <span className="dab-hero-badge"><VideoIcon size={11} />{t('bgVideoBadge')}</span>
              ) : null}
              <div className="dab-hero-veil">
                {isStatic && storeUrl ? (
                  <button type="button" className="dab-btn" disabled={sourceBusy || mode !== 'fit'}
                    title={mode !== 'fit' ? t('bgEditLocked') : undefined}
                    onClick={() => setEditorOpen(true)}>
                    <EditIcon size={13} />{t('bgEdit')}
                  </button>
                ) : isGenerated ? (
                  <button type="button" className="dab-btn" onClick={() => { setPaused(false); regenerateBg(); setSpinTick(x => x + 1) }}>
                    <RefreshIcon size={13} />{t('bgRegenerate')}
                  </button>
                ) : null}
                <button type="button" className="dab-btn dab-btn-danger" disabled={sourceBusy} onClick={removeWallpaper}>
                  <TrashIcon size={13} />{t('bgRemove')}
                </button>
              </div>
            </>
          ) : (
            <button
              type="button"
              disabled={sourceBusy}
              className={`dab-hero-empty${dragOver ? ' is-over' : ''}`}
              onClick={() => fileRef.current?.click()}
              onDragOver={e => { e.preventDefault(); setDragOver(true) }}
              onDragLeave={() => setDragOver(false)}
              onDrop={onDrop}>
              <UploadIcon size={20} />
              <span>{t('dropHint')}</span>
            </button>
          )}
        </div>
      </section>

      {/* Source segmented control */}
      <section className="dab-rise" style={{ '--d': 2 } as CSSProperties}>
        <div className="dab-seg" style={{ '--w': `${SEG_W}px` } as CSSProperties}>
          <div className="dab-seg-thumb" style={{ transform: `translateX(${isGenerated ? SEG_W : 0}px)` }} />
          <button type="button" className={`dab-seg-item${!isGenerated ? ' is-active' : ''}`} onClick={switchToStatic}>
            <PhotoIcon size={14} />{t('bgSourceImage')}
          </button>
          <button type="button" className={`dab-seg-item${isGenerated ? ' is-active' : ''}`} disabled={sourceBusy}
            onClick={() => { if (!isGenerated) setBgType(generatedBg?.type ?? 'mesh') }}>
            <SparkleIcon size={14} />{t('bgSourceGenerated')}
          </button>
        </div>
      </section>

      {/* Mode content */}
      {!isGenerated ? (
        <>
        <fieldset className="dab-card dab-card-hover dab-rise dab-source" disabled={sourceBusy}
          aria-label={t('bgSourceImage')} aria-busy={sourceBusy} style={{ '--d': 3 } as CSSProperties}>
          <div className="dab-chip-row">
            <button type="button" className="dab-btn dab-btn-primary" onClick={() => fileRef.current?.click()}>
              <UploadIcon size={14} />{t(sourceTask === 'upload' ? 'bgUrlApplying' : 'bgChoose')}
            </button>
            <button type="button" className="dab-btn dab-btn-soft" onClick={() => setUrlOpen(o => !o)}>
              <LinkIcon size={14} />{t('bgFromUrl')}
            </button>
            {storeUrl || isVideo ? (
              <>
                {isStatic && storeUrl ? (
                  <button type="button" className="dab-btn" disabled={mode !== 'fit'}
                    title={mode !== 'fit' ? t('bgEditLocked') : undefined}
                    onClick={() => setEditorOpen(true)}>
                    <EditIcon size={14} />{t('bgEdit')}
                  </button>
                ) : null}
                <button type="button" className="dab-btn dab-btn-danger-inverted" onClick={removeWallpaper}>
                  <TrashIcon size={14} />{t('bgRemove')}
                </button>
              </>
            ) : null}
          </div>
          {urlOpen ? (
            <div className="dab-urlrow">
              <input type="text" className="dab-urlinput" value={urlVal} placeholder={t('bgUrlPlaceholder')}
                onChange={e => setUrlVal(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void applyUrl() } }}
                autoFocus />
              <button type="button" className="dab-btn dab-btn-primary" onClick={() => void applyUrl()}>
                {t(sourceTask === 'url' ? 'bgUrlApplying' : 'bgUrlApply')}
              </button>
              <button type="button" className="dab-btn" onClick={() => { setUrlOpen(false); setUrlVal(''); setUrlErr(null) }}>
                {t('bgUrlCancel')}
              </button>
            </div>
          ) : null}
          {urlErr ? (
            <p className="dab-urlerr" style={{ marginTop: 8, color: 'var(--dsw-alias-state-error-primary)', fontSize: 12 }}>{urlErr}</p>
          ) : null}
          {/* Adaptive placement for image/video backgrounds. "fit" keeps the
              editor-committed framing; the pan/zoom editor only applies there. */}
          <div style={{ marginTop: 16 }}>
            <div className="dab-swatch-title">{t('bgModeTitle')}</div>
            <div className="dab-chip-row">
              {BG_MODES.map(([value, label]) => (
                <button key={value} type="button" className={`dab-chip${mode === value ? ' is-active' : ''}`}
                  aria-pressed={mode === value} onClick={() => { if (mode !== value) p.setBgMode(value) }}>
                  {t(label)}
                </button>
              ))}
            </div>
            {rotation.items.length > 0 && <p className="dab-hint">{t(overridden ? 'bgModeOverride' : 'bgModeDefault')}</p>}
          </div>
          {/* Issue #35 ②: daily re-fetch of the applied URL wallpaper. The row
              only exists once a URL wallpaper has been applied — there is
              nothing to re-fetch before that. */}
          {urlRefresh.url !== '' ? (
            <div style={{ marginTop: 14 }}>
              <div className="dab-row-head">
                <div className="dab-swatch-title" style={{ marginBottom: 0 }}>{t('urlRefreshTitle')}</div>
                <button type="button" className={`dab-toggle${urlRefresh.enabled ? ' is-on' : ''}`}
                  role="switch" aria-checked={urlRefresh.enabled}
                  title={t('urlRefreshTitle')}
                  onClick={() => {
                    // Re-enabling clears the day stamp so the next 30 s tick
                    // applies immediately instead of waiting for tomorrow.
                    cfg.urlRefresh = { ...rUrlRefresh(), enabled: !rUrlRefresh().enabled, last: null }
                    setUrlRefreshLocal(cfg.urlRefresh)
                    saveConfig()
                  }}>
                  <span className="dab-toggle-knob" />
                </button>
              </div>
              <p className="dab-hint" style={{ marginTop: 6 }}>{t('urlRefreshHint')}</p>
            </div>
          ) : null}
        </fieldset>

        <RotationPool p={p} rotation={rotation} image={backgroundType === 'image'} notify={notify}
          busy={sourceBusy} setWorking={working => setSourceTask(working ? 'pool' : null)} />
        </>
      ) : (
        <section className="dab-card dab-rise" style={{ '--d': 3 } as CSSProperties}>
          {/* Type cards with animated thumbnails */}
          <div className="dab-types">
            {typeMeta.map((m, i) => (
              <button key={m.type} type="button" className={`dab-type${activeGenType === m.type ? ' is-active' : ''}`}
                style={{ '--i': i } as CSSProperties} onClick={() => setGenType(m.type)}>
                <div className={`dab-type-thumb ${m.thumb}`} />
                <div className="dab-type-name">{t(m.labelKey)}</div>
                <div className="dab-type-desc">{t(m.descKey)}</div>
                <span className="dab-type-check"><CheckIcon size={11} /></span>
              </button>
            ))}
          </div>

          {/* Presets (shader / pattern) */}
          {activeGenType === 'shader' && generatedBg?.type === 'shader' ? (
            <div style={{ marginTop: 14 }}>
              <div className="dab-swatch-title">{t('bgShaderPreset')}</div>
              <div className="dab-chip-row">
                {(['aurora', 'nebula', 'noise', 'starfield'] as const).map(pr => (
                  <button key={pr} type="button" className={`dab-chip${generatedBg.preset === pr ? ' is-active' : ''}`}
                    onClick={() => updateGenerated({ preset: pr })}>
                    {presetLabel(pr)}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {activeGenType === 'pattern' && generatedBg?.type === 'pattern' ? (
            <div style={{ marginTop: 14 }}>
              <div className="dab-swatch-title">{t('bgPatternPreset')}</div>
              <div className="dab-chip-row">
                {(['dots', 'waves', 'poly', 'rain', 'contour', 'meta'] as const).map(pr => (
                  <button key={pr} type="button" className={`dab-chip${generatedBg.preset === pr ? ' is-active' : ''}`}
                    onClick={() => updateGenerated({ preset: pr })}>
                    {presetLabel(pr)}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {/* Parameter sliders */}
          <div style={{ marginTop: 16 }}>
            {activeGenType === 'mesh' && generatedBg?.type === 'mesh' ? (
              <>
                <LiveSlider label={t('bgMeshScale')} min={30} max={300} step={1} def={Math.round(generatedBg.scale * 100)}
                  fmt={v => `${v}%`} onChange={v => updateGenerated({ scale: v / 100 })} />
                <LiveSlider label={t('bgMeshIntensity')} min={0} max={100} step={1} def={Math.round(generatedBg.intensity * 100)}
                  fmt={v => `${v}%`} onChange={v => updateGenerated({ intensity: v / 100 })} />
              </>
            ) : null}
            {activeGenType === 'shader' && generatedBg?.type === 'shader' ? (
              <>
                <LiveSlider label={t('bgShaderSpeed')} min={0} max={200} step={1} def={Math.round(generatedBg.speed * 100)}
                  fmt={v => `${v}%`} onChange={v => updateGenerated({ speed: v / 100 })} />
                <LiveSlider label={t('bgShaderScale')} min={30} max={300} step={1} def={Math.round(generatedBg.scale * 100)}
                  fmt={v => `${v}%`} onChange={v => updateGenerated({ scale: v / 100 })} />
              </>
            ) : null}
            {activeGenType === 'pattern' && generatedBg?.type === 'pattern' ? (
              <>
                <LiveSlider label={t('bgPatternDensity')} min={0} max={100} step={1} def={Math.round(generatedBg.density * 100)}
                  fmt={v => `${v}%`} onChange={v => updateGenerated({ density: v / 100 })} />
                <LiveSlider label={t('bgPatternScale')} min={30} max={300} step={1} def={Math.round(generatedBg.scale * 100)}
                  fmt={v => `${v}%`} onChange={v => updateGenerated({ scale: v / 100 })} />
              </>
            ) : null}
          </div>

          {/* Seed lock + regenerate + pause */}
          <div className="dab-seed">
            <span className="dab-seed-ico"><LockIcon size={15} /></span>
            <div className="dab-seed-txt">
              <div className="dab-seed-title">{t('seedLock')}</div>
              <div className="dab-seed-desc">{!regenerateOnReload ? t('bgSeedLocked') : t('bgSeedUnlocked')}</div>
            </div>
            <button type="button" className={`dab-toggle${!regenerateOnReload ? ' is-on' : ''}`}
              role="switch" aria-checked={!regenerateOnReload}
              onClick={() => setRegenerateOnReload(!regenerateOnReload)}>
              <span className="dab-toggle-knob" />
            </button>
            <button type="button" className="dab-btn" onClick={() => {
              if (paused) { resumeGeneratedBg(); setPaused(false) }
              else { pauseGeneratedBg(); setPaused(true) }
            }}>
              {paused ? <PlayIcon size={13} /> : <PauseIcon size={13} />}{paused ? t('bgResume') : t('bgPause')}
            </button>
            <button type="button" className="dab-btn dab-btn-primary" onClick={() => { regenerateBg(); setPaused(false); setSpinTick(x => x + 1) }}>
              <span key={spinTick} className="dab-spin" style={{ display: 'grid' }}><RefreshIcon size={13} /></span>
              {t('bgRegenerate')}
            </button>
          </div>
        </section>
      )}

      {/* Global wallpaper adjustments */}
      <section className="dab-card dab-card-hover dab-rise" style={{ '--d': 5 } as CSSProperties}>
        <LiveSlider label={t('wpOpacity')} min={0} max={100} step={1} def={Math.round(rWop() * 100)}
          fmt={v => `${v}%`}
          onInput={v => { const op = v / 100; cfg.wallpaperOpacity = op; setWpOpacity(op); saveConfig() }}
          onChange={v => setWop(v / 100)} />
        <LiveSlider label={t('bgBlur')} min={0} max={60} step={1} def={rBl()}
          fmt={v => `${v}px`}
          onInput={v => { cfg.blur = v; setWpBlur(v); saveConfig() }}
          onChange={v => setBl(v)} />
        <p className="dab-hint" style={{ marginTop: 12 }}>{t('bgHint')}</p>
      </section>

      <input ref={fileRef} type="file" accept="image/*,video/*" style={{ display: 'none' }} onChange={e => {
        const f = e.target.files?.[0]; if (!f) return
        void onFileSelect(f); e.target.value = ''
      }} />

      {/* Background editor modal (image/video + fit mode only). For videos
          the reference is the captured frame snapshot — same pixels as the
          playing video, so the committed framing maps 1:1 onto the layer. */}
      {!sourceBusy && editorOpen && storeUrl && isStatic && mode === 'fit' ? (
        <BgEditor url={storeUrl} t={t} onClose={() => setEditorOpen(false)}
          onCommit={(z, x, y, iw, ih) => {
            const st = { zoom: z, x, y, iw, ih }
            if (backgroundType === 'video') cfg.videoBgState = st
            else rememberBgState(st)
            applyWp(); saveConfig(); setEditorOpen(false)
          }} />
      ) : null}
    </>
  )
}
