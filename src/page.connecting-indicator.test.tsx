import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, waitFor } from '@testing-library/react'
import { getSDK } from 'momai:sdk'
import VisionPage from './page'

const IP_CAM = { id: 'ip:rtsp://cam/1', name: 'Entrada', source: 'ip', online: true, monitors: 0 } as const

function mockServer(opts: { warmupJpeg?: string } = {}) {
  const sdk = getSDK()
  vi.mocked(sdk.api.post).mockImplementation(async (path: string, body?: { toolName: string }) => {
    if (path !== '/extensions/momai-vision/command') return { ok: true, data: {} }
    switch (body?.toolName) {
      case 'list_cameras':
        return { ok: true, data: { cameras: [IP_CAM], selectedCameras: [IP_CAM.id] } }
      case 'get_status':
        return { ok: true, data: { monitors: [], cameras: { [IP_CAM.id]: { online: true, monitors: 0 } } } }
      case 'list_alerts':
        return { ok: true, data: { alerts: [] } }
      case 'list_snapshots':
        return { ok: true, data: { snapshots: [] } }
      case 'get_frame':
        return opts.warmupJpeg ? { ok: true, data: { jpegBase64: opts.warmupJpeg } } : { ok: true, data: {} }
      default:
        return { ok: true, data: {} }
    }
  })
}

const originalImage = globalThis.Image

beforeEach(() => {
  cleanup()
  localStorage.clear()
  const sdk = getSDK()
  vi.mocked(sdk.api.post).mockReset()
  vi.mocked(sdk.api.post).mockResolvedValue({ ok: true, data: {} })
})

afterEach(() => {
  globalThis.Image = originalImage
})

describe('CameraCard — subtle connecting indicator', () => {
  it('does not duplicate the connecting indicator in the footer while the centered placeholder is visible', async () => {
    mockServer()
    render(<VisionPage isActive={true} />)
    await screen.findByText('MomAI Vision')
    await screen.findByText('Entrada')

    // Centered placeholder already communicates the starting/connecting state.
    expect(screen.getByText('Iniciando...')).toBeTruthy()
    expect(screen.queryByTestId('camera-connecting-indicator')).toBeNull()
  })

  it('shows a subtle connecting indicator in the footer when a cached frame is displayed while reconnecting', async () => {
    class MockImage {
      naturalWidth = 640
      naturalHeight = 360
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      private _src = ''
      get src(): string {
        return this._src
      }
      set src(value: string) {
        this._src = value
        queueMicrotask(() => this.onload?.())
      }
    }
    globalThis.Image = MockImage as unknown as typeof Image

    // Ensure 2d context exists in jsdom for the warmup canvas draw.
    const origGetContext = HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.getContext = vi.fn().mockReturnValue({
      drawImage: vi.fn(),
      clearRect: vi.fn()
    }) as unknown as typeof origGetContext

    try {
      mockServer({ warmupJpeg: '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a' })
      render(<VisionPage isActive={true} />)
      await screen.findByText('MomAI Vision')
      await screen.findByText('Entrada')

      const indicator = await screen.findByTestId('camera-connecting-indicator')
      expect(indicator.textContent).toContain('Conectando...')
      expect(indicator.style.color).toBe('rgb(var(--warning))')
    } finally {
      HTMLCanvasElement.prototype.getContext = origGetContext
    }
  })
})
