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

  it('uses a desktop close (X) button, flush underline source tabs, and a docked review tray that appears when staging cameras', async () => {
    const onClose = vi.fn()

    const { container } = render(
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

    // Flat workbench on Webcam tab — never wrap inside card-in-card `.mv-panel` containers
    expect(container.querySelector('.mv-panel')).toBeNull()

    // No mobile back button
    expect(screen.queryByRole('button', { name: 'Voltar' })).toBeNull()

    // Desktop close button
    const closeBtn = screen.getByRole('button', { name: 'Fechar' })
    expect(closeBtn).toBeTruthy()

    // Flush underline tabs (no mobile pill styling)
    const tablist = screen.getByRole('tablist')
    const tabs = within(tablist).getAllByRole('tab')
    expect(tabs.every((tab) => !tab.className.includes('rounded-full'))).toBe(true)
    expect(within(tablist).getByRole('tab', { name: /Webcam USB/ })).toBeTruthy()
    expect(within(tablist).getByRole('tab', { name: /Câmeras IP/ })).toBeTruthy()

    // Empty state hides the review sidebar/tray instead of stealing workspace width
    expect(screen.queryByText('Revisão')).toBeNull()
    expect(screen.queryByText(/Nenhuma câmera na fila/)).toBeNull()

    // Selecting a webcam reveals the docked review tray with a removable chip
    fireEvent.click(screen.getByText('Selecione uma webcam...'))
    fireEvent.click(await screen.findByText('Webcam A'))

    const reviewTray = screen.getByRole('region', { name: 'Revisão' })
    expect(reviewTray).toBeTruthy()
    expect(within(reviewTray).getByText('Webcam A')).toBeTruthy()
    expect(within(reviewTray).getByRole('button', { name: 'Remover Webcam A da seleção' })).toBeTruthy()

    fireEvent.click(closeBtn)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('renders IP tab with segmented UDP/TCP controls, separate help triggers, full-width URL, and custom-styled selects', async () => {
    const { container } = render(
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

    fireEvent.click(screen.getByRole('tab', { name: /Câmeras IP/ }))

    // Flat workbench on IP tab — never wrap inside card-in-card `.mv-panel` containers
    expect(container.querySelector('.mv-panel')).toBeNull()

    // Network discovery dropdown stays rendered with zero spinning animations
    expect(container.querySelector('.animate-spin')).toBeNull()
    expect(screen.queryByRole('button', { name: /Limpar Cache e Conexões/i })).toBeNull()

    const urlInput = screen.getByLabelText(/Endereço \/ URL da câmera/i) as HTMLInputElement
    expect(urlInput.className).toContain('mv-input')
    expect(urlInput.className).not.toContain('mv-input-mono')
    fireEvent.change(urlInput, { target: { value: 'rtsp://10.0.0.10:554/stream' } })
    expect(urlInput.className).toContain('mv-input-mono')

    // Advanced settings are collapsed by default inside a disclosure button
    const advancedBtn = screen.getByRole('button', { name: /Ajustes avançados/i })
    expect(advancedBtn.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('radiogroup', { name: /Modo de conexão/i })).toBeNull()
    fireEvent.click(advancedBtn)
    expect(advancedBtn.getAttribute('aria-expanded')).toBe('true')

    const group = screen.getByRole('radiogroup', { name: /Modo de conexão/i })
    const radios = within(group).getAllByRole('radio') as HTMLInputElement[]
    expect(radios).toHaveLength(2)
    expect(radios[0].value).toBe('udp')
    expect(radios[1].value).toBe('tcp')

    expect(screen.queryByRole('status')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Sobre o modo UDP' }))
    expect(screen.getByRole('status').textContent).toMatch(/Alternativa sem controle/)
    fireEvent.click(screen.getByRole('button', { name: 'Sobre o modo TCP' }))
    expect(screen.getByRole('status').textContent).toMatch(/Recomendado para a maioria/)

    const previewSelect = screen.getByLabelText(/Resolução da prévia/i) as HTMLSelectElement
    const codecSelect = screen.getByLabelText(/Protocolo de vídeo/i) as HTMLSelectElement
    expect(previewSelect.className).toContain('mv-select')
    expect(codecSelect.className).toContain('mv-select')
    expect(screen.getByRole('checkbox', { name: 'Lembrar credenciais e preferências' })).toBeTruthy()
    expect(container.innerHTML).not.toMatch(/bg-emerald-|text-emerald-|border-emerald-|bg-black|text-red-|text-amber-/)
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

  it('starts network discovery immediately on modal open and keeps the dropdown unlocked while scanning', async () => {
    const sendCommand = vi.fn().mockImplementation(
      (toolName: string) =>
        toolName === 'discover_cameras'
          ? new Promise(() => {})
          : Promise.resolve({ ok: true })
    )

    render(
      <AddCameraModal
        isOpen={true}
        isActive={true}
        onClose={vi.fn()}
        allCameras={CAMERAS}
        selectedCameraIds={[]}
        onConfirm={vi.fn().mockResolvedValue(undefined)}
        sendCommand={sendCommand}
      />
    )

    // Discovery starts right away even while on the Webcam tab
    expect(sendCommand).toHaveBeenCalledWith('discover_cameras', { timeoutMs: 2500 })

    fireEvent.click(screen.getByRole('tab', { name: /Câmeras IP/ }))
    expect(screen.getByLabelText('Buscando câmeras na rede...')).toBeTruthy()

    const dropdownBtn = screen.getByRole('button', { name: 'Selecione uma câmera detectada...' }) as HTMLButtonElement
    expect(dropdownBtn.disabled).toBe(false)
    fireEvent.click(dropdownBtn)
    expect(await screen.findByText('Buscando câmeras na rede...')).toBeTruthy()
  })

  it('deduplicates IP in discovered camera labels and surfaces alias, hardware, and RTSP/ONVIF badges', async () => {
    localStorage.setItem(
      'momai-vision:camera-names',
      JSON.stringify({ 'ip:rtsp://192.168.0.4:554/onvif1': 'Portão' })
    )
    const sendCommand = vi.fn().mockImplementation((toolName: string) => {
      if (toolName === 'discover_cameras') {
        return Promise.resolve({
          ok: true,
          cameras: [
            {
              id: 'onvif:192.168.0.4',
              name: 'IPC_34335975',
              hardware: 'CamModelX',
              protocol: 'onvif',
              ip: '192.168.0.4',
              suggestedUrl: 'rtsp://192.168.0.4:554/onvif1'
            },
            {
              id: 'ip:192.168.0.5',
              name: 'Câmera de Rede (192.168.0.5)',
              protocol: 'rtsp',
              mac: 'aa:bb:cc:dd:ee:f5',
              ip: '192.168.0.5',
              suggestedUrl: 'rtsp://192.168.0.5:554/onvif1'
            }
          ]
        })
      }
      return Promise.resolve({ ok: true })
    })

    render(
      <AddCameraModal
        isOpen={true}
        isActive={true}
        initialTab="ip"
        onClose={vi.fn()}
        allCameras={CAMERAS}
        selectedCameraIds={[]}
        onConfirm={vi.fn().mockResolvedValue(undefined)}
        sendCommand={sendCommand}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Selecione uma câmera detectada...' }))
    expect(await screen.findByText('Portão · CamModelX (192.168.0.4)')).toBeTruthy()
    expect(screen.getByText('Câmera de Rede · EE:F5 (192.168.0.5)')).toBeTruthy()
    expect(screen.queryByText(/\(192\.168\.0\.5\) \(192\.168\.0\.5\)/)).toBeNull()
    expect(screen.getByText('ONVIF')).toBeTruthy()
    expect(screen.getByText('RTSP')).toBeTruthy()
  })
})
