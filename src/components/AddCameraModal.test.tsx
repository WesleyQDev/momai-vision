import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import AddCameraModal from './AddCameraModal'
import type { CameraInfo } from '../vision/camera-helpers'

const OVERLAY_ROOT_ID = 'momai-extension-overlay-root'

const CAMERAS: CameraInfo[] = [
  { id: 'webcam:a', name: 'Webcam A', source: 'webcam', online: true, monitors: 0 },
  { id: 'ip:rtsp://10.0.0.10:554/stream', name: 'Garagem', source: 'ip', online: true, monitors: 0 }
]

function mountOverlayRoot() {
  document.getElementById(OVERLAY_ROOT_ID)?.remove()
  const root = document.createElement('div')
  root.id = OVERLAY_ROOT_ID
  document.body.appendChild(root)
  return root
}

beforeEach(() => {
  cleanup()
  localStorage.clear()
  ;(window as any).api = {
    isWindowMaximized: vi.fn().mockResolvedValue(false),
    onWindowStateChanged: vi.fn(() => () => {})
  }
})

afterEach(() => {
  cleanup()
  document.getElementById(OVERLAY_ROOT_ID)?.remove()
  delete (window as any).api
})

describe('AddCameraModal — Clean full-canvas desktop layout', () => {
  it('renders a clean full-canvas desktop view inside host overlayRoot (not a boxed modal or mobile strip)', () => {
    const root = mountOverlayRoot()

    render(
      <AddCameraModal
        isOpen={true}
        isActive={true}
        onClose={vi.fn()}
        allCameras={CAMERAS}
        selectedCameraIds={[]}
        onConfirm={vi.fn().mockResolvedValue(undefined)}
        sendCommand={vi.fn().mockResolvedValue({ ok: true, cameras: [] })}
      />
    )

    const dialog = screen.getByRole('dialog')
    expect(dialog.className).toContain('mv-addcam-canvas')
    expect(dialog.className).toContain('bg-bg')

    // Portaled inside host overlay root filling the workspace canvas with absolute positioning (never fixed)
    expect(root.contains(dialog)).toBe(true)
    const canvasRoot = root.firstElementChild as HTMLElement
    expect(canvasRoot.className).toContain('bg-bg')
    expect(canvasRoot.className).toContain('inset-0')
    expect(canvasRoot.className).toMatch(/\babsolute\b/)
    expect(canvasRoot.className).not.toMatch(/\bfixed\b/)
  })

  it('uses a desktop close (X) button, flush underline source tabs, and persistent review queue', () => {
    const onClose = vi.fn()

    render(
      <AddCameraModal
        isOpen={true}
        isActive={true}
        onClose={onClose}
        allCameras={CAMERAS}
        selectedCameraIds={[]}
        onConfirm={vi.fn().mockResolvedValue(undefined)}
        sendCommand={vi.fn().mockResolvedValue({ ok: true, cameras: [] })}
      />
    )

    // No mobile back button
    expect(screen.queryByRole('button', { name: 'Voltar' })).toBeNull()

    // Desktop close button
    const closeBtn = screen.getByRole('button', { name: 'Fechar' })
    expect(closeBtn).toBeTruthy()

    // Flush underline tabs (no mobile pill styling) + persistent review queue visible simultaneously
    const tablist = screen.getByRole('tablist')
    const tabs = within(tablist).getAllByRole('tab')
    expect(tabs.every((tab) => !tab.className.includes('rounded-full'))).toBe(true)
    expect(within(tablist).getByRole('tab', { name: /Webcam USB/ })).toBeTruthy()
    expect(within(tablist).getByRole('tab', { name: /Câmeras IP/ })).toBeTruthy()
    expect(screen.getByText('Revisão')).toBeTruthy()
    expect(screen.getByText(/Nenhuma câmera na fila/)).toBeTruthy()

    fireEvent.click(closeBtn)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('uses only semantic theme tokens without hardcoded palette colors', () => {
    const { container } = render(
      <AddCameraModal
        isOpen={true}
        isActive={true}
        initialTab="ip"
        onClose={vi.fn()}
        allCameras={CAMERAS}
        selectedCameraIds={[]}
        onConfirm={vi.fn().mockResolvedValue(undefined)}
        sendCommand={vi.fn().mockResolvedValue({ ok: true, cameras: [] })}
      />
    )

    const html = container.innerHTML
    expect(html).not.toMatch(/bg-emerald-|text-emerald-|border-emerald-|bg-black|text-red-|text-amber-/)
  })
})
