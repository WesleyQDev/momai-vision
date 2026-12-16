import { getSDK } from 'momai:sdk'

const EXT_COMMAND = '/extensions/momai-vision/command'
const EXT_ID = 'momai-vision'

/**
 * Unico servico tipado de comandos dos widgets: `visionWidgets` importa daqui
 * em vez de duplicar o POST para `/extensions/momai-vision/command`.
 */
export async function postCommand<T = any>(toolName: string, args: Record<string, unknown> = {}): Promise<T> {
  const sdk = getSDK()
  const res = await sdk.api.post(EXT_COMMAND, { toolName, args })
  return ((res as any)?.data ?? res) as T
}

/**
 * Same MJPEG stream URL the tab cards use, so the widget shows the same
 * live video instead of snapshots.
 */
export function buildWidgetStreamUrl(cameraId: string, nonce: string | number): string | null {
  if (typeof cameraId !== 'string' || cameraId === '') return null
  const deviceId = cameraId.startsWith('webcam:') ? cameraId.slice('webcam:'.length) : cameraId
  const scope =
    typeof window !== 'undefined'
      ? (window as unknown as { api?: { getApiBaseUrl?: () => string; getSessionToken?: () => string } })
      : undefined
  const api = scope?.api
  let base = 'http://127.0.0.1:8050'
  let token = ''
  try {
    base = api?.getApiBaseUrl?.() || base
    token = api?.getSessionToken?.() || ''
  } catch {}
  return `${base}/media/camera/stream/${encodeURIComponent(deviceId)}?ext=${EXT_ID}&token=${encodeURIComponent(token)}&r=${nonce}`
}

function normalizeCameraId(value: unknown): string {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/^ip:/, '')
    .replace(/\/+$/, '')
}

export async function fetchWidgetCameraName(cameraId: string): Promise<string> {
  const target = normalizeCameraId(cameraId)

  // 1. Check local alias cache first (instant response)
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem('momai-vision:camera-names')
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, string>
        for (const [key, val] of Object.entries(parsed)) {
          if (normalizeCameraId(key) === target && typeof val === 'string' && val.trim()) {
            return val.trim()
          }
        }
      }
    }
  } catch {}

  // 2. Fetch from backend list_cameras
  const data = await postCommand('list_cameras', {})
  const list: any[] = data?.cameras ?? []
  // Comparacao exata normalizada (sem includes: match parcial escolhia a
  // camera errada quando um id era prefixo do outro)
  const found = target ? list.find((entry) => normalizeCameraId(entry?.id) === target) : undefined
  const name = String(found?.name ?? found?.label ?? '').trim()
  // Never fall back to the IP/URL itself: return '' so callers use a generic title.
  if (name === '' || normalizeCameraId(name) === target) return ''
  return name
}

export interface WidgetCameraStatus {
  name: string
  isActive: boolean
  hasAnyCamera: boolean
  firstCameraId?: string
}

export async function fetchWidgetCameraStatus(cameraId: string): Promise<WidgetCameraStatus> {
  const target = normalizeCameraId(cameraId)
  let name = ''

  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem('momai-vision:camera-names')
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, string>
        for (const [key, val] of Object.entries(parsed)) {
          if (normalizeCameraId(key) === target && typeof val === 'string' && val.trim()) {
            name = val.trim()
            break
          }
        }
      }
    }
  } catch {}

  const data = await postCommand('list_cameras', {}).catch(() => null)
  const list: any[] = data?.cameras ?? []
  const hasAnyCamera = list.length > 0
  const found = target ? list.find((entry) => normalizeCameraId(entry?.id) === target) : undefined

  if (found) {
    const foundName = String(found?.name ?? found?.label ?? '').trim()
    if (foundName && normalizeCameraId(foundName) !== target) {
      name = foundName
    }
  }

  const firstCamera = list[0]
  const firstCameraId = firstCamera?.id ? String(firstCamera.id) : undefined
  const firstName = String(firstCamera?.name ?? firstCamera?.label ?? '').trim()

  return {
    name: name || (firstCameraId && normalizeCameraId(firstName) !== normalizeCameraId(firstCameraId) ? firstName : ''),
    isActive: Boolean(found),
    hasAnyCamera,
    firstCameraId
  }
}

async function fetchRawFrameJpeg(cameraId: string): Promise<string> {
  const data = await postCommand('get_frame', { cameraId })
  if (data && (data as any).ok === false) {
    throw new Error(String((data as any).error || 'Frame failed.'))
  }
  return String((data as any)?.jpegBase64 ?? '')
}

/**
 * Lightweight latest frame (no snapshot saved, no chat message), used to
 * validate the camera and as a fallback when the MJPEG stream isDown.
 */
export async function fetchWidgetFrame(cameraId: string): Promise<{ image: string }> {
  const jpeg = await fetchRawFrameJpeg(cameraId)
  if (jpeg === '') throw new Error('no frame available')
  return { image: `data:image/jpeg;base64,${jpeg}` }
}

/**
 * Frame capturado pelo widget com nome resolvido (implementacao canonica;
 * `visionWidgets` apenas re-exporta). Diferente de `fetchWidgetFrame`,
 * devolve imagem vazia quando o backend ainda nao tem frame, em vez de lancar.
 */
export async function captureWidgetFrame(cameraId: string): Promise<{ image: string; cameraName: string }> {
  const jpeg = await fetchRawFrameJpeg(cameraId)
  const list = await postCommand('list_cameras', {}).catch(() => null)
  const target = normalizeCameraId(cameraId)
  const found = (((list as any)?.cameras ?? []) as any[]).find((entry) => normalizeCameraId(entry?.id) === target)
  return {
    image: jpeg ? `data:image/jpeg;base64,${jpeg}` : '',
    cameraName: String(found?.name ?? cameraId ?? '')
  }
}

export async function sendWidgetCommand(toolName: string, args: Record<string, unknown> = {}): Promise<any> {
  return postCommand(toolName, args)
}
