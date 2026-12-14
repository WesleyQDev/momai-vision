import { useEffect, useState } from 'react'
import { useI18n } from '../hooks/useI18n'
import { formatCooldown, formatTriggerPortuguese, type MonitorTriggerInfo } from '../monitoring-format'
import type { CameraInfo, MonitorInfo } from '../vision/camera-helpers'

export type MonitorStatusFilter = 'all' | 'active' | 'paused'

export interface MonitoringSectionProps {
  monitors: MonitorInfo[]
  cameras: CameraInfo[]
  onTogglePause: (monitor: MonitorInfo, paused: boolean) => Promise<void> | void
  onTogglePauseAll?: (targetMonitors: MonitorInfo[], paused: boolean) => Promise<void> | void
  onEdit: (monitor: MonitorInfo) => void
  onRemove: (monitor: MonitorInfo) => Promise<void> | void
  onAddMonitor: () => void
  resolveCameraLabel: (monitor: MonitorInfo) => string | null
}

const SECTION_CSS = `
.mv-mon-section {
  container-type: inline-size;
}
.mv-mon-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 0.625rem;
}
.mv-mon-card {
  position: relative;
  overflow: hidden;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
}
.mv-mon-card-active {
  background: rgb(var(--bg-card));
  border: 1px solid rgb(var(--border) / 0.55);
}
.mv-mon-card-active:hover {
  border-color: rgb(var(--border));
}
.mv-mon-card-paused {
  background: rgb(var(--bg-input) / 0.35);
  border: 1px dashed rgb(var(--border) / 0.55);
}
.mv-mon-card-paused:hover {
  border-color: rgb(var(--border) / 0.85);
}
.mv-mon-rail {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 3px;
}
@container (min-width: 520px) {
  .mv-mon-card {
    flex-wrap: nowrap;
  }
}
@container (min-width: 820px) {
  .mv-mon-grid.mv-mon-grid-multi {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
`

function TriggerCategoryIcon({ trigger }: { trigger?: MonitorTriggerInfo }): JSX.Element {
  const type = trigger?.type || 'motion'
  const className = trigger?.className || ''

  if (type === 'person' || (type === 'object' && className === 'person')) {
    return (
      <svg className="w-3 h-3 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
        <circle cx="12" cy="7" r="4" />
      </svg>
    )
  }

  if (type === 'presence' || type === 'absence') {
    return (
      <svg className="w-3 h-3 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3 7V5a2 2 0 0 1 2-2h2" />
        <path d="M17 3h2a2 2 0 0 1 2 2v2" />
        <path d="M21 17v2a2 2 0 0 1-2 2h-2" />
        <path d="M7 21H5a2 2 0 0 1-2-2v-2" />
        <circle cx="12" cy="12" r="3" />
      </svg>
    )
  }

  if (type === 'object' || type === 'animal') {
    return (
      <svg className="w-3 h-3 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" />
      </svg>
    )
  }

  return (
    <svg className="w-3 h-3 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />
    </svg>
  )
}

export function MonitoringSection({
  monitors,
  cameras,
  onTogglePause,
  onTogglePauseAll,
  onEdit,
  onRemove,
  onAddMonitor,
  resolveCameraLabel
}: MonitoringSectionProps): JSX.Element {
  const { t } = useI18n()
  const [filter, setFilter] = useState<MonitorStatusFilter>('all')
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null)

  const activeMonitors = monitors.filter((m) => !m.paused)
  const pausedMonitors = monitors.filter((m) => m.paused)

  useEffect(() => {
    if (!confirmingDeleteId) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setConfirmingDeleteId(null)
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [confirmingDeleteId])

  useEffect(() => {
    if (confirmingDeleteId && !monitors.some((m) => m.id === confirmingDeleteId)) {
      setConfirmingDeleteId(null)
    }
  }, [monitors, confirmingDeleteId])

  const showFilterTabs = monitors.length > 1 || pausedMonitors.length > 0

  const renderCard = (m: MonitorInfo, isPaused: boolean) => {
    const cameraLabel = resolveCameraLabel(m)
    const rawTitle = m.label || cameraLabel || t('monitoring.defaultName')
    const cleanTitle = rawTitle.replace(/^⚡\s*/, '').trim() || cameraLabel || t('monitoring.defaultName')
    const primaryTrigger = m.triggers?.[0]
    const triggerText = primaryTrigger ? formatTriggerPortuguese(primaryTrigger, t) : ''
    const matchedCamera = cameras.find(
      (c) => c.id === m.cameraId || (cameraLabel ? c.name === cameraLabel : false)
    )
    const actionCount = Array.isArray(m.actions) ? m.actions.length : 0
    const isConfirmingDelete = confirmingDeleteId === m.id

    return (
      <article
        key={m.id}
        data-monitor-id={m.id}
        data-monitor-state={isPaused ? 'paused' : 'active'}
        className={`mv-mon-card rounded-xl pl-4 pr-4 py-3 transition-colors ${
          isPaused ? 'mv-mon-card-paused' : 'mv-mon-card-active'
        }`}
      >
        <span
          aria-hidden="true"
          className="mv-mon-rail"
          style={{
            backgroundColor: isPaused ? 'rgb(var(--border))' : 'rgb(var(--success))'
          }}
        />

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 min-w-0">
            <p className={`text-sm truncate ${isPaused ? 'font-medium text-text-muted' : 'font-semibold text-text'}`}>
              {cleanTitle}
            </p>
            {m.isAutomation && (
              <span
                title={t('monitoring.automationBadge')}
                aria-label={t('monitoring.automationBadge')}
                style={{
                  backgroundColor: 'rgb(var(--accent) / 0.14)',
                  borderColor: 'rgb(var(--accent) / 0.3)',
                  color: 'rgb(var(--accent))'
                }}
                className="inline-flex items-center justify-center w-5 h-5 rounded-md border shrink-0"
              >
                <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
                </svg>
              </span>
            )}
            <span
              style={
                isPaused
                  ? undefined
                  : {
                      backgroundColor: 'rgb(var(--success) / 0.12)',
                      borderColor: 'rgb(var(--success) / 0.3)',
                      color: 'rgb(var(--success))'
                    }
              }
              className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium border shrink-0 ${
                isPaused ? 'bg-input border-border/50 text-text-muted' : ''
              }`}
            >
              {isPaused ? (
                <svg className="w-2.5 h-2.5 shrink-0" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <rect x="6" y="4" width="4" height="16" rx="1" />
                  <rect x="14" y="4" width="4" height="16" rx="1" />
                </svg>
              ) : (
                <span
                  className="w-1.5 h-1.5 rounded-full shrink-0"
                  style={{ backgroundColor: 'rgb(var(--success))' }}
                />
              )}
              <span>{isPaused ? t('monitoring.paused') : t('monitoring.active')}</span>
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 mt-2">
            {triggerText && (
              <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-input/70 border border-border/40 text-[11px] text-text font-medium max-w-full">
                <TriggerCategoryIcon trigger={primaryTrigger} />
                <span className="truncate">{triggerText}</span>
              </span>
            )}

            {cameraLabel && (
              <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-input/50 border border-border/30 text-[11px] text-text-muted max-w-full">
                <svg className="w-3 h-3 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                  <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                  <circle cx="12" cy="13" r="3" />
                </svg>
                <span className="truncate">{cameraLabel}</span>
                {matchedCamera && (
                  <span
                    className="w-1.5 h-1.5 rounded-full shrink-0"
                    style={{
                      backgroundColor: matchedCamera.online
                        ? 'rgb(var(--success))'
                        : 'rgb(var(--text-muted) / 0.45)'
                    }}
                  />
                )}
              </span>
            )}

            {m.cooldownSec ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-input/50 border border-border/30 text-[11px] text-text-muted tabular-nums">
                <svg className="w-3 h-3 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                  <circle cx="12" cy="12" r="10" />
                  <polyline points="12 6 12 12 16 14" />
                </svg>
                <span>{formatCooldown(m.cooldownSec)}</span>
              </span>
            ) : null}

            {m.schedule?.start && m.schedule?.end ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-input/50 border border-border/30 text-[11px] text-text-muted tabular-nums">
                <span>{`${m.schedule.start}-${m.schedule.end}`}</span>
              </span>
            ) : null}

            {actionCount > 0 ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-input/50 border border-border/30 text-[11px] text-text-muted tabular-nums">
                <svg className="w-3 h-3 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                  <polyline points="9 18 15 12 9 6" />
                </svg>
                <span>
                  {t(actionCount === 1 ? 'monitoring.actionsCountOne' : 'monitoring.actionsCountOther', {
                    count: actionCount
                  })}
                </span>
              </span>
            ) : null}
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0 ml-auto">
          {isConfirmingDelete ? (
            <div className="flex items-center gap-1.5">
              <span className="text-[11px] font-medium text-text-muted px-1">
                {t('monitoring.confirmDeleteShort')}
              </span>
              <button
                type="button"
                onClick={() => {
                  setConfirmingDeleteId(null)
                  void onRemove(m)
                }}
                style={{
                  backgroundColor: 'rgb(var(--error) / 0.14)',
                  borderColor: 'rgb(var(--error) / 0.4)',
                  color: 'rgb(var(--error))'
                }}
                className="text-xs font-semibold px-2.5 py-1.5 rounded-lg border transition-colors cursor-pointer"
              >
                {t('common.confirm')}
              </button>
              <button
                type="button"
                onClick={() => setConfirmingDeleteId(null)}
                className="text-xs font-medium px-2.5 py-1.5 rounded-lg bg-input hover:bg-card border border-border/40 text-text-muted hover:text-text transition-colors cursor-pointer"
              >
                {t('common.cancel')}
              </button>
            </div>
          ) : (
            <>
              <button
                type="button"
                onClick={() => void onTogglePause(m, !isPaused)}
                style={
                  isPaused
                    ? {
                        backgroundColor: 'rgb(var(--success) / 0.12)',
                        borderColor: 'rgb(var(--success) / 0.35)',
                        color: 'rgb(var(--success))'
                      }
                    : undefined
                }
                className={`inline-flex items-center gap-1.5 text-xs font-medium px-2.5 py-1.5 rounded-lg border transition-colors cursor-pointer ${
                  isPaused
                    ? ''
                    : 'text-text-muted hover:text-text bg-input hover:bg-card border-border/40'
                }`}
              >
                {isPaused ? (
                  <svg className="w-3 h-3 shrink-0" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <polygon points="6 4 20 12 6 20 6 4" />
                  </svg>
                ) : (
                  <svg className="w-3 h-3 shrink-0" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <rect x="6" y="4" width="4" height="16" rx="1" />
                    <rect x="14" y="4" width="4" height="16" rx="1" />
                  </svg>
                )}
                <span>{isPaused ? t('monitoring.resume') : t('common.pause')}</span>
              </button>

              <button
                type="button"
                onClick={() => onEdit(m)}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-text-muted hover:text-text px-2.5 py-1.5 rounded-lg bg-input hover:bg-card border border-border/40 transition-colors cursor-pointer"
              >
                <svg className="w-3 h-3 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M12 20h9" />
                  <path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4Z" />
                </svg>
                <span>{t('common.edit')}</span>
              </button>

              <button
                type="button"
                onClick={() => setConfirmingDeleteId(m.id)}
                title={t('monitoring.deleteMonitor')}
                aria-label={t('monitoring.deleteMonitorName', { name: cleanTitle })}
                className="p-1.5 rounded-lg text-text-muted hover:text-text hover:bg-input border border-transparent hover:border-border/40 transition-colors cursor-pointer"
              >
                <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                  <path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                </svg>
              </button>
            </>
          )}
        </div>
      </article>
    )
  }

  return (
    <section className="mv-mon-section mt-6">
      <style>{SECTION_CSS}</style>

      {/* Top Watchdesk Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 mb-3.5">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <h3 className="text-sm font-semibold text-text tracking-tight">
            {activeMonitors.length > 0 ? t('monitoring.sectionActive') : t('monitoring.sectionIdle')}
          </h3>

          {monitors.length > 0 && activeMonitors.length > 0 && (
            <span
              style={{
                backgroundColor: 'rgb(var(--success) / 0.12)',
                borderColor: 'rgb(var(--success) / 0.3)',
                color: 'rgb(var(--success))'
              }}
              className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium border tabular-nums"
            >
              <span
                className="w-1.5 h-1.5 rounded-full animate-pulse shrink-0"
                style={{ backgroundColor: 'rgb(var(--success))' }}
              />
              <span>
                {t(activeMonitors.length === 1 ? 'monitoring.activeCountOne' : 'monitoring.activeCountOther', {
                  count: activeMonitors.length
                })}
              </span>
            </span>
          )}

          {monitors.length > 0 && pausedMonitors.length > 0 && (
            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-input border border-border/50 text-text-muted tabular-nums">
              <svg className="w-2.5 h-2.5 shrink-0" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <rect x="6" y="4" width="4" height="16" rx="1" />
                <rect x="14" y="4" width="4" height="16" rx="1" />
              </svg>
              <span>
                {t(pausedMonitors.length === 1 ? 'monitoring.pausedCountOne' : 'monitoring.pausedCountOther', {
                  count: pausedMonitors.length
                })}
              </span>
            </span>
          )}
        </div>

        {monitors.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {showFilterTabs && (
              <div
                role="tablist"
                aria-label={t('monitoring.sectionIdle')}
                className="inline-flex items-center p-0.5 rounded-lg bg-input border border-border/40 gap-0.5"
              >
                {(
                  [
                    { key: 'all', label: t('monitoring.filterAll'), count: monitors.length },
                    { key: 'active', label: t('monitoring.filterActive'), count: activeMonitors.length },
                    { key: 'paused', label: t('monitoring.filterPaused'), count: pausedMonitors.length }
                  ] as const
                ).map((tab) => {
                  const selected = filter === tab.key
                  return (
                    <button
                      key={tab.key}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      onClick={() => setFilter(tab.key)}
                      className={`px-2.5 py-1 rounded-md text-[11px] transition-colors flex items-center gap-1.5 cursor-pointer tabular-nums ${
                        selected
                          ? 'bg-card text-text font-semibold border border-border/40 shadow-sm'
                          : 'text-text-muted hover:text-text font-medium border border-transparent'
                      }`}
                    >
                      <span>{tab.label}</span>
                      <span className="text-[10px] opacity-75">{tab.count}</span>
                    </button>
                  )
                })}
              </div>
            )}

            {onTogglePauseAll && (filter === 'all' || filter === 'active') && activeMonitors.length >= 2 && (
              <button
                type="button"
                onClick={() => void onTogglePauseAll(activeMonitors, true)}
                className="text-xs font-medium text-text-muted hover:text-text px-2.5 py-1.5 rounded-lg bg-input hover:bg-card border border-border/40 transition-colors inline-flex items-center gap-1.5 cursor-pointer"
              >
                <svg className="w-3 h-3 shrink-0" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <rect x="6" y="4" width="4" height="16" rx="1" />
                  <rect x="14" y="4" width="4" height="16" rx="1" />
                </svg>
                <span>{t('monitoring.pauseAll')}</span>
              </button>
            )}

            {onTogglePauseAll &&
              (filter === 'paused' || (filter === 'all' && activeMonitors.length === 0)) &&
              pausedMonitors.length >= 2 && (
                <button
                  type="button"
                  onClick={() => void onTogglePauseAll(pausedMonitors, false)}
                  style={{
                    backgroundColor: 'rgb(var(--success) / 0.12)',
                    borderColor: 'rgb(var(--success) / 0.35)',
                    color: 'rgb(var(--success))'
                  }}
                  className="text-xs font-medium px-2.5 py-1.5 rounded-lg border transition-colors inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <svg className="w-3 h-3 shrink-0" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <polygon points="6 4 20 12 6 20 6 4" />
                  </svg>
                  <span>{t('monitoring.resumeAll')}</span>
                </button>
              )}

            <button
              type="button"
              onClick={onAddMonitor}
              className="text-xs font-medium text-text px-3 py-1.5 rounded-lg bg-input hover:bg-card border border-border/50 transition-colors inline-flex items-center gap-1.5 shrink-0 cursor-pointer"
            >
              <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
                <path d="M12 5v14M5 12h14" />
              </svg>
              <span>{t('monitoring.addMonitor')}</span>
            </button>
          </div>
        )}
      </div>

      {/* Empty State vs Rules Grid */}
      {monitors.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border/50 bg-card/60 px-5 py-5 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3.5 min-w-0">
            <span className="w-10 h-10 rounded-lg bg-input border border-border/40 text-text-muted flex items-center justify-center shrink-0">
              <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" />
                <circle cx="12" cy="12" r="3" />
              </svg>
            </span>
            <div className="min-w-0">
              <p className="text-sm font-medium text-text">{t('monitoring.emptyConfig')}</p>
              <p className="text-xs text-text-muted mt-0.5 max-w-xl leading-relaxed">
                {t('monitoring.emptyConfigHint')}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onAddMonitor}
            className="text-xs font-semibold bg-text text-bg hover:opacity-90 px-3.5 py-2 rounded-lg transition-opacity inline-flex items-center gap-1.5 shrink-0 cursor-pointer shadow-sm"
          >
            <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
              <path d="M12 5v14M5 12h14" />
            </svg>
            <span>{t('monitoring.addMonitor')}</span>
          </button>
        </div>
      ) : (
        <div className="space-y-4">
          {(filter === 'all' || filter === 'active') &&
            (activeMonitors.length > 0 ? (
              <div className="space-y-2">
                {filter === 'all' && pausedMonitors.length > 0 && (
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] font-semibold text-text-muted shrink-0">
                      {t('monitoring.activeSectionLabel', { count: activeMonitors.length })}
                    </span>
                    <span className="h-px flex-1 bg-border/30" aria-hidden="true" />
                  </div>
                )}
                <div className={`mv-mon-grid ${activeMonitors.length >= 2 ? 'mv-mon-grid-multi' : ''}`}>
                  {activeMonitors.map((m) => renderCard(m, false))}
                </div>
              </div>
            ) : filter === 'active' ? (
              <div className="rounded-xl border border-dashed border-border/40 bg-card/40 px-4 py-6 text-center text-xs text-text-muted">
                {t('monitoring.emptyActiveFilter')}
              </div>
            ) : null)}

          {(filter === 'all' || filter === 'paused') &&
            (pausedMonitors.length > 0 ? (
              <div className="space-y-2">
                <div className="flex items-center gap-2">
                  <h4 className="text-[11px] font-semibold text-text-muted shrink-0">
                    {t('monitoring.pausedHeader', { count: pausedMonitors.length })}
                  </h4>
                  <span className="h-px flex-1 bg-border/30" aria-hidden="true" />
                </div>
                <div className={`mv-mon-grid ${pausedMonitors.length >= 2 ? 'mv-mon-grid-multi' : ''}`}>
                  {pausedMonitors.map((m) => renderCard(m, true))}
                </div>
              </div>
            ) : filter === 'paused' ? (
              <div className="rounded-xl border border-dashed border-border/40 bg-card/40 px-4 py-6 text-center text-xs text-text-muted">
                {t('monitoring.emptyPausedFilter')}
              </div>
            ) : null)}
        </div>
      )}
    </section>
  )
}

export default MonitoringSection
