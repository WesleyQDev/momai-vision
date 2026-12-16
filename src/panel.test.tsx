import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react'
import { getSDK } from 'momai:sdk'

// panel.tsx registers the vision_alert renderer at module scope.
import VisionPanel, { VisionAlertCard } from './panel'

describe('VisionPanel', () => {
  beforeEach(() => {
    cleanup()
    const sdk = getSDK()
    vi.mocked(sdk.api.post).mockReset()
    vi.mocked(sdk.api.post).mockResolvedValue({
      ok: true,
      data: {
        monitors: [{ id: 'mon-1', cameraName: 'Garagem', triggers: [{ type: 'motion' }] }],
        cameras: { 'webcam:cam': { online: true, monitors: 1 } }
      }
    })
  })

  it('shows camera and monitor counts', async () => {
    render(<VisionPanel />)
    await screen.findByText('Câmeras (1 Online)')
    expect(screen.getAllByText('1')).toHaveLength(2)
    expect(screen.getByText('Ativo')).toBeTruthy()
  })

  it('shows 0 cameras when no cameras were added by the user', async () => {
    const sdk = getSDK()
    vi.mocked(sdk.api.post).mockResolvedValueOnce({
      ok: true,
      data: {
        monitors: [],
        cameras: {}
      }
    })
    render(<VisionPanel />)
    await screen.findByText('Câmeras (0 Online)')
    expect(screen.getAllByText('0')).toHaveLength(2)
  })

  it('lists active monitors with trigger types', async () => {
    render(<VisionPanel />)
    await screen.findByText('Garagem')
    expect(screen.getByText('motion')).toBeTruthy()
  })

  it('polls get_status on an interval', () => {
    vi.useFakeTimers()
    render(<VisionPanel />)
    act(() => {
      vi.advanceTimersByTime(6000)
    })
    const sdk = getSDK()
    expect(sdk.api.post).toHaveBeenCalledTimes(2)
    vi.useRealTimers()
  })

  it('registers the vision_alert renderer at module scope', () => {
    const sdk = getSDK()
    expect(sdk.registry.registerRenderer).toHaveBeenCalledWith('vision_alert', expect.any(Function))
  })
})

describe('VisionAlertCard', () => {
  it('renders the alert image with the camera header', () => {
    render(
      <VisionAlertCard
        data={{
          cameraName: 'Webcam',
          monitorId: 'snapshot',
          triggeredBy: 'snapshot',
          imageDataUri: 'data:image/jpeg;base64,abc'
        }}
      />
    )
    const imgs = screen.getAllByRole('img') as HTMLImageElement[]
    const img = imgs.find((i) => i.src.includes('data:image/jpeg;base64,abc'))
    expect(img).toBeTruthy()
    expect(screen.queryByText('Abrir MomAI')).toBeNull()
    expect(screen.queryByText('Pausar monitoramento')).toBeNull()
    expect(screen.getByText('Webcam')).toBeTruthy()
  })

  it('renders the alert title, description and snapshot', () => {
    render(
      <VisionAlertCard
        data={{
          cameraName: 'Garagem',
          className: 'person',
          confidence: 0.92,
          description: 'Movimento detectado',
          imageDataUri: 'data:image/jpeg;base64,abc',
          ts: Date.now()
        }}
      />
    )
    expect(screen.getByText('Garagem')).toBeTruthy()
    expect(screen.getByText('Movimento detectado')).toBeTruthy()
    const img = screen.getByAltText('Foto da câmera') as HTMLImageElement
    expect(img.src).toContain('data:image/jpeg;base64,abc')
  })

  it('calls onClose when the close button is pressed', () => {
    const onClose = vi.fn()
    render(<VisionAlertCard data={{ cameraName: 'Garagem', onClose }} />)
    fireEvent.click(screen.getByLabelText('Fechar'))
    expect(onClose).toHaveBeenCalled()
  })

  it('pauses the monitor via keepalive fetch and closes the overlay immediately', async () => {
    const onClose = vi.fn()
    // The overlay window is destroyed on close, which aborts a plain fetch.
    // The pause command must be sent with keepalive before closing.
    const fetchMock = vi.fn(() =>
      Promise.resolve({ ok: true, json: async () => ({ ok: true }) } as unknown as Response)
    )
    vi.stubGlobal('fetch', fetchMock)

    render(<VisionAlertCard data={{ cameraName: 'Garagem', monitorId: 'mon-9', onClose }} />)
    fireEvent.click(screen.getByText('Pausado'))

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('http://127.0.0.1:8050/extensions/momai-vision/command')
    expect(init.method).toBe('POST')
    expect(init.keepalive).toBe(true)
    expect(JSON.parse(String(init.body))).toEqual({
      toolName: 'pause_monitoring',
      args: { monitorId: 'mon-9' }
    })
    vi.unstubAllGlobals()
  })

  it('busca snapshot por sdk.media.url, sem a rota inexistente de snapshot', async () => {
    const sdk = getSDK()
    vi.mocked(sdk.api.get).mockClear()

    render(<VisionAlertCard data={{ cameraName: 'Garagem', snapshotId: 'snap-42' }} />)

    const img = (await screen.findByAltText('Foto da câmera')) as HTMLImageElement
    expect(img.src).toContain('/extensions/momai-vision/storage/snapshots/snap-42.jpg')
    expect(vi.mocked(sdk.api.get).mock.calls.some((call) => String(call[0]).includes('/snapshot/'))).toBe(false)
  })

  it('menu de contexto usa o rotulo de copiar descricao (nao common.confirm)', () => {
    const { container } = render(
      <VisionAlertCard
        data={{
          cameraName: 'Garagem',
          description: 'Movimento detectado',
          imageDataUri: 'data:image/jpeg;base64,abc'
        }}
      />
    )

    fireEvent.contextMenu(container.firstElementChild as HTMLElement)

    expect(screen.getByText('Copiar descrição')).toBeTruthy()
    expect(screen.queryByText('Confirmar')).toBeNull()
  })

  it('formata data/hora com o locale corrente, nao pt-BR fixo', async () => {
    localStorage.setItem('momai_locale', 'en-US')
    try {
      const ts = new Date(2026, 11, 16, 13, 5).getTime()
      const { container } = render(
        <VisionAlertCard
          data={{ cameraName: 'Garagem', triggeredBy: 'motion', description: 'Movimento', ts }}
        />
      )
      await screen.findAllByText('Garagem')
      // en-US: 12/16/2026 (pt-BR seria 16/12/2026)
      expect(container.textContent).toContain('12/16/2026')
      expect(container.textContent).not.toContain('16/12/2026')
    } finally {
      localStorage.removeItem('momai_locale')
    }
  })
})
