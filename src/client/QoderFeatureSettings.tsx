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

type FeatureKey = 'webSearchMode' | QoderFeatureToggleKey
type FeatureValueMap = Partial<Pick<QoderClientSettings, FeatureKey>>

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
  const [, setOptimistic] = useState<FeatureValueMap>({})
  const [saving, setSaving] = useState(false)
  const [searchMenuOpen, setSearchMenuOpen] = useState(false)
  const [failed, setFailed] = useState<QoderCredentialCopy | undefined>(undefined)

  const optimisticRef = useRef<FeatureValueMap>({})
  const committedRef = useRef(new Map<FeatureKey, { value: FeatureValueMap[FeatureKey]; baseSnapshot: QoderModelSettingsSnapshot }>())
  const queuedRef = useRef(new Map<FeatureKey, FeatureValueMap[FeatureKey]>())
  const inFlightRef = useRef<{ key: FeatureKey; value: FeatureValueMap[FeatureKey] } | undefined>(undefined)
  const failedKeyRef = useRef<FeatureKey | undefined>(undefined)
  const drainingRef = useRef(false)
  const snapshotRef = useRef(snapshot)
  snapshotRef.current = snapshot
  const mounted = useRef(true)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  // Clear committed optimistic overrides once a newer host snapshot arrives.
  committedRef.current.forEach((entry, key) => {
    if (snapshot !== entry.baseSnapshot && !queuedRef.current.has(key) && inFlightRef.current?.key !== key) {
      committedRef.current.delete(key)
      delete optimisticRef.current[key]
    }
  })

  const canEdit = snapshot.status === 'ready' && snapshot.writable
  const displayValue = <K extends FeatureKey>(key: K): NonNullable<QoderClientSettings[K]> =>
    (optimisticRef.current[key] ?? snapshot.value?.[key] ?? QODER_SETTING_DEFAULTS[key]) as NonNullable<QoderClientSettings[K]>
  const mode = displayValue('webSearchMode')

  const drain = async (): Promise<void> => {
    if (drainingRef.current) return
    drainingRef.current = true
    if (mounted.current) setSaving(true)
    try {
      while (queuedRef.current.size > 0) {
        const entry = queuedRef.current.entries().next()
        if (entry.done) break
        const [key, value] = entry.value
        queuedRef.current.delete(key)
        const baseSnapshot = snapshotRef.current
        inFlightRef.current = { key, value }
        let failureNotice: QoderCredentialCopy | undefined
        try {
          const accepted = await (operations.storeSetting(key, value as never) as Promise<OperationResult<void>>)
          if (!accepted.ok) failureNotice = operationNotice(accepted.error, 'featureSaveFailed')
        } catch {
          failureNotice = 'featureSaveFailed'
        }
        inFlightRef.current = undefined
        if (failureNotice !== undefined) {
          failedKeyRef.current = key
          if (!queuedRef.current.has(key)) {
            delete optimisticRef.current[key]
            if (mounted.current) setOptimistic({ ...optimisticRef.current })
          }
          if (mounted.current) setFailed(failureNotice)
        } else if (!queuedRef.current.has(key)) {
          if (snapshotRef.current !== baseSnapshot) {
            delete optimisticRef.current[key]
          } else {
            committedRef.current.set(key, { value, baseSnapshot })
          }
          if (mounted.current) {
            setOptimistic({ ...optimisticRef.current })
            if (failedKeyRef.current === key) {
              failedKeyRef.current = undefined
              setFailed(undefined)
            }
          }
        }
      }
    } finally {
      drainingRef.current = false
      if (mounted.current) setSaving(false)
    }
  }

  const enqueue = <K extends FeatureKey>(key: K, value: NonNullable<QoderClientSettings[K]>): void => {
    if (!canEdit) return
    const committed = committedRef.current.get(key)
    const baseline = committed !== undefined ? committed.value : (snapshotRef.current.value?.[key] ?? QODER_SETTING_DEFAULTS[key])
    if (inFlightRef.current?.key !== key && value === baseline) {
      queuedRef.current.delete(key)
      if (committed === undefined) {
        delete optimisticRef.current[key]
      } else {
        optimisticRef.current = { ...optimisticRef.current, [key]: committed.value }
      }
      setOptimistic({ ...optimisticRef.current })
      return
    }
    committedRef.current.delete(key)
    optimisticRef.current = { ...optimisticRef.current, [key]: value }
    queuedRef.current.set(key, value)
    setOptimistic({ ...optimisticRef.current })
    if (failedKeyRef.current === key) {
      failedKeyRef.current = undefined
      setFailed(undefined)
    }
    void drain()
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
          open={searchMenuOpen && canEdit}
          onClose={() => { setSearchMenuOpen(false) }}
          items={searchModes.map(([id, label]) => ({ id, label: t(label) }))}
          selectedId={mode}
          onSelect={id => {
            setSearchMenuOpen(false)
            const selected = searchModes.find(([value]) => value === id)?.[0]
            if (selected !== undefined && mode !== selected) enqueue('webSearchMode', selected)
          }}
          align="end"
          portal
          anchor={(
            <button type="button" className={css.searchModeSwitcher}
              aria-haspopup="menu" aria-expanded={searchMenuOpen && canEdit}
              aria-label={t('searchModeLabel')} disabled={!canEdit}
              onClick={() => { if (canEdit) setSearchMenuOpen(!searchMenuOpen) }}>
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
          checked={displayValue(item.key)} disabled={!canEdit}
          onChange={enabled => { enqueue(item.key, enabled) }} />
      </div>
    ))}
    {failed ? <p className={css.error} role="alert">{t(failed)}</p> : null}
  </section>
}
