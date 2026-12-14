import { useEffect, useState } from 'react'
import { useI18n } from '../hooks/useI18n'
import { formatCooldown, formatTriggerPortuguese } from '../monitoring-format'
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
.mv-mon-list {
  overflow: hidden;
}
.mv-mon-list-paused {
  background: rgb(var(--bg-card) / 0.25);
}
.mv-mon-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.75rem 1rem;
  transition: background-color 150ms ease;
}
.mv-mon-row + .mv-mon-row {
  border-top: 1px solid rgb(var(--border) / 0.2);
}
.mv-mon-row:hover {
  background: rgb(var(--bg-input) / 0.25);
}
.mv-mon-tab {
  position: relative;
  padding: 0.25rem 0;
}
.mv-mon-tab-bar {
  position: absolute;
  left: 0;
  right: 0;
  bottom: -1px;
  height: 2px;
  border-radius: 9999px;
  background-color: rgb(var(--text-primary));
}
@container (min-width: 520px) {
  .mv-mon-row {
    flex-wrap: nowrap;
  }
}
`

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

  const renderRow = (m: MonitorInfo, isPaused: boolean) => {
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
        className="mv-mon-row"
      >
        <div className="flex items-center gap-3 min-w-0 flex-1">
          <span
            aria-hidden="true"
            className="rounded-full shrink-0"
            style={
              isPaused
                ? {
                    width: '7px',
                    height: '7px',
                    border: '1.5px solid rgb(var(--text-muted) / 0.55)',
                    backgroundColor: 'transparent'
                  }
                : {
                    width: '7px',
                    height: '7px',
                    backgroundColor: 'rgb(var(--success))'
                  }
            }
          />

          <div className="min-w-0 flex-1">
            <p className={`text-sm font-medium truncate ${isPaused ? 'text-text-muted' : 'text-text'}`}>
              {cleanTitle}
            </p>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 mt-0.5 text-xs text-text-muted tabular-nums">
              {triggerText && <span className="truncate">{triggerText}</span>}

              {cameraLabel && (
                <span className="inline-flex items-center gap-1.5 min-w-0">
                  {matchedCamera && (
                    <span
                      aria-hidden="true"
                      className="rounded-full shrink-0"
                      style={{
                        width: '5px',
                        height: '5px',
                        backgroundColor: matchedCamera.online
                          ? 'rgb(var(--success))'
                          : 'rgb(var(--text-muted) / 0.45)'
                      }}
                    />
                  )}
                  <span className="truncate">{cameraLabel}</span>
                </span>
              )}

              {m.cooldownSec ? <span>{formatCooldown(m.cooldownSec)}</span> : null}

              {m.schedule?.start && m.schedule?.end ? (
                <span>{`${m.schedule.start}-${m.schedule.end}`}</span>
              ) : null}

              {actionCount > 0 ? (
                <span>
                  {t(actionCount === 1 ? 'monitoring.actionsCountOne' : 'monitoring.actionsCountOther', {
                    count: actionCount
                  })}
                </span>
              ) : null}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0 ml-auto">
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
                  color: 'rgb(var(--error))'
                }}
                className="text-xs font-medium px-2.5 py-1 rounded-md transition-colors cursor-pointer"
              >
                {t('common.confirm')}
              </button>
              <button
                type="button"
                onClick={() => setConfirmingDeleteId(null)}
                className="text-xs font-medium px-2 py-1 rounded-md text-text-muted hover:text-text hover:bg-input transition-colors cursor-pointer"
              >
                {t('common.cancel')}
              </button>
            </div>
          ) : (
            <>
              <button
                type="button"
                onClick={() => void onTogglePause(m, !isPaused)}
                style={isPaused ? { color: 'rgb(var(--success))' } : undefined}
                className={`text-xs font-medium px-2.5 py-1 rounded-md hover:bg-input transition-colors cursor-pointer ${
                  isPaused ? '' : 'text-text-muted hover:text-text'
                }`}
              >
                {isPaused ? t('monitoring.resume') : t('common.pause')}
              </button>

              <button
                type="button"
                onClick={() => onEdit(m)}
                className="text-xs font-medium text-text-muted hover:text-text px-2.5 py-1 rounded-md hover:bg-input transition-colors cursor-pointer"
              >
                {t('common.edit')}
              </button>

              <button
                type="button"
                onClick={() => setConfirmingDeleteId(m.id)}
                title={t('monitoring.deleteMonitor')}
                aria-label={t('monitoring.deleteMonitorName', { name: cleanTitle })}
                className="p-1.5 rounded-md text-text-muted hover:text-text hover:bg-input transition-colors cursor-pointer"
              >
                <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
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

      {/* Clean Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
        <div className="flex flex-wrap items-baseline gap-2.5 min-w-0">
          <h3 className="text-sm font-semibold text-text tracking-tight">
            {activeMonitors.length > 0 ? t('monitoring.sectionActive') : t('monitoring.sectionIdle')}
          </h3>

          {monitors.length > 0 && (
            <div className="flex items-center gap-2.5 text-xs text-text-muted tabular-nums">
              {activeMonitors.length > 0 && (
                <span>
                  {t(activeMonitors.length === 1 ? 'monitoring.activeCountOne' : 'monitoring.activeCountOther', {
                    count: activeMonitors.length
                  })}
                </span>
              )}
              {pausedMonitors.length > 0 && (
                <span>
                  {t(pausedMonitors.length === 1 ? 'monitoring.pausedCountOne' : 'monitoring.pausedCountOther', {
                    count: pausedMonitors.length
                  })}
                </span>
              )}
            </div>
          )}
        </div>

        {monitors.length > 0 && (
          <div className="flex flex-wrap items-center gap-3 shrink-0">
            {showFilterTabs && (
              <div
                role="tablist"
                aria-label={t('monitoring.sectionIdle')}
                className="flex items-center gap-3 border-b border-border/25"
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
                      className={`mv-mon-tab text-xs transition-colors flex items-center gap-1 cursor-pointer tabular-nums ${
                        selected ? 'text-text font-medium' : 'text-text-muted hover:text-text'
                      }`}
                    >
                      <span>{tab.label}</span>
                      <span className="text-[11px] text-text-muted">{tab.count}</span>
                      {selected && <span aria-hidden="true" className="mv-mon-tab-bar" />}
                    </button>
                  )
                })}
              </div>
            )}

            {onTogglePauseAll && (filter === 'all' || filter === 'active') && activeMonitors.length >= 2 && (
              <button
                type="button"
                onClick={() => void onTogglePauseAll(activeMonitors, true)}
                className="text-xs font-medium text-text-muted hover:text-text px-2 py-1 rounded-md hover:bg-input transition-colors cursor-pointer"
              >
                {t('monitoring.pauseAll')}
              </button>
            )}

            {onTogglePauseAll &&
              (filter === 'paused' || (filter === 'all' && activeMonitors.length === 0)) &&
              pausedMonitors.length >= 2 && (
                <button
                  type="button"
                  onClick={() => void onTogglePauseAll(pausedMonitors, false)}
                  style={{ color: 'rgb(var(--success))' }}
                  className="text-xs font-medium px-2 py-1 rounded-md hover:bg-input transition-colors cursor-pointer"
                >
                  {t('monitoring.resumeAll')}
                </button>
              )}

            <button
              type="button"
              onClick={onAddMonitor}
              className="text-xs font-medium text-text px-2.5 py-1.5 rounded-lg bg-input/70 hover:bg-input border border-border/40 transition-colors inline-flex items-center gap-1.5 shrink-0 cursor-pointer"
            >
              <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
                <path d="M12 5v14M5 12h14" />
              </svg>
              <span>{t('monitoring.addMonitor')}</span>
            </button>
          </div>
        )}
      </div>

      {/* Empty State vs Clean Hairline List */}
      {monitors.length === 0 ? (
        <div className="rounded-xl border border-border/30 bg-card/30 px-5 py-4 flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0">
            <p className="text-sm font-medium text-text">{t('monitoring.emptyConfig')}</p>
            <p className="text-xs text-text-muted mt-0.5 max-w-xl leading-relaxed">
              {t('monitoring.emptyConfigHint')}
            </p>
          </div>

          <button
            type="button"
            onClick={onAddMonitor}
            className="text-xs font-medium text-text px-3 py-1.5 rounded-lg bg-input/70 hover:bg-input border border-border/40 transition-colors inline-flex items-center gap-1.5 shrink-0 cursor-pointer"
          >
            <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
              <path d="M12 5v14M5 12h14" />
            </svg>
            <span>{t('monitoring.addMonitor')}</span>
          </button>
        </div>
      ) : (
        <div className="space-y-4">
          {(filter === 'all' || filter === 'active') &&
            (activeMonitors.length > 0 ? (
              <div className="mv-mon-list rounded-xl border border-border/30 bg-card/50">
                {activeMonitors.map((m) => renderRow(m, false))}
              </div>
            ) : filter === 'active' ? (
              <div className="rounded-xl border border-border/30 bg-card/30 px-4 py-5 text-center text-xs text-text-muted">
                {t('monitoring.emptyActiveFilter')}
              </div>
            ) : null)}

          {(filter === 'all' || filter === 'paused') &&
            (pausedMonitors.length > 0 ? (
              <div className="space-y-2">
                <h4 className="text-xs font-medium text-text-muted">
                  {t('monitoring.pausedHeader', { count: pausedMonitors.length })}
                </h4>
                <div className="mv-mon-list mv-mon-list-paused rounded-xl border border-border/25">
                  {pausedMonitors.map((m) => renderRow(m, true))}
                </div>
              </div>
            ) : filter === 'paused' ? (
              <div className="rounded-xl border border-border/30 bg-card/30 px-4 py-5 text-center text-xs text-text-muted">
                {t('monitoring.emptyPausedFilter')}
              </div>
            ) : null)}
        </div>
      )}
    </section>
  )
}

export default MonitoringSection
