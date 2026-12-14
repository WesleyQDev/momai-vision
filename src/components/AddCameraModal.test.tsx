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

describe('AddCameraModal — Desktop Studio layout', () => {
  it('renders a framed centered desktop dialog (not mobile fullscreen) even when window is not maximized', () => {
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
    expect(dialog.className).toContain('rounded-xl')
    expect(dialog.className).toContain('border')
    expect(dialog.className).not.toContain('rounded-none')
    expect(dialog.className).not.toContain('border-0')
    expect(dialog.className).not.toContain('max-w-none')

    // Portaled inside host overlay root with absolute positioning (never fixed)
    expect(root.contains(dialog)).toBe(true)
    const backdrop = root.firstElementChild as HTMLElement
    expect(backdrop.className).toMatch(/\babsolute\b/)
    expect(backdrop.className).not.toMatch(/\bfixed\b/)
  })

  it('uses a desktop close (X) button instead of a mobile back arrow and displays source rail + persistent queue', () => {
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

    // Left rail sources + persistent queue visible simultaneously
    const tablist = screen.getByRole('tablist')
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
