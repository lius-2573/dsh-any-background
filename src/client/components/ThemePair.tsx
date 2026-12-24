import { useRef, useState } from 'react'
import type { BatchPatch } from '../../shared/rotation'
import type { PairState, Variant } from '../../shared/themes'
import type { BgMode, RotationConfig, ThemeSectionProps } from '../types'
import { BG_MODES, ROTATION_INTERVALS, ROTATION_MODES, BatchField } from './BatchField'
import { AlertIcon, ClockIcon, DownloadIcon, MoonIcon, PanelIcon, SunIcon, UploadIcon } from './icons'

export type RunTheme = (action: () => Promise<boolean>, failure: string, success?: string) => Promise<boolean>
type Controls = { p: ThemeSectionProps; run: RunTheme }
const SIDES = [
  ['light', 'schemeLight', SunIcon], ['dark', 'schemeDark', MoonIcon],
] as const
const MODES = [
  ...SIDES, ['system', 'scheduleModeSystem', PanelIcon], ['time', 'scheduleModeTime', ClockIcon],
] as const

/** Mode and active side differ while following the system or a clock. */
export function PairBar({ p, pair, run }: Controls & { pair: PairState }) {
  const { t } = p
  return (
    <div className="dab-pair-bar" role="group" aria-label={t('pairMode')}>
      <div className="dab-pair-options">
        {MODES.map(([mode, label, Icon]) => (
          <button key={mode} type="button" className={`dab-chip${pair.mode === mode ? ' is-active' : ''}`}
            data-mode={mode} aria-pressed={pair.mode === mode}
            title={mode === 'time' ? `${pair.dayStart} / ${pair.nightStart} · ${t('pairTimeHint')}` : undefined}
            onClick={() => {
              if (pair.mode !== mode) void run(() => p.setPairMode({ mode }), 'pairModeFail')
            }}>
            <Icon size={13} />{t(label)}
          </button>
        ))}
      </div>
      <span className="dab-pair-active" role="status">{t(pair.active === 'light' ? 'pairEditingLight' : 'pairEditingDark')}</span>
    </div>
  )
}

function PairTimes({ p, pair, run }: Controls & { pair: PairState }) {
  const { t } = p
  const [dayStart, setDay] = useState(pair.dayStart)
  const [nightStart, setNight] = useState(pair.nightStart)
  const valid = dayStart !== nightStart && [dayStart, nightStart].every(value => /^([01]\d|2[0-3]):[0-5]\d$/.test(value))
  const unchanged = pair.mode === 'time' && dayStart === pair.dayStart && nightStart === pair.nightStart
  return (
    <section className="dab-card dab-rise dab-pair-time">
      <div className="dab-swatch-title">{t('pairTime')}</div>
      <div className="dab-batch-fields">
        <label className="dab-batch-field">
          <span><SunIcon size={13} />{t('scheduleDayStart')}</span>
          <input type="time" className="dab-timeinput" value={dayStart} onChange={e => setDay(e.target.value)} />
        </label>
        <label className="dab-batch-field">
          <span><MoonIcon size={13} />{t('scheduleNightStart')}</span>
          <input type="time" className="dab-timeinput" value={nightStart} onChange={e => setNight(e.target.value)} />
        </label>
      </div>
      {!valid && <p className="dab-hint" role="alert">{t('pairTimeInvalid')}</p>}
      <button type="button" className="dab-btn dab-btn-primary" disabled={!valid || unchanged}
        onClick={() => void run(() => p.setPairMode({ mode: 'time', dayStart, nightStart }), 'pairModeFail', 'pairTimeSaved')}>
        <ClockIcon size={14} />{t('pairTimeApply')}
      </button>
    </section>
  )
}

function PairBatch({ p, run }: Controls) {
  const { t } = p
  const [targets, setTargets] = useState<Variant[]>(['light', 'dark'])
  const [layout, setLayout] = useState<BgMode | ''>('')
  const [enabled, setEnabled] = useState<'on' | 'off' | ''>('')
  const [mode, setMode] = useState<RotationConfig['mode'] | ''>('')
  const [interval, setCadence] = useState<RotationConfig['interval'] | ''>('')
  const apply = async () => {
    const patch: BatchPatch = {}
    if (layout) patch.bgMode = layout
    if (enabled) patch.enabled = enabled === 'on'
    if (mode) patch.mode = mode
    if (interval) patch.interval = interval
    if (await run(() => p.applyBatch(targets, patch), 'batchFail', 'batchDone')) {
      setLayout(''); setEnabled(''); setMode(''); setCadence('')
    }
  }
  return (
    <section className="dab-card dab-rise dab-pair-batch">
      <div className="dab-swatch-title">{t('pairBatch')}</div>
      <div className="dab-batch-targets" role="group" aria-label={t('batchTargets')}>
        <span>{t('batchTargets')}</span>
        {SIDES.map(([side, label]) => (
          <label key={side}>
            <input type="checkbox" value={side} checked={targets.includes(side)}
              onChange={e => setTargets(e.target.checked ? [...targets, side] : targets.filter(s => s !== side))} />
            {t(label)}
          </label>
        ))}
      </div>
      <div className="dab-batch-fields">
        <BatchField t={t} label="batchLayout" options={BG_MODES} value={layout} onChange={setLayout} />
        <BatchField t={t} label="rotTitle" options={[['on', 'batchOn'], ['off', 'batchOff']]} value={enabled} onChange={setEnabled} />
        <BatchField t={t} label="batchOrder" options={ROTATION_MODES} value={mode} onChange={setMode} />
        <BatchField t={t} label="batchInterval" options={ROTATION_INTERVALS} value={interval} onChange={setCadence} />
      </div>
      <p className="dab-hint">{t('pairBatchHint')}</p>
      <button type="button" className="dab-btn dab-btn-primary"
        disabled={!targets.length || !(layout || enabled || mode || interval)} onClick={() => void apply()}>
        {t('batchApply')}
      </button>
    </section>
  )
}

function PairMerge({ p, run }: Controls) {
  const { t } = p
  const [files, setFiles] = useState<Partial<Record<Variant, File>>>({})
  const { light, dark } = files
  return (
    <section className="dab-card dab-rise dab-pair-merge">
      <div className="dab-profile-title">{t('pairMerge')}</div>
      <div className="dab-profile-desc">{t('pairMergeHint')}</div>
      <div className="dab-batch-fields">
        {SIDES.map(([side, , Icon]) => {
          const label = t(side === 'light' ? 'pairLightFile' : 'pairDarkFile')
          return (
            <label className="dab-pair-file" key={side} title={files[side]?.name}>
              <span><Icon size={14} />{label}</span>
              <span className="dab-file-name">{files[side]?.name ?? t('pairChoose')}</span>
              <input type="file" accept="application/json,.json" aria-label={label} data-side={side}
                onChange={e => setFiles({ ...files, [side]: e.target.files?.[0] })} />
            </label>
          )
        })}
      </div>
      <p className="dab-replace-hint"><AlertIcon size={14} />{t('pairBackup')}</p>
      <button type="button" className="dab-btn dab-btn-primary" disabled={!light || !dark}
        onClick={() => { if (light && dark) void run(() => p.mergeThemes(light, dark), 'pairMergeFail', 'pairMergeDone') }}>
        {t('pairMergeApply')}
      </button>
    </section>
  )
}

export function ThemeFiles({ p, pair, run }: Controls & { pair: PairState | null }) {
  const { t } = p
  const importRef = useRef<HTMLInputElement>(null)
  return (
    <>
      {pair && <>
        <PairTimes key={`${pair.dayStart}/${pair.nightStart}`} p={p} pair={pair} run={run} />
        <PairBatch p={p} run={run} />
      </>}
      <PairMerge p={p} run={run} />
      <div className="dab-profile-grid">
        <section className="dab-card dab-card-hover dab-rise">
          <div className="dab-profile-ico"><DownloadIcon size={17} /></div>
          <div className="dab-profile-title">{t('exportCardTitle')}</div>
          <div className="dab-profile-desc">{t(pair ? 'pairExportHint' : 'exportCardDesc')}</div>
          <div className="dab-chip-row">
            <button type="button" className="dab-btn dab-btn-primary"
              onClick={() => void run(() => p.exportTheme(), 'exportFail', 'toastExportDone')}>
              <DownloadIcon size={14} />{t(pair ? 'pairExportAll' : 'exportTheme')}
            </button>
            {pair && <button type="button" className="dab-btn"
              onClick={() => void run(() => p.exportTheme(true), 'exportFail', 'toastExportDone')}>
              {t(pair.active === 'light' ? 'pairExportLight' : 'pairExportDark')}
            </button>}
          </div>
        </section>
        <section className="dab-card dab-card-hover dab-rise">
          <div className="dab-profile-ico"><UploadIcon size={17} /></div>
          <div className="dab-profile-title">{t('importCardTitle')}</div>
          <div className="dab-profile-desc">{t('importCardDesc')}</div>
          <p className="dab-replace-hint"><AlertIcon size={14} />{t('importBackup')}</p>
          <button type="button" className="dab-btn" onClick={() => importRef.current?.click()}>
            <UploadIcon size={14} />{t('importTheme')}
          </button>
          <input ref={importRef} type="file" accept="application/json,.json" hidden onChange={e => {
            const file = e.target.files?.[0]
            e.target.value = ''
            if (file) void run(() => p.importTheme(file), 'importFail', 'importDone')
          }} />
        </section>
      </div>
    </>
  )
}
