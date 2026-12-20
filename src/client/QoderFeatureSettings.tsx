import { useLayoutEffect, useRef, useState } from 'react'
import { IconChevronDownOutlineRegular, Menu, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import { QODER_SETTING_DEFAULTS, type QoderClientSettings, type QoderWebSearchMode } from '../dsh/settings-contract.ts'
import type { QoderCredentialInjected, QoderModelSettingsSnapshot } from './credential-operations.ts'
import { operationNotice, type OperationResult } from './operation-result.ts'
import type { QoderCredentialCopy } from './locales.ts'
import css from './QoderCredentialCard.module.css'

export type QoderFeatureToggleKey = {
  [K in keyof QoderClientSettings]-?: NonNullable<QoderClientSettings[K]> extends boolean ? K : never
}[keyof QoderClientSettings]

export const FEATURE_TOGGLES: readonly {
  key: QoderFeatureToggleKey
  label: QoderCredentialCopy
  hint: QoderCredentialCopy
}[] = [
  { key: 'imageSearchEnabled', label: 'imageSearchLabel', hint: 'imageSearchHint' },
  { key: 'imageGenEnabled', label: 'imageGenLabel', hint: 'imageGenHint' },
  { key: 'videoGenEnabled', label: 'videoGenLabel', hint: 'videoGenHint' },
  { key: 'showContextSelect', label: 'contextSelectSettingLabel', hint: 'contextSelectSettingHint' },
]

export function QoderFeatureSettings({ operations, snapshot, t }: Pick<QoderCredentialInjected, 'operations' | 't'> & {
  snapshot: QoderModelSettingsSnapshot
}) {
  const [saving, setSaving] = useState(false)
  const [searchMenuOpen, setSearchMenuOpen] = useState(false)
  const [failed, setFailed] = useState<QoderCredentialCopy>()
  const pending = useRef(false)
  const mounted = useRef(true)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const writable = snapshot.status === 'ready' && snapshot.writable && !saving
  const mode = snapshot.value?.webSearchMode ?? QODER_SETTING_DEFAULTS.webSearchMode
  const save = async (write: () => Promise<OperationResult<void>>) => {
    if (!writable || pending.current) return
    pending.current = true
    setSaving(true)
    setFailed(undefined)
    try {
      const accepted = await write()
      if (mounted.current) setFailed(accepted.ok ? undefined : operationNotice(accepted.error, 'featureSaveFailed'))
    } catch {
      if (mounted.current) setFailed('featureSaveFailed')
    } finally {
      pending.current = false
      if (mounted.current) setSaving(false)
    }
  }
  const searchModes: Array<[QoderWebSearchMode, 'searchModeAuto' | 'searchModeAlways' | 'searchModeDisabled']> = [
    ['auto', 'searchModeAuto'], ['always', 'searchModeAlways'], ['disabled', 'searchModeDisabled'],
  ]
  return <section className={css.featureSection} data-qoder-features aria-label={t('featuresTitle')} aria-busy={saving}>
    <strong className={css.featureSectionTitle}>{t('featuresTitle')}</strong>
    <div className={`${css.featureSetting} ${css.featureToggleRow}`}>
      <span className={css.featureDescription}>
        <span className={css.featureTitle}>{t('searchModeLabel')}</span>
        <span className={css.featureHint}>{t('searchModeHint')}</span>
      </span>
      <div className={css.featureControl}>
        <Menu
          open={searchMenuOpen && writable}
          onClose={() => { setSearchMenuOpen(false) }}
          items={searchModes.map(([id, label]) => ({ id, label: t(label) }))}
          selectedId={mode}
          onSelect={id => {
            setSearchMenuOpen(false)
            const selected = searchModes.find(([value]) => value === id)?.[0]
            if (selected !== undefined && mode !== selected) void save(() => operations.storeSetting('webSearchMode', selected))
          }}
          align="end"
          portal
          anchor={(
            <button type="button" className={css.searchModeSwitcher}
              aria-haspopup="menu" aria-expanded={searchMenuOpen && writable}
              aria-label={t('searchModeLabel')} disabled={!writable}
              onClick={() => { if (writable) setSearchMenuOpen(!searchMenuOpen) }}>
              <span className={css.searchModeSwitcherLabel}>{t(searchModes.find(([value]) => value === mode)![1])}</span>
              <IconChevronDownOutlineRegular className={css.searchModeChevron} size={14} aria-hidden="true" />
            </button>
          )}
        />
      </div>
    </div>
    {FEATURE_TOGGLES.map(item => (
      <div key={item.key} className={`${css.featureSetting} ${css.featureToggleRow}`}>
        <span className={css.featureDescription}>
          <span className={css.featureTitle}>{t(item.label)}</span>
          <span className={css.featureHint}>{t(item.hint)}</span>
        </span>
        <Switch label={t(item.label)} title={t(item.hint)}
          checked={snapshot.value?.[item.key] ?? QODER_SETTING_DEFAULTS[item.key]} disabled={!writable}
          onChange={enabled => { void save(() => operations.storeSetting(item.key, enabled)) }} />
      </div>
    ))}
    {failed ? <p className={css.error} role="alert">{t(failed)}</p> : null}
  </section>
}
