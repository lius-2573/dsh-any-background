import type { BgMode, RotationConfig, ThemeSectionProps } from '../types'

type Options<V extends string> = ReadonlyArray<readonly [V, string]>

/** Keep the batch menus and the single-theme chips in the same order. */
export const BG_MODES = [
  ['fit', 'bgModeFit'], ['fill', 'bgModeFill'], ['stretch', 'bgModeStretch'],
  ['tile', 'bgModeTile'], ['center', 'bgModeCenter'],
] as const satisfies Options<BgMode>
export const ROTATION_MODES = [
  ['shuffle', 'rotShuffle'], ['order', 'rotOrder'],
] as const satisfies Options<RotationConfig['mode']>
export const ROTATION_INTERVALS = [
  ['reload', 'rotReload'], ['halfHourly', 'rotHalfHourly'], ['hourly', 'rotHourly'], ['daily', 'rotDaily'], ['weekly', 'rotWeekly'],
] as const satisfies Options<RotationConfig['interval']>

/** Empty means don't write this field, distinct from off or clear override. */
export function BatchField<V extends string>({ t, label, options, value, onChange }: {
  t: ThemeSectionProps['t']; label: string; options: Options<V>
  value: V | ''; onChange: (value: V | '') => void
}) {
  return (
    <label className="dab-batch-field">
      <span>{t(label)}</span>
      <select className="dab-select" value={value} onChange={e => onChange(e.currentTarget.value as V | '')}>
        <option value="">{t('batchKeep')}</option>
        {options.map(([key, text]) => <option key={key} value={key}>{t(text)}</option>)}
      </select>
    </label>
  )
}
