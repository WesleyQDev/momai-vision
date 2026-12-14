import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import MonitoringSection from './MonitoringSection'
import type { CameraInfo, MonitorInfo } from '../vision/camera-helpers'

const CAMERAS: CameraInfo[] = [
  { id: 'webcam:a', name: 'Entrada', source: 'webcam', online: true, monitors: 1 },
  { id: 'ip:rtsp://10.0.0.5:554/stream', name: 'Garagem', source: 'ip', online: false, monitors: 1 }
]

const ACTIVE_MONITOR: MonitorInfo = {
  id: 'auto-1',
  cameraId: 'webcam:a',
  cameraName: 'Entrada',
  label: '⚡ Alerta Portão',
  triggers: [{ type: 'object', className: 'person', present: true }],
  cooldownSec: 60,
  paused: false,
  isAutomation: true,
  actions: [{ target: 'whatsapp', tool: 'send_message', args: {} }]
}

const ACTIVE_MONITOR_2: MonitorInfo = {
  id: 'mon-2',
  cameraId: 'webcam:a',
  cameraName: 'Entrada',
  label: 'Movimento Sala',
  triggers: [{ type: 'motion', sensitivity: 'high' }],
  cooldownSec: 300,
  paused: false
}

const PAUSED_MONITOR: MonitorInfo = {
  id: 'mon-3',
  cameraId: 'ip:rtsp://10.0.0.5:554/stream',
  cameraName: 'Garagem',
  label: 'Garagem Noite',
  triggers: [{ type: 'object', className: 'car', present: true }],
  cooldownSec: 120,
  paused: true
}

const PAUSED_MONITOR_2: MonitorInfo = {
  id: 'mon-4',
  cameraId: 'ip:rtsp://10.0.0.5:554/stream',
  cameraName: 'Garagem',
  label: 'Portão Lateral',
  triggers: [{ type: 'presence', className: 'person', event: 'entered', windowSec: 10 }],
  cooldownSec: 60,
  paused: true
}

beforeEach(() => {
  cleanup()
})

afterEach(() => {
  cleanup()
})

describe('MonitoringSection', () => {
  it('renders active and paused monitors with structured rule details and clean titles', () => {
    const { container } = render(
      <MonitoringSection
        monitors={[ACTIVE_MONITOR, PAUSED_MONITOR]}
        cameras={CAMERAS}
        onTogglePause={vi.fn()}
        onTogglePauseAll={vi.fn()}
        onEdit={vi.fn()}
        onRemove={vi.fn()}
        onAddMonitor={vi.fn()}
        resolveCameraLabel={(m) => m.cameraName || null}
      />
    )

    // Clean title strips raw ⚡ prefix and displays structured metadata chips
    expect(screen.getByText('Alerta Portão')).toBeTruthy()
    expect(screen.queryByText('⚡ Alerta Portão')).toBeNull()
    expect(screen.getByText('Garagem Noite')).toBeTruthy()

    expect(screen.getByText('Pessoas (Detectar presença)')).toBeTruthy()
    expect(screen.getByText('Objeto: carro (Presente)')).toBeTruthy()
    expect(screen.getByText('1 min')).toBeTruthy()
    expect(screen.getByText('2 min')).toBeTruthy()
    expect(screen.getByText('1 ação')).toBeTruthy()

    const activeCard = container.querySelector('[data-monitor-id="auto-1"]') as HTMLElement
    const pausedCard = container.querySelector('[data-monitor-id="mon-3"]') as HTMLElement
    expect(activeCard.getAttribute('data-monitor-state')).toBe('active')
    expect(pausedCard.getAttribute('data-monitor-state')).toBe('paused')
    expect(activeCard.className).toContain('mv-mon-row')
    expect(pausedCard.className).toContain('mv-mon-row')
    expect(activeCard.closest('.mv-mon-list-paused')).toBeNull()
    expect(pausedCard.closest('.mv-mon-list-paused')).toBeTruthy()
    expect(within(activeCard).queryByText('Ativo')).toBeNull()
    expect(within(pausedCard).queryByText('Pausado')).toBeNull()
    expect(within(activeCard).getByRole('button', { name: 'Pausar' })).toBeTruthy()
    expect(within(pausedCard).getByRole('button', { name: 'Retomar' })).toBeTruthy()
  })

  it('filters monitors across Todos, Ativos, and Pausados tabs', () => {
    render(
      <MonitoringSection
        monitors={[ACTIVE_MONITOR, PAUSED_MONITOR]}
        cameras={CAMERAS}
        onTogglePause={vi.fn()}
        onTogglePauseAll={vi.fn()}
        onEdit={vi.fn()}
        onRemove={vi.fn()}
        onAddMonitor={vi.fn()}
        resolveCameraLabel={(m) => m.cameraName || null}
      />
    )

    const tablist = screen.getByRole('tablist')
    const activeTab = within(tablist).getByRole('tab', { name: /Ativos/i })
    const pausedTab = within(tablist).getByRole('tab', { name: /Pausados/i })
    const allTab = within(tablist).getByRole('tab', { name: /Todos/i })

    fireEvent.click(activeTab)
    expect(screen.getByText('Alerta Portão')).toBeTruthy()
    expect(screen.queryByText('Garagem Noite')).toBeNull()

    fireEvent.click(pausedTab)
    expect(screen.queryByText('Alerta Portão')).toBeNull()
    expect(screen.getByText('Garagem Noite')).toBeTruthy()

    fireEvent.click(allTab)
    expect(screen.getByText('Alerta Portão')).toBeTruthy()
    expect(screen.getByText('Garagem Noite')).toBeTruthy()
  })

  it('invokes single pause/resume and bulk pause/resume callbacks', () => {
    const onTogglePause = vi.fn()
    const onTogglePauseAll = vi.fn()

    const { rerender } = render(
      <MonitoringSection
        monitors={[ACTIVE_MONITOR, ACTIVE_MONITOR_2, PAUSED_MONITOR]}
        cameras={CAMERAS}
        onTogglePause={onTogglePause}
        onTogglePauseAll={onTogglePauseAll}
        onEdit={vi.fn()}
        onRemove={vi.fn()}
        onAddMonitor={vi.fn()}
        resolveCameraLabel={(m) => m.cameraName || null}
      />
    )

    // Single pause on active card
    const pauseButtons = screen.getAllByRole('button', { name: 'Pausar' })
    fireEvent.click(pauseButtons[0])
    expect(onTogglePause).toHaveBeenCalledWith(ACTIVE_MONITOR, true)

    // Single resume on paused card
    fireEvent.click(screen.getByRole('button', { name: 'Retomar' }))
    expect(onTogglePause).toHaveBeenCalledWith(PAUSED_MONITOR, false)

    // Bulk pause all active monitors
    fireEvent.click(screen.getByRole('button', { name: 'Pausar todos' }))
    expect(onTogglePauseAll).toHaveBeenCalledWith([ACTIVE_MONITOR, ACTIVE_MONITOR_2], true)

    // Bulk resume all when all monitors are paused
    rerender(
      <MonitoringSection
        monitors={[PAUSED_MONITOR, PAUSED_MONITOR_2]}
        cameras={CAMERAS}
        onTogglePause={onTogglePause}
        onTogglePauseAll={onTogglePauseAll}
        onEdit={vi.fn()}
        onRemove={vi.fn()}
        onAddMonitor={vi.fn()}
        resolveCameraLabel={(m) => m.cameraName || null}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Retomar todos' }))
    expect(onTogglePauseAll).toHaveBeenCalledWith([PAUSED_MONITOR, PAUSED_MONITOR_2], false)
  })

  it('requires inline confirmation before removing a monitor and supports cancel/Escape', () => {
    const onRemove = vi.fn()
    render(
      <MonitoringSection
        monitors={[ACTIVE_MONITOR]}
        cameras={CAMERAS}
        onTogglePause={vi.fn()}
        onTogglePauseAll={vi.fn()}
        onEdit={vi.fn()}
        onRemove={onRemove}
        onAddMonitor={vi.fn()}
        resolveCameraLabel={(m) => m.cameraName || null}
      />
    )

    // First click reveals inline confirmation without removing
    fireEvent.click(screen.getByRole('button', { name: /Excluir monitoramento Alerta Portão/i }))
    expect(onRemove).not.toHaveBeenCalled()
    expect(screen.getByText('Excluir?')).toBeTruthy()

    // Cancel aborts delete
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }))
    expect(screen.queryByText('Excluir?')).toBeNull()
    expect(onRemove).not.toHaveBeenCalled()

    // Escape aborts delete
    fireEvent.click(screen.getByRole('button', { name: /Excluir monitoramento Alerta Portão/i }))
    expect(screen.getByText('Excluir?')).toBeTruthy()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByText('Excluir?')).toBeNull()

    // Confirm invokes onRemove
    fireEvent.click(screen.getByRole('button', { name: /Excluir monitoramento Alerta Portão/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar' }))
    expect(onRemove).toHaveBeenCalledWith(ACTIVE_MONITOR)
  })

  it('renders empty state and triggers onAddMonitor without hardcoded palette colors', () => {
    const onAddMonitor = vi.fn()
    const { container, rerender } = render(
      <MonitoringSection
        monitors={[]}
        cameras={CAMERAS}
        onTogglePause={vi.fn()}
        onTogglePauseAll={vi.fn()}
        onEdit={vi.fn()}
        onRemove={vi.fn()}
        onAddMonitor={onAddMonitor}
        resolveCameraLabel={(m) => m.cameraName || null}
      />
    )

    expect(screen.getByText('Nenhum monitoramento configurado')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Adicionar Monitoramento' }))
    expect(onAddMonitor).toHaveBeenCalledTimes(1)

    rerender(
      <MonitoringSection
        monitors={[ACTIVE_MONITOR, PAUSED_MONITOR]}
        cameras={CAMERAS}
        onTogglePause={vi.fn()}
        onTogglePauseAll={vi.fn()}
        onEdit={vi.fn()}
        onRemove={vi.fn()}
        onAddMonitor={onAddMonitor}
        resolveCameraLabel={(m) => m.cameraName || null}
      />
    )

    const html = container.innerHTML
    expect(html).not.toMatch(/emerald-|amber-|red-|bg-black/)
  })
})
