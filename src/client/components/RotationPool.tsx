import { useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { MAX_ROTATION_ITEMS, type ItemOptions } from '../../shared/rotation'
import { cfg } from '../state'
import type { BgMode, RotationConfig, ThemeSectionProps } from '../types'
import { BatchField, BG_MODES, ROTATION_INTERVALS, ROTATION_MODES } from './BatchField'
import { PhotoIcon, PlusIcon, RefreshIcon, XIcon } from './icons'

function ItemBatch({ t, apply }: { t: ThemeSectionProps['t']; apply: (options: ItemOptions) => void }) {
  const [layout, setLayout] = useState<BgMode | 'inherit' | ''>('')
  const [rotation, setRotation] = useState<'include' | 'exclude' | ''>('')
  const submit = () => {
    const options: ItemOptions = {}
    if (layout) options.bgMode = layout === 'inherit' ? null : layout
    if (rotation) options.excluded = rotation === 'exclude'
    apply(options)
  }
  return (
    <div className="dab-item-batch">
      <div className="dab-batch-fields">
        <BatchField t={t} label="rotLayout" options={[['inherit', 'rotInherit'], ...BG_MODES]}
          value={layout} onChange={setLayout} />
        <BatchField t={t} label="rotInclusion" options={[['include', 'rotInclude'], ['exclude', 'rotManual']]}
          value={rotation} onChange={setRotation} />
      </div>
      <button type="button" className="dab-btn dab-btn-primary" disabled={!layout && !rotation} onClick={submit}>
        {t('batchApply')}
      </button>
    </div>
  )
}

export function RotationPool({ p, rotation, image, notify, busy, setWorking }: {
  p: ThemeSectionProps; rotation: RotationConfig; image: boolean; notify: (msg: string, ok?: boolean) => void
  busy: boolean; setWorking: (working: boolean) => void
}) {
  const { t, setRotation } = p
  const fileRef = useRef<HTMLInputElement>(null)
  const [selected, setSelected] = useState<string[]>([])
  // Indexes shift on removal; never transfer a checkmark to the next image.
  const files = rotation.items.map(item => item.file)
  const checked = files.filter(file => selected.includes(file))
  const allChecked = checked.length === files.length
  const allManual = rotation.items.length > 0 && rotation.items.every(item => item.excluded)
  const update = async (action: () => Promise<boolean>, picking = false) => {
    if (busy) return
    const owner = cfg
    setWorking(true)
    let ok = false
    try { ok = await action() } catch { /* same failure message as a refused action */ }
    if (owner !== cfg) return
    setWorking(false)
    if (picking) notify(t(ok ? 'rotPicked' : 'rotPickFail'), ok)
    else if (!ok) notify(t('rotUpdateFail'), false)
  }

  return (
    <fieldset className="dab-card dab-rise dab-rotation" style={{ '--d': 4 } as CSSProperties}
      disabled={busy} aria-busy={busy} aria-label={t('rotTitle')}>
      <div className="dab-row-head">
        <div className="dab-swatch-title" style={{ marginBottom: 0 }}>{t('rotTitle')}</div>
        <button type="button" className={`dab-toggle${rotation.enabled ? ' is-on' : ''}`}
          role="switch" aria-label={t('rotTitle')} aria-checked={rotation.enabled}
          onClick={() => setRotation({ enabled: !rotation.enabled })}>
          <span className="dab-toggle-knob" />
        </button>
      </div>
      <p className="dab-hint" style={{ marginTop: 8 }}>{t('rotHint')}</p>
      <div className="dab-thumbstrip">
        {rotation.items.map((item, index) => {
          // current is a cadence cursor, not a promise that the tile is shown.
          const current = image && rotation.activeFile === item.file
          const layout = BG_MODES.find(([mode]) => mode === item.bgMode)?.[1]
          const badge = [item.excluded && t('rotManual'), layout && t(layout)].filter(Boolean).join(' · ')
          const label = `${index + 1}${badge ? ` · ${badge}` : ''}`
          return (
            <div key={item.file} className={`dab-thumb${current ? ' is-current' : ''}`}>
              <button type="button" className="dab-thumb-pick" aria-current={current || undefined}
                title={`${t('rotPick')} ${label}`} aria-label={`${t('rotPick')} ${label}`}
                onClick={() => { if (!current) void update(() => p.applyRotationItem(index), true) }}>
                {item.thumb ? <img src={item.thumb} alt="" draggable={false} /> : <PhotoIcon size={15} />}
                {badge && <span className="dab-thumb-note">{badge}</span>}
                <span className="dab-thumb-apply" aria-hidden="true">{t('rotPick')}</span>
              </button>
              <label className="dab-thumb-select">
                <input type="checkbox" checked={checked.includes(item.file)} aria-label={`${t('rotSelect')} ${label}`}
                  onChange={e => setSelected(e.target.checked ? [...checked, item.file] : checked.filter(file => file !== item.file))} />
              </label>
              <button type="button" className="dab-thumb-x" title={t('rotRemove')} aria-label={`${t('rotRemove')} ${index + 1}`}
                onClick={() => void update(() => p.removeRotationItem(index))}>
                <XIcon size={12} />
              </button>
            </div>
          )
        })}
        <button type="button" className="dab-thumb dab-thumb-add" disabled={files.length >= MAX_ROTATION_ITEMS}
          title={t(files.length >= MAX_ROTATION_ITEMS ? 'rotLimit' : 'rotAdd')} aria-label={t('rotAdd')}
          onClick={() => fileRef.current?.click()}>
          <PlusIcon size={16} />
        </button>
      </div>
      {files.length > 0 && <>
        <div className="dab-batch-targets dab-pool-selection">
          <button type="button" className="dab-btn" onClick={() => setSelected(allChecked ? [] : files)}>
            {t(allChecked ? 'rotSelectNone' : 'rotSelectAll')}
          </button>
          <span role="status">{t('rotSelected')} {checked.length} / {files.length}</span>
        </div>
        {checked.length > 0 && <ItemBatch t={t} apply={async options => {
          const ok = await p.setItemOptions(checked, options)
          if (ok) setSelected([])
          notify(t(ok ? 'batchDone' : 'batchFail'), ok)
        }} />}
        {allManual && <p role="status" className="dab-hint">{t('rotAllManual')}</p>}
        <div className="dab-chip-row" style={{ marginTop: 12 }}>
          {ROTATION_MODES.map(([mode, label]) => (
            <button key={mode} type="button" className={`dab-chip${rotation.mode === mode ? ' is-active' : ''}`}
              aria-pressed={rotation.mode === mode} onClick={() => setRotation({ mode })}>{t(label)}</button>
          ))}
          <span className="dab-chip-sep" />
          {ROTATION_INTERVALS.map(([interval, label]) => (
            <button key={interval} type="button" className={`dab-chip${rotation.interval === interval ? ' is-active' : ''}`}
              aria-pressed={rotation.interval === interval} onClick={() => setRotation({ interval })}>{t(label)}</button>
          ))}
          <button type="button" className="dab-btn" disabled={allManual} onClick={() => void update(p.rotateNow)}>
            <RefreshIcon size={13} />{t('rotNow')}
          </button>
        </div>
      </>}
      <input ref={fileRef} type="file" accept="image/*" multiple hidden onChange={e => {
        const images = Array.from(e.target.files ?? [])
        e.target.value = ''
        if (images.length + files.length > MAX_ROTATION_ITEMS) return notify(t('rotLimit'), false)
        if (images.length) void update(() => p.addRotationItems(images))
      }} />
    </fieldset>
  )
}
