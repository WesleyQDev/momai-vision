import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { getSDK } from 'momai:sdk'
import { useI18n } from '../hooks/useI18n'
import { CustomSelect, type CustomSelectOption } from './CustomSelect'
import { formatCameraName, isSameCameraId, type CameraInfo } from '../vision/camera-helpers'
import { credentialKey, parseCameraAuth } from '../vision/rtsp-auth'
import {
  PREVIEW_WIDTH_DEFAULT,
  PREVIEW_WIDTH_OPTIONS,
  RTSP_CODEC_DEFAULT,
  resolveEconomyMode,
  resolvePreviewWidth,
  resolveRtspCodec,
  type RtspCodec
} from '../vision/rtsp'

const sdk = getSDK()
const EXT_ID = 'momai-vision'
const COMMAND_TIMEOUT_MS = 35000

export interface IpCameraDraft {
  name: string
  url: string
  username?: string
  password?: string
  transport: 'tcp' | 'udp'
  previewWidth: number
  codec?: RtspCodec
  economyMode?: boolean
}

export interface AddCameraModalProps {
  isOpen: boolean
  isActive?: boolean
  onClose: () => void
  allCameras: CameraInfo[]
  selectedCameraIds: string[]
  onConfirm: (webcamIds: string[], ipDrafts: IpCameraDraft[]) => Promise<void>
  initialTab?: 'webcam' | 'ip'
  sendCommand?: <T = unknown>(toolName: string, args?: Record<string, unknown>) => Promise<T>
}

interface StoredCredentialInfoResponse {
  ok?: boolean
  username?: string
  hasPassword?: boolean
  hasCredential?: boolean
}

type HelpTopic = 'udp' | 'tcp' | 'economy' | 'previewWidth' | 'codec' | null

async function defaultCommand<T = unknown>(toolName: string, args: Record<string, unknown> = {}): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const res = await Promise.race([
      sdk.api.post<{ ok: boolean; error?: string } & T>(
        `/extensions/${EXT_ID}/command`,
        { toolName, args }
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`O comando "${toolName}" demorou demais e foi cancelado. Tente novamente.`)),
          COMMAND_TIMEOUT_MS
        )
        if (typeof timer.unref === 'function') timer.unref()
      })
    ])
    if (!res.ok || res.data?.ok === false) {
      throw new Error(res.error || res.data?.error || `command failed: ${toolName}`)
    }
    return res.data as T
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** Removes legacy plaintext credentials persisted by older versions. */
function sanitizeStoredCredentialData(): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.removeItem(`${EXT_ID}:camera-credentials-map`)
    const raw = localStorage.getItem(`${EXT_ID}:camera-defaults`)
    if (!raw) return
    const parsed = JSON.parse(raw) as Record<string, unknown> | null
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      localStorage.removeItem(`${EXT_ID}:camera-defaults`)
      return
    }
    if ('password' in parsed) {
      delete parsed.password
      localStorage.setItem(`${EXT_ID}:camera-defaults`, JSON.stringify(parsed))
    }
  } catch {
    try {
      localStorage.removeItem(`${EXT_ID}:camera-defaults`)
    } catch { }
  }
}

function isValidIpUrl(url: string): boolean {
  const u = url.trim()
  if (!u) return false
  return /^(https?:\/\/|rtsp:\/\/).+/i.test(u)
}

const MODAL_CSS = `
.mv-addcam-canvas {
  container-type: inline-size;
}
.mv-canvas-inner {
  width: min(800px, 100%);
  margin: 0 auto;
  padding-left: 1.5rem;
  padding-right: 1.5rem;
}
.mv-form-body {
  container-type: inline-size;
}
.mv-addcam-tab {
  position: relative;
  padding: 0.45rem 0.85rem;
  border-radius: 12px;
}
.mv-addcam-tab[aria-selected='true'] {
  background-color: rgb(var(--text-primary) / 0.088);
}
.mv-addcam-tab[aria-selected='false']:hover {
  background-color: rgb(var(--text-primary) / 0.045);
}
.mv-addcam-tab-bar {
  display: none;
}
.mv-tab-count {
  font-size: 11px;
  line-height: 1;
  padding: 2px 6px;
  border-radius: 9999px;
  background-color: rgb(var(--text-primary) / 0.08);
  color: rgb(var(--text-muted));
  font-variant-numeric: tabular-nums;
}
.mv-input {
  width: 100%;
  height: 35px;
  background-color: rgb(var(--text-primary) / 0.055);
  border: none;
  border-radius: 9px;
  padding: 0 0.75rem;
  font-size: 12px;
  color: rgb(var(--text-primary));
  transition: box-shadow 150ms ease, background-color 150ms ease;
}
.mv-input::placeholder {
  color: rgb(var(--text-muted) / 0.62);
}
.mv-input:hover:not(:disabled) {
  background-color: rgb(var(--text-primary) / 0.085);
}
.mv-input:focus {
  outline: none;
  background-color: rgb(var(--text-primary) / 0.09);
  box-shadow: 0 0 0 2px rgb(var(--accent) / 0.45);
}
.mv-input:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.mv-input-mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
}
.mv-input-pass {
  padding-right: 2.25rem;
}
.mv-select-wrap {
  position: relative;
}
.mv-select {
  appearance: none;
  -webkit-appearance: none;
  padding-right: 2rem;
  cursor: pointer;
}
.mv-select-chevron {
  position: absolute;
  right: 0.7rem;
  top: 50%;
  transform: translateY(-50%);
  pointer-events: none;
  color: rgb(var(--text-muted));
}
.mv-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
.mv-seg-group {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 3px;
  height: 35px;
  padding: 3px;
  border-radius: 9px;
  background-color: rgb(var(--text-primary) / 0.055);
  border: 0;
}
.mv-seg-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.25rem;
  border-radius: 7px;
  padding: 0 0.35rem 0 0.65rem;
  color: rgb(var(--text-muted));
  transition: background-color 150ms ease, color 150ms ease;
  min-width: 0;
}
.mv-seg-item-active {
  background-color: rgb(var(--bg-main));
  color: rgb(var(--text-primary));
  box-shadow: 0 1px 3px rgb(0 0 0 / 0.16);
}
.mv-seg-item:has(input:focus-visible) {
  box-shadow: 0 0 0 2px rgb(var(--accent) / 0.4);
}
.mv-seg-label {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  flex: 1;
  min-width: 0;
  height: 100%;
  cursor: pointer;
  font-size: 12px;
  font-weight: 500;
  user-select: none;
}
.mv-seg-item-active .mv-seg-label {
  font-weight: 600;
}
.mv-help-btn {
  width: 18px;
  height: 18px;
  border-radius: 9999px;
  border: 0;
  background-color: transparent;
  color: rgb(var(--text-muted) / 0.72);
  font-size: 10.5px;
  font-weight: 600;
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  cursor: pointer;
  transition: background-color 150ms ease, color 150ms ease;
}
.mv-help-btn:hover {
  background-color: rgb(var(--text-primary) / 0.08);
  color: rgb(var(--text-primary));
}
.mv-help-btn-active {
  background-color: rgb(var(--accent) / 0.16);
  color: rgb(var(--text-primary));
}
.mv-check-label {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  cursor: pointer;
  user-select: none;
  font-size: 12px;
  color: rgb(var(--text-muted));
  transition: color 150ms ease;
}
.mv-check-label:hover {
  color: rgb(var(--text-primary));
}
.mv-check-box {
  width: 16px;
  height: 16px;
  border-radius: 5px;
  border: none;
  background-color: rgb(var(--text-primary) / 0.12);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  transition: background-color 150ms ease, box-shadow 150ms ease;
}
.mv-check-box-checked {
  background-color: rgb(var(--accent));
  color: rgb(var(--bg-main));
}
.mv-check-label:has(input:focus-visible) .mv-check-box {
  box-shadow: 0 0 0 3px rgb(var(--accent) / 0.22);
}
.mv-btn-secondary {
  background-color: rgb(var(--text-primary) / 0.08);
  border: none;
  color: rgb(var(--text-primary));
  border-radius: 9999px;
  padding: 0.42rem 0.9rem;
  font-size: 12px;
  font-weight: 500;
  transition: background-color 150ms ease, opacity 150ms ease;
  cursor: pointer;
}
.mv-btn-secondary:hover:not(:disabled) {
  background-color: rgb(var(--text-primary) / 0.14);
}
.mv-btn-secondary:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.mv-review-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.375rem;
  background-color: rgb(var(--text-primary) / 0.08);
  border: none;
  border-radius: 9999px;
  padding: 0.25rem 0.35rem 0.25rem 0.7rem;
  max-width: 100%;
}
.mv-field-row-3 {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 0.75rem;
}
.mv-ip-opts-3 {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 0.75rem;
}
@container (min-width: 560px) {
  .mv-field-row-3 {
    grid-template-columns: minmax(0, 1.45fr) minmax(0, 0.7fr) minmax(0, 1.25fr);
    gap: 0.75rem;
  }
  .mv-ip-opts-3 {
    grid-template-columns: minmax(0, 1fr) minmax(0, 0.95fr) minmax(0, 1.35fr);
    gap: 0.75rem;
  }
}
`

export function AddCameraModal({
  isOpen,
  isActive = true,
  onClose,
  allCameras,
  selectedCameraIds,
  onConfirm,
  initialTab = 'webcam',
  sendCommand
}: AddCameraModalProps): JSX.Element | null {
  const { t } = useI18n()
  const runCommand = sendCommand ?? defaultCommand
  const [activeTab, setActiveTab] = useState<'webcam' | 'ip'>(initialTab || 'webcam')

  useEffect(() => {
    if (isOpen) {
      setActiveTab(initialTab || 'webcam')
    }
  }, [isOpen, initialTab])

  const [selectedWebcamId, setSelectedWebcamId] = useState<string>('')
  const [pendingWebcamIds, setPendingWebcamIds] = useState<string[]>([])
  const [pendingIpDrafts, setPendingIpDrafts] = useState<IpCameraDraft[]>([])
  const [ipUrl, setIpUrl] = useState('')
  const [ipName, setIpName] = useState('')
  const [ipUsername, setIpUsername] = useState('admin')
  const [ipPassword, setIpPassword] = useState('')
  const [hasStoredPassword, setHasStoredPassword] = useState(false)
  const credentialLookupSeq = useRef(0)
  const [showPassword, setShowPassword] = useState(false)
  const [ipTransport, setIpTransport] = useState<'tcp' | 'udp'>('udp')
  const [ipPreviewWidth, setIpPreviewWidth] = useState<number>(PREVIEW_WIDTH_DEFAULT)
  const [ipCodec, setIpCodec] = useState<RtspCodec>(RTSP_CODEC_DEFAULT)
  const [ipEconomyMode, setIpEconomyMode] = useState<boolean>(true)
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [helpTopic, setHelpTopic] = useState<HelpTopic>(null)
  const [rememberCredentials, setRememberCredentials] = useState(false)
  const [modalError, setModalError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [discoveredIpCameras, setDiscoveredIpCameras] = useState<
    Array<{
      id: string
      name: string
      ip: string
      suggestedUrl: string
      hardware?: string
      location?: string
      protocol?: 'onvif' | 'rtsp'
      mac?: string
    }>
  >([])
  const [isDiscovering, setIsDiscovering] = useState(false)
  const [selectedDiscoveredUrl, setSelectedDiscoveredUrl] = useState('')
  const hasAutoDiscoveredRef = useRef(false)

  const webcamCameras = allCameras.filter((c) => c.source === 'webcam')
  const ipCameras = allCameras.filter((c) => c.source === 'ip')

  const fetchDiscoveredCameras = useCallback(async () => {
    setIsDiscovering(true)
    try {
      const res = await runCommand<{
        ok: boolean
        cameras?: Array<{
          id: string
          name: string
          ip: string
          suggestedUrl: string
          hardware?: string
          location?: string
          protocol?: 'onvif' | 'rtsp'
          mac?: string
        }>
      }>('discover_cameras', { timeoutMs: 2500 })
      if (res?.cameras && Array.isArray(res.cameras)) {
        setDiscoveredIpCameras(res.cameras)
      }
    } catch {
    } finally {
      setIsDiscovering(false)
    }
  }, [runCommand])

  // Start network discovery immediately when the modal opens (even on Webcam tab)
  // so IP cameras are already ready by the time the user switches tabs.
  useEffect(() => {
    if (!isOpen || !isActive) {
      hasAutoDiscoveredRef.current = false
      return
    }
    if (hasAutoDiscoveredRef.current) return
    hasAutoDiscoveredRef.current = true
    void fetchDiscoveredCameras()
  }, [isOpen, isActive, fetchDiscoveredCameras])

  const isDiscoveredCameraActive = useCallback(
    (cam: { id: string; name: string; ip: string; suggestedUrl: string }): boolean => {
      const cleanSuggested = parseCameraAuth(cam.suggestedUrl || '').cleanUrl.trim()
      const cleanKey = cleanSuggested ? credentialKey(cleanSuggested) : ''
      const targetIp = cam.ip?.trim()

      const matchActive = (urlOrId: string | undefined): boolean => {
        if (!urlOrId) return false
        if (cam.id && (urlOrId === cam.id || isSameCameraId(urlOrId, cam.id))) return true
        if (
          cleanSuggested &&
          (urlOrId === cleanSuggested || urlOrId === `ip:${cleanSuggested}` || isSameCameraId(urlOrId, cleanSuggested))
        ) {
          return true
        }
        const parsed = parseCameraAuth(urlOrId.replace(/^ip:/, '')).cleanUrl
        if (cleanSuggested && parsed === cleanSuggested) return true
        if (cleanKey && credentialKey(parsed) === cleanKey) return true
        if (targetIp && (parsed.includes(`://${targetIp}:`) || parsed.includes(`://${targetIp}/`))) return true
        return false
      }

      return selectedCameraIds.some((sId) => matchActive(sId))
    },
    [selectedCameraIds]
  )

  const loadStoredCredentialInfo = useCallback(
    async (rawUrl: string): Promise<void> => {
      const seq = ++credentialLookupSeq.current
      const target = rawUrl.trim()
      if (!target) {
        setHasStoredPassword(false)
        return
      }
      try {
        const res = await runCommand<StoredCredentialInfoResponse>('get_camera_credentials', {
          url: target
        })
        if (seq !== credentialLookupSeq.current) return
        if (!res?.ok) {
          setHasStoredPassword(false)
          return
        }
        if (res.username) setIpUsername(res.username)
        setHasStoredPassword(Boolean(res.hasPassword ?? res.hasCredential))
      } catch {
        if (seq === credentialLookupSeq.current) setHasStoredPassword(false)
      }
    },
    [runCommand]
  )

  const handleSelectDiscoveredCamera = async (url: string) => {
    if (!url) {
      setSelectedDiscoveredUrl('')
      return
    }
    setSelectedDiscoveredUrl(url)
    const parsed = parseCameraAuth(url)
    const cleanUrl = parsed.cleanUrl
    setIpUrl(cleanUrl)

    const found = discoveredIpCameras.find((d) => d.suggestedUrl === url)
    const cleanId = `ip:${cleanUrl}`
    let existingName = ''
    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem(`${EXT_ID}:camera-names`)
        if (raw) {
          const aliases = JSON.parse(raw) as Record<string, string>
          existingName = aliases[cleanId] || aliases[cleanUrl] || aliases[url] || ''
        }
      }
    } catch { }
    if (!existingName) {
      const matchCam = allCameras.find(
        (c) => isSameCameraId(c.id, cleanId) || isSameCameraId(c.id, cleanUrl) || isSameCameraId(c.id, url)
      )
      if (
        matchCam &&
        matchCam.name &&
        matchCam.name !== t('cameras.defaultIpName') &&
        matchCam.name !== t('cameras.fallbackName')
      ) {
        existingName = matchCam.name
      }
    }
    if (existingName) {
      setIpName(existingName)
    } else if (found && (!ipName.trim() || ipName.trim() === t('cameras.defaultIpName'))) {
      setIpName(found.name)
    }
    if (found && isDiscoveredCameraActive(found)) {
      setModalError(t('cameras.addModal.alreadyRegistered'))
    } else {
      setModalError(null)
    }

    if (parsed.username) {
      setIpUsername(parsed.username)
    } else if (!ipUsername.trim()) {
      setIpUsername('admin')
    }

    if (parsed.password) {
      setIpPassword(parsed.password)
      credentialLookupSeq.current += 1
      setHasStoredPassword(false)
      return
    }

    setIpPassword('')
    setHasStoredPassword(false)
    if (rememberCredentials) {
      await loadStoredCredentialInfo(cleanUrl)
    }
  }

  // Reset the pending selection every time the modal (re)opens, so a
  // cancelled session never leaks cameras into the next one.
  useEffect(() => {
    if (!isOpen || !isActive) return
    setSelectedWebcamId('')
    setSelectedDiscoveredUrl('')
    setPendingWebcamIds([])
    setPendingIpDrafts([])
    setHelpTopic(null)
    setShowAdvanced(false)
    setModalError(null)
    setSubmitting(false)
    setShowPassword(false)
    setIpUrl('')
    setIpName('')
    setIpPassword('')
    setHasStoredPassword(false)
    credentialLookupSeq.current += 1
    sanitizeStoredCredentialData()

    try {
      localStorage.removeItem(`${EXT_ID}:ip-draft`)
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(`${EXT_ID}:camera-defaults`) : null
      const saved = raw
        ? (JSON.parse(raw) as {
            username?: unknown
            url?: unknown
            transport?: unknown
            previewWidth?: unknown
            codec?: unknown
            economyMode?: unknown
            remember?: unknown
          })
        : null
      if (saved && saved.remember) {
        const savedUsername =
          typeof saved.username === 'string' && saved.username.trim() ? saved.username.trim() : 'admin'
        setIpUsername(savedUsername)
        setIpPassword('')
        setIpTransport(saved.transport === 'tcp' ? 'tcp' : 'udp')
        setIpPreviewWidth(resolvePreviewWidth(saved.previewWidth))
        setIpCodec(resolveRtspCodec(saved.codec))
        setIpEconomyMode(resolveEconomyMode(saved.economyMode))
        setRememberCredentials(true)
        if (typeof saved.url === 'string' && saved.url) {
          void loadStoredCredentialInfo(saved.url)
        }
        return
      }
    } catch { }

    setIpUsername('admin')
    setIpPassword('')
    setHasStoredPassword(false)
    setIpTransport('udp')
    setIpPreviewWidth(PREVIEW_WIDTH_DEFAULT)
    setIpCodec(RTSP_CODEC_DEFAULT)
    setIpEconomyMode(true)
    setRememberCredentials(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, isActive])

  useEffect(() => {
    if (!isOpen || !isActive) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isOpen, isActive, onClose])

  if (!isOpen || !isActive) return null

  const removePendingWebcam = (id: string) => {
    setPendingWebcamIds((prev) => prev.filter((x) => x !== id))
  }

  const removePendingIp = (index: number) => {
    setPendingIpDrafts((prev) => prev.filter((_, i) => i !== index))
  }

  // Selecting a webcam only stages it — nothing is persisted until confirm.
  const handleSelectWebcam = (val: string) => {
    if (!val) return
    setPendingWebcamIds((prev) => (prev.includes(val) ? prev : [...prev, val]))
    setSelectedWebcamId('')
    void runCommand('warm_webcam', { cameraId: val }).catch(() => { })
  }

  const persistCameraDefaults = (
    defaults: {
      username?: string
      url?: string
      transport?: 'tcp' | 'udp'
      previewWidth?: number
      codec?: RtspCodec
      economyMode?: boolean
      remember?: boolean
    } | null
  ) => {
    try {
      if (typeof localStorage === 'undefined') return
      if (defaults && defaults.remember) {
        const { username, url, transport, previewWidth, codec, economyMode, remember } = defaults
        localStorage.setItem(
          `${EXT_ID}:camera-defaults`,
          JSON.stringify({ username, url, transport, previewWidth, codec, economyMode, remember })
        )
      } else {
        localStorage.removeItem(`${EXT_ID}:camera-defaults`)
      }
      localStorage.removeItem(`${EXT_ID}:ip-draft`)
    } catch { }
  }

  const handleToggleRememberCredentials = (checked: boolean) => {
    setRememberCredentials(checked)
    if (checked) {
      persistCameraDefaults({
        username: ipUsername,
        url: ipUrl.trim() ? parseCameraAuth(ipUrl.trim()).cleanUrl : undefined,
        transport: ipTransport,
        previewWidth: ipPreviewWidth,
        codec: ipCodec,
        remember: true
      })
      if (ipUrl.trim()) {
        void loadStoredCredentialInfo(parseCameraAuth(ipUrl.trim()).cleanUrl)
      }
    } else {
      persistCameraDefaults(null)
      credentialLookupSeq.current += 1
      setHasStoredPassword(false)
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.removeItem(`${EXT_ID}:camera-credentials-map`)
        }
      } catch { }
    }
  }

  const handleUsernameChange = (val: string) => {
    setIpUsername(val)
    if (rememberCredentials) {
      persistCameraDefaults({
        username: val,
        url: ipUrl.trim() ? parseCameraAuth(ipUrl.trim()).cleanUrl : undefined,
        transport: ipTransport,
        previewWidth: ipPreviewWidth,
        codec: ipCodec,
        remember: true
      })
    }
  }

  const handlePasswordChange = (val: string) => {
    setIpPassword(val)
    if (rememberCredentials) {
      persistCameraDefaults({
        username: ipUsername,
        url: ipUrl.trim() ? parseCameraAuth(ipUrl.trim()).cleanUrl : undefined,
        transport: ipTransport,
        previewWidth: ipPreviewWidth,
        codec: ipCodec,
        remember: true
      })
    }
  }

  const validateAndBuildIpDraft = (): IpCameraDraft | null => {
    const rawUrl = ipUrl.trim()
    if (!rawUrl) return null
    const parsed = parseCameraAuth(rawUrl)
    const cleanUrl = parsed.cleanUrl
    const username = (ipUsername.trim() || parsed.username || 'admin').trim()
    const password = ipPassword || parsed.password
    const id = `ip:${cleanUrl}`
    const cleanKey = credentialKey(cleanUrl)

    const isAlreadyActive = selectedCameraIds.some((sId) => {
      if (sId === id || sId === cleanUrl || sId === `ip:${cleanUrl}`) return true
      if (isSameCameraId(sId, id) || isSameCameraId(sId, cleanUrl)) return true
      const parsedSId = parseCameraAuth(sId.replace(/^ip:/, '')).cleanUrl
      return isSameCameraId(parsedSId, cleanUrl) || (cleanKey && credentialKey(parsedSId) === cleanKey)
    })
    if (isAlreadyActive) {
      setModalError(t('cameras.addModal.alreadyRegistered'))
      return null
    }

    const isAlreadyStaged = pendingIpDrafts.some((d) => {
      const itemClean = parseCameraAuth(d.url).cleanUrl
      return itemClean === cleanUrl || credentialKey(itemClean) === cleanKey
    })
    if (isAlreadyStaged) {
      setModalError(t('cameras.addModal.alreadyStaged'))
      return null
    }

    return {
      name: ipName.trim() || t('cameras.defaultIpName'),
      url: cleanUrl,
      ...(password || (rememberCredentials && (username || hasStoredPassword))
        ? { username, ...(password ? { password } : {}) }
        : {}),
      transport: ipTransport,
      previewWidth: ipPreviewWidth,
      ...(ipCodec !== 'h264' ? { codec: ipCodec } : {}),
      ...(ipEconomyMode === false ? { economyMode: false } : {})
    }
  }

  const handleStageIp = () => {
    const stagedDraft = validateAndBuildIpDraft()
    if (!stagedDraft) return
    if (rememberCredentials) {
      const parsed = parseCameraAuth(ipUrl.trim())
      const username = (ipUsername.trim() || parsed.username || 'admin').trim()
      persistCameraDefaults({
        username,
        url: stagedDraft.url,
        transport: ipTransport,
        previewWidth: ipPreviewWidth,
        codec: ipCodec,
        ...(ipEconomyMode === false ? { economyMode: false } : {}),
        remember: true
      })
    }
    setPendingIpDrafts((prev) => [...prev, stagedDraft])
    setIpUrl('')
    setIpName('')
    setSelectedDiscoveredUrl('')
    setIpPassword('')
    setHasStoredPassword(false)
    credentialLookupSeq.current += 1
    setModalError(null)
  }

  const pendingCount = pendingWebcamIds.length + pendingIpDrafts.length
  const hasUnsavedIpInput = ipUrl.trim() !== '' || ipName.trim() !== ''
  const hasUnsavedValidIp = isValidIpUrl(ipUrl)
  const effectivePendingCount = pendingCount + (hasUnsavedValidIp ? 1 : 0)

  const doConfirm = async (overrideWebcams?: string[], overrideIps?: IpCameraDraft[]) => {
    const webcamsToAdd = overrideWebcams ?? pendingWebcamIds
    const ipsToAdd = overrideIps ?? pendingIpDrafts
    if (webcamsToAdd.length + ipsToAdd.length === 0) return
    setSubmitting(true)
    setModalError(null)
    try {
      await Promise.race([
        onConfirm(webcamsToAdd, ipsToAdd),
        new Promise<never>((_, reject) => {
          const timer = setTimeout(
            () => reject(new Error(t('cameras.addModal.addTimeout'))),
            COMMAND_TIMEOUT_MS
          )
          if (typeof timer.unref === 'function') timer.unref()
        })
      ])
    } catch (err) {
      setModalError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleConfirm = async () => {
    if (hasUnsavedValidIp) {
      const draftItem = validateAndBuildIpDraft()
      if (!draftItem) return
      const nextIps = [...pendingIpDrafts, draftItem]
      if (rememberCredentials) {
        const parsed = parseCameraAuth(ipUrl.trim())
        const username = (ipUsername.trim() || parsed.username || 'admin').trim()
        persistCameraDefaults({
          username,
          url: draftItem.url,
          transport: ipTransport,
          previewWidth: ipPreviewWidth,
          codec: ipCodec,
          economyMode: ipEconomyMode,
          remember: true
        })
      }
      await doConfirm(pendingWebcamIds, nextIps)
      return
    }
    if (pendingCount === 0) {
      if (hasUnsavedIpInput) {
        setModalError(t('cameras.addModal.invalidUrl'))
      }
      return
    }
    await doConfirm()
  }

  const webcamOptions: CustomSelectOption[] = webcamCameras
    .filter((cam) => !selectedCameraIds.includes(cam.id) && !pendingWebcamIds.includes(cam.id))
    .map((cam) => ({
      value: cam.id,
      label: formatCameraName(cam.name, cam.source, t),
      badge: t('cameras.addModal.available')
    }))

  const activeWebcamCount = webcamCameras.length - webcamOptions.length

  const resolveSavedAlias = (cam: { id: string; ip: string; suggestedUrl: string }): string => {
    const cleanUrl = parseCameraAuth(cam.suggestedUrl || '').cleanUrl.trim()
    const cleanId = cleanUrl ? `ip:${cleanUrl}` : ''
    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem(`${EXT_ID}:camera-names`)
        if (raw) {
          const aliases = JSON.parse(raw) as Record<string, string>
          const direct = aliases[cleanId] || aliases[cleanUrl] || aliases[cam.suggestedUrl] || aliases[cam.id]
          if (direct) return direct
        }
      }
    } catch { }
    const matchCam = allCameras.find(
      (c) =>
        isSameCameraId(c.id, cam.id) ||
        (cleanId && isSameCameraId(c.id, cleanId)) ||
        (cleanUrl && isSameCameraId(c.id, cleanUrl)) ||
        (cam.ip && (c.id.includes(`://${cam.ip}:`) || c.id.includes(`://${cam.ip}/`)))
    )
    if (
      matchCam?.name &&
      matchCam.name !== t('cameras.defaultIpName') &&
      matchCam.name !== t('cameras.fallbackName')
    ) {
      return matchCam.name
    }
    return ''
  }

  const discoveredOptions: CustomSelectOption[] = discoveredIpCameras.map((cam) => {
    const isCamActive = isDiscoveredCameraActive(cam)
    const savedAlias = resolveSavedAlias(cam)
    const rawName = (savedAlias || cam.name || '').trim()
    const baseName = rawName.replace(new RegExp(`\\s*\\(${cam.ip.replace(/\./g, '\\.')}\\)\\s*$`), '').trim() || rawName
    const extraHint =
      cam.location && cam.location.toLowerCase() !== baseName.toLowerCase()
        ? cam.location
        : cam.hardware && cam.hardware.toLowerCase() !== baseName.toLowerCase()
          ? cam.hardware
          : !savedAlias && cam.mac
            ? cam.mac.slice(-5).toUpperCase()
            : ''
    const label = extraHint
      ? `${baseName} · ${extraHint} (${cam.ip})`
      : baseName.includes(cam.ip)
        ? baseName
        : `${baseName} (${cam.ip})`
    return {
      value: cam.suggestedUrl,
      label,
      badge: isCamActive ? t('cameras.addModal.activeBadge') : cam.protocol === 'rtsp' ? 'RTSP' : 'ONVIF',
      badgeVariant: isCamActive ? 'success' : 'default'
    }
  })

  const toggleHelp = (topic: Exclude<HelpTopic, null>) => {
    setHelpTopic((prev) => (prev === topic ? null : topic))
  }

  const helpText =
    helpTopic === 'tcp'
      ? t('cameras.addModal.transportTcpHelp')
      : helpTopic === 'udp'
        ? t('cameras.addModal.transportUdpHelp')
        : helpTopic === 'economy'
          ? t('cameras.addModal.economyModeHelp')
          : helpTopic === 'previewWidth'
            ? t('cameras.addModal.previewWidthHelp')
            : helpTopic === 'codec'
              ? t('cameras.addModal.codecHelp')
              : null

  const modalContent = (
    <div className="absolute inset-0 z-[100] flex flex-col bg-bg pointer-events-auto overflow-hidden">
      <style>{MODAL_CSS}</style>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="vision-camera-dialog-title"
        className="mv-addcam-canvas flex-1 min-h-0 flex flex-col bg-bg"
      >
        {/* Clean Borderless Header + Floating Tabs */}
        <header className="bg-bg shrink-0">
          <div className="mv-canvas-inner">
            <div className="flex items-start justify-between gap-4 pt-4 pb-2.5">
              <div className="min-w-0">
                <h2
                  id="vision-camera-dialog-title"
                  className="text-lg font-semibold text-text tracking-tight truncate"
                >
                  {t('cameras.addModal.title')}
                </h2>
                <p className="text-xs text-text-muted mt-0.5 truncate">
                  {t('cameras.addModal.subtitle')}
                </p>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label={t('common.close')}
                className="w-8 h-8 rounded-full bg-transparent hover:bg-input text-text-muted hover:text-text flex items-center justify-center shrink-0 transition-colors cursor-pointer"
              >
                <svg
                  className="w-4 h-4"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M18 6L6 18M6 6l12 12" />
                </svg>
              </button>
            </div>

            <div role="tablist" className="flex items-center gap-1.5 pb-1">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'webcam'}
                onClick={() => setActiveTab('webcam')}
                className={`mv-addcam-tab text-xs flex items-center gap-2 transition-colors cursor-pointer ${
                  activeTab === 'webcam'
                    ? 'text-text font-semibold'
                    : 'text-text-muted hover:text-text font-medium'
                }`}
              >
                <span>{t('cameras.addModal.webcamTab')}</span>
                <span className="mv-tab-count">{webcamCameras.length}</span>
                {activeTab === 'webcam' && <span aria-hidden="true" className="mv-addcam-tab-bar" />}
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'ip'}
                onClick={() => setActiveTab('ip')}
                className={`mv-addcam-tab text-xs flex items-center gap-2 transition-colors cursor-pointer ${
                  activeTab === 'ip'
                    ? 'text-text font-semibold'
                    : 'text-text-muted hover:text-text font-medium'
                }`}
              >
                <span>{t('cameras.addModal.ipTab')}</span>
                <span className="mv-tab-count">{ipCameras.length}</span>
                {activeTab === 'ip' && <span aria-hidden="true" className="mv-addcam-tab-bar" />}
              </button>
            </div>
          </div>
        </header>

        {/* Flat, Clean Single-Column Workbench Body */}
        <div className="mv-form-body flex-1 min-h-0 overflow-y-auto custom-scrollbar">
          <div className="mv-canvas-inner py-2.5">
            {activeTab === 'webcam' && (
              <div className="space-y-3 py-0.5 overflow-visible">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold text-text">
                    {t('cameras.addModal.webcamAvailable')}
                  </h3>
                  <span className="text-[11px] text-text-muted tabular-nums">
                    {t('cameras.addModal.webcamAvailableCount', {
                      available: webcamOptions.length,
                      active: activeWebcamCount
                    })}
                  </span>
                </div>
                <p className="text-xs text-text-muted leading-relaxed">
                  {t('cameras.addModal.webcamSectionDesc')}
                </p>

                {webcamCameras.length === 0 ? (
                  <p className="text-xs text-text-muted pt-1">
                    {t('cameras.addModal.noWebcam')}
                  </p>
                ) : webcamOptions.length === 0 ? (
                  <p className="text-xs text-text-muted pt-1">
                    {t('cameras.addModal.allSelected')}
                  </p>
                ) : (
                  <div style={{ maxWidth: '520px' }} className="relative overflow-visible z-30 pt-0.5">
                    <CustomSelect
                      value={selectedWebcamId}
                      onChange={handleSelectWebcam}
                      options={webcamOptions}
                      placeholder={t('cameras.addModal.selectWebcam')}
                      size="sm"
                      direction="down"
                      className="w-full"
                    />
                    <p className="text-[11px] text-text-muted mt-1.5">{t('cameras.addModal.selectToAdd')}</p>
                  </div>
                )}
              </div>
            )}

            {activeTab === 'ip' && (
              <div className="space-y-3.5">
                {/* Auto-discovery on local network (dropdown stays unlocked, calm signal indicator while scanning) */}
                <div>
                  <div className="flex items-center justify-between gap-2 mb-1.5">
                    <div className="inline-flex items-center gap-1.5">
                      <label className="text-[11px] font-medium text-text-muted">
                        {t('cameras.addModal.networkCamerasAvailable')}
                      </label>
                      {isDiscovering ? (
                        <span
                          aria-label={t('cameras.addModal.searchingNetwork')}
                          title={t('cameras.addModal.searchingNetwork')}
                          className="inline-flex items-center text-text-muted/80 animate-pulse"
                        >
                          <svg
                            className="w-3.5 h-3.5"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            aria-hidden="true"
                          >
                            <path d="M5 12.55a11 11 0 0 1 14.08 0" />
                            <path d="M1.42 9a16 16 0 0 1 21.16 0" />
                            <path d="M8.53 16.11a6 6 0 0 1 6.95 0" />
                            <line x1="12" y1="20" x2="12.01" y2="20" />
                          </svg>
                        </span>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      disabled={isDiscovering}
                      onClick={() => void fetchDiscoveredCameras()}
                      className="inline-flex items-center gap-1.5 text-[11px] text-text-muted hover:text-text transition-opacity cursor-pointer disabled:opacity-50 disabled:cursor-default"
                      title={t('cameras.addModal.refreshDiscovery')}
                    >
                      <svg
                        className="w-3 h-3"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                      >
                        <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                        <path d="M3 3v5h5" />
                        <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
                        <path d="M21 21v-5h-5" />
                      </svg>
                      <span>{t('cameras.addModal.refreshDiscovery')}</span>
                    </button>
                  </div>

                  <div className="relative overflow-visible z-30">
                    <CustomSelect
                      value={selectedDiscoveredUrl}
                      onChange={handleSelectDiscoveredCamera}
                      options={discoveredOptions}
                      placeholder={t('cameras.addModal.selectDiscoveredCamera')}
                      emptyText={
                        isDiscovering
                          ? t('cameras.addModal.searchingNetwork')
                          : t('cameras.addModal.noNetworkCamerasTitle')
                      }
                      size="sm"
                      direction="down"
                      className="w-full"
                    />
                  </div>
                </div>

                {/* Manual URL & Credentials (flat, directly on canvas) */}
                <div className="space-y-3">
                  <div>
                    <div className="flex items-center justify-between gap-2 mb-1.5">
                      <label htmlFor="vision-ip-url" className="text-[11px] font-medium text-text-muted">
                        {t('cameras.addModal.urlLabel')}
                      </label>
                      {hasUnsavedValidIp && pendingCount === 0 ? (
                        <span
                          style={{ color: 'rgb(var(--success))' }}
                          className="text-[11px] font-medium flex items-center gap-1.5"
                        >
                          <span
                            className="w-1.5 h-1.5 rounded-full shrink-0"
                            style={{ backgroundColor: 'rgb(var(--success))' }}
                          />
                          <span>{t('cameras.addModal.readyOnConfirm')}</span>
                        </span>
                      ) : null}
                    </div>
                    <input
                      id="vision-ip-url"
                      value={ipUrl}
                      onChange={(e) => {
                        const val = e.target.value
                        credentialLookupSeq.current += 1
                        setHasStoredPassword(false)
                        if (val.includes('@')) {
                          const parsed = parseCameraAuth(val)
                          setIpUrl(parsed.cleanUrl)
                          if (parsed.username) setIpUsername(parsed.username)
                          if (parsed.password) setIpPassword(parsed.password)
                        } else {
                          setIpUrl(val)
                        }
                        if (selectedDiscoveredUrl && val !== selectedDiscoveredUrl) {
                          setSelectedDiscoveredUrl('')
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && ipUrl.trim()) {
                          e.preventDefault()
                          handleStageIp()
                        }
                      }}
                      onBlur={() => {
                        if (ipUrl.trim()) {
                          const cleanUrl = parseCameraAuth(ipUrl.trim()).cleanUrl
                          if (rememberCredentials) {
                            void loadStoredCredentialInfo(cleanUrl)
                          }
                          if (!ipName.trim()) {
                            const cleanId = `ip:${cleanUrl}`
                            let existingName = ''
                            try {
                              if (typeof localStorage !== 'undefined') {
                                const raw = localStorage.getItem(`${EXT_ID}:camera-names`)
                                if (raw) {
                                  const aliases = JSON.parse(raw) as Record<string, string>
                                  existingName = aliases[cleanId] || aliases[cleanUrl] || ''
                                }
                              }
                            } catch { }
                            if (!existingName) {
                              const matchCam = allCameras.find(
                                (c) => isSameCameraId(c.id, cleanId) || isSameCameraId(c.id, cleanUrl)
                              )
                              if (
                                matchCam &&
                                matchCam.name &&
                                matchCam.name !== t('cameras.defaultIpName') &&
                                matchCam.name !== t('cameras.fallbackName')
                              ) {
                                existingName = matchCam.name
                              }
                            }
                            if (existingName) setIpName(existingName)
                          }
                        }
                      }}
                      placeholder={t('cameras.addModal.urlPlaceholder')}
                      className={`mv-input ${ipUrl ? 'mv-input-mono' : ''}`}
                    />
                  </div>

                  <div className="mv-field-row-3">
                    <div>
                      <label htmlFor="vision-ip-name" className="block text-[11px] font-medium text-text-muted mb-1.5">
                        {t('cameras.addModal.nameLabel')}{' '}
                        <span className="text-text-muted/60 font-normal">{t('cameras.addModal.nameOptional')}</span>
                      </label>
                      <input
                        id="vision-ip-name"
                        value={ipName}
                        onChange={(e) => setIpName(e.target.value)}
                        placeholder={t('cameras.addModal.namePlaceholder')}
                        className="mv-input"
                      />
                    </div>

                    <div>
                      <label htmlFor="vision-ip-username" className="block text-[11px] font-medium text-text-muted mb-1.5">
                        {t('cameras.addModal.usernameLabel')}
                      </label>
                      <input
                        id="vision-ip-username"
                        value={ipUsername}
                        onChange={(e) => handleUsernameChange(e.target.value)}
                        placeholder={t('cameras.addModal.usernamePlaceholder')}
                        className="mv-input"
                      />
                    </div>

                    <div>
                      <div className="flex items-center justify-between gap-2 mb-1.5">
                        <label htmlFor="vision-ip-password" className="block text-[11px] font-medium text-text-muted">
                          {t('cameras.addModal.passwordLabel')}
                        </label>
                        {hasStoredPassword && !ipPassword ? (
                          <span className="text-[10px] font-normal text-text-muted">
                            {t('monitoring.prefilled').trim()}
                          </span>
                        ) : null}
                      </div>
                      <div className="relative">
                        <input
                          id="vision-ip-password"
                          type={showPassword ? 'text' : 'password'}
                          value={ipPassword}
                          onChange={(e) => handlePasswordChange(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && ipUrl.trim()) {
                              e.preventDefault()
                              handleStageIp()
                            }
                          }}
                          placeholder={t('cameras.addModal.passwordPlaceholder')}
                          className="mv-input mv-input-pass"
                        />
                        <button
                          type="button"
                          onClick={() => setShowPassword((prev) => !prev)}
                          aria-label={t(showPassword ? 'cameras.addModal.hidePassword' : 'cameras.addModal.showPassword')}
                          className="absolute right-2 top-1/2 -translate-y-1/2 text-text-muted hover:text-text p-1 text-xs cursor-pointer"
                        >
                          {showPassword ? (
                            <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                              <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" />
                              <line x1="1" y1="1" x2="23" y2="23" />
                            </svg>
                          ) : (
                            <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                              <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                              <circle cx="12" cy="12" r="3" />
                            </svg>
                          )}
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <label className="mv-check-label">
                      <input
                        type="checkbox"
                        checked={rememberCredentials}
                        onChange={(e) => handleToggleRememberCredentials(e.target.checked)}
                        className="mv-sr-only"
                      />
                      <span
                        aria-hidden="true"
                        className={`mv-check-box ${rememberCredentials ? 'mv-check-box-checked' : ''}`}
                      >
                        {rememberCredentials ? (
                          <svg
                            className="w-2.5 h-2.5"
                            viewBox="0 0 12 12"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <polyline points="2.5 6.2 5 8.7 9.5 3.5" />
                          </svg>
                        ) : null}
                      </span>
                      <span>{t('cameras.addModal.rememberIp')}</span>
                    </label>

                    <button
                      type="button"
                      disabled={!ipUrl.trim()}
                      onClick={handleStageIp}
                      className="mv-btn-secondary inline-flex items-center gap-1.5"
                    >
                      <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M12 5v14M5 12h14" />
                      </svg>
                      <span>{t('cameras.addModal.addToSelection')}</span>
                    </button>
                  </div>
                </div>

                {/* Collapsible advanced settings dropdown (flat, directly on canvas) */}
                <div className="pt-1">
                  <button
                    type="button"
                    aria-expanded={showAdvanced}
                    onClick={() => setShowAdvanced((v) => !v)}
                    className="w-full flex items-center justify-between gap-3 py-1.5 text-left text-text-muted hover:text-text transition-colors cursor-pointer"
                  >
                    <span className="inline-flex items-center gap-1.5 text-xs font-medium">
                      <svg
                        className={`w-3.5 h-3.5 transition-transform duration-150 ${showAdvanced ? 'rotate-90' : ''}`}
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <polyline points="9 18 15 12 9 6" />
                      </svg>
                      <span>{t('cameras.addModal.advancedSection')}</span>
                    </span>
                    <span className="text-[11px] text-text-muted/70 tabular-nums">
                      {ipTransport.toUpperCase()} · {ipPreviewWidth} · {ipCodec.toUpperCase()}
                    </span>
                  </button>

                  {showAdvanced && (
                    <div className="pt-2.5 space-y-2.5">
                      <div className="mv-ip-opts-3 items-end">
                        <div>
                          <span id="vision-ip-transport-label" className="block text-[11px] font-medium text-text-muted mb-1.5">
                            {t('cameras.addModal.transportLabel')}
                          </span>
                          <div role="radiogroup" aria-labelledby="vision-ip-transport-label" className="mv-seg-group">
                            {(['udp', 'tcp'] as const).map((mode) => {
                              const selected = ipTransport === mode
                              const helpActive = helpTopic === mode
                              return (
                                <div
                                  key={mode}
                                  className={`mv-seg-item ${selected ? 'mv-seg-item-active' : ''}`}
                                >
                                  <label className="mv-seg-label">
                                    <input
                                      type="radio"
                                      name="vision-ip-transport"
                                      value={mode}
                                      checked={selected}
                                      onChange={() => setIpTransport(mode)}
                                      className="mv-sr-only"
                                    />
                                    <span>
                                      {t(mode === 'tcp' ? 'cameras.addModal.transportTcp' : 'cameras.addModal.transportUdp')}
                                    </span>
                                  </label>
                                  <button
                                    type="button"
                                    onClick={() => toggleHelp(mode)}
                                    aria-label={t('cameras.addModal.transportHelpAbout', { mode: mode.toUpperCase() })}
                                    aria-expanded={helpActive}
                                    className={`mv-help-btn ${helpActive ? 'mv-help-btn-active' : ''}`}
                                  >
                                    ?
                                  </button>
                                </div>
                              )
                            })}
                          </div>
                        </div>

                        <div>
                          <div className="flex items-center justify-between gap-1 mb-1.5">
                            <label htmlFor="vision-ip-preview-width" className="text-[11px] font-medium text-text-muted truncate">
                              {t('cameras.addModal.previewWidthLabel')}
                            </label>
                            <button
                              type="button"
                              onClick={() => toggleHelp('previewWidth')}
                              aria-label={t('cameras.addModal.previewWidthHelp')}
                              aria-expanded={helpTopic === 'previewWidth'}
                              className={`mv-help-btn ${helpTopic === 'previewWidth' ? 'mv-help-btn-active' : ''}`}
                            >
                              ?
                            </button>
                          </div>
                          <div className="mv-select-wrap">
                            <select
                              id="vision-ip-preview-width"
                              value={ipPreviewWidth}
                              onChange={(e) => setIpPreviewWidth(resolvePreviewWidth(Number(e.target.value)))}
                              className="mv-input mv-select"
                            >
                              {PREVIEW_WIDTH_OPTIONS.map((width) => (
                                <option key={width} value={width}>
                                  {t(`cameras.addModal.previewWidth${width}`)}
                                </option>
                              ))}
                            </select>
                            <svg
                              aria-hidden="true"
                              className="mv-select-chevron w-3.5 h-3.5"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.2"
                            >
                              <polyline points="6 9 12 15 18 9" />
                            </svg>
                          </div>
                        </div>

                        <div>
                          <div className="flex items-center justify-between gap-1 mb-1.5">
                            <label htmlFor="vision-ip-codec" className="text-[11px] font-medium text-text-muted truncate">
                              {t('cameras.addModal.codecLabel')}
                            </label>
                            <button
                              type="button"
                              onClick={() => toggleHelp('codec')}
                              aria-label={t('cameras.addModal.codecHelp')}
                              aria-expanded={helpTopic === 'codec'}
                              className={`mv-help-btn ${helpTopic === 'codec' ? 'mv-help-btn-active' : ''}`}
                            >
                              ?
                            </button>
                          </div>
                          <div className="mv-select-wrap">
                            <select
                              id="vision-ip-codec"
                              value={ipCodec}
                              onChange={(e) => setIpCodec(resolveRtspCodec(e.target.value))}
                              className="mv-input mv-select"
                            >
                              <option value="h264">{t('cameras.addModal.codecH264')}</option>
                              <option value="h265">{t('cameras.addModal.codecH265')}</option>
                            </select>
                            <svg
                              aria-hidden="true"
                              className="mv-select-chevron w-3.5 h-3.5"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.2"
                            >
                              <polyline points="6 9 12 15 18 9" />
                            </svg>
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 pt-0.5">
                        <button
                          id="vision-ip-economy"
                          type="button"
                          role="switch"
                          aria-checked={ipEconomyMode}
                          onClick={() => setIpEconomyMode((v) => !v)}
                          style={{
                            backgroundColor: ipEconomyMode ? 'rgb(var(--accent))' : 'rgb(var(--text-primary) / 0.16)'
                          }}
                          className="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors cursor-pointer"
                        >
                          <span
                            style={{
                              backgroundColor: 'var(--color-bg-main)',
                              transform: ipEconomyMode ? 'translateX(18px)' : 'translateX(2px)',
                              transition: 'transform 150ms ease'
                            }}
                            className="inline-block h-3.5 w-3.5 rounded-full shadow-sm"
                          />
                        </button>
                        <label
                          htmlFor="vision-ip-economy"
                          className="text-xs font-medium text-text-muted cursor-pointer select-none"
                        >
                          {t('cameras.addModal.economyModeLabel')}
                        </label>
                        <button
                          type="button"
                          onClick={() => toggleHelp('economy')}
                          aria-label={t('cameras.addModal.economyModeLabel')}
                          aria-expanded={helpTopic === 'economy'}
                          className={`mv-help-btn ${helpTopic === 'economy' ? 'mv-help-btn-active' : ''}`}
                        >
                          ?
                        </button>
                      </div>

                      {helpText ? (
                        <p
                          role="status"
                          style={{
                            backgroundColor: 'rgb(var(--text-primary) / 0.05)'
                          }}
                          className="rounded-xl px-3.5 py-2 text-[11px] leading-relaxed text-text-muted"
                        >
                          {helpText}
                        </p>
                      ) : null}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Single-Line Docked Review Staging Tray — renders only when cameras are queued */}
        {pendingCount > 0 && (
          <section
            aria-label={t('cameras.addModal.review')}
            className="shrink-0 bg-card/40"
          >
            <div className="mv-canvas-inner py-2 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 min-w-0">
                <h3 className="text-xs font-semibold text-text shrink-0">
                  {t('cameras.addModal.review')}
                </h3>
                <ul className="flex flex-wrap items-center gap-1.5">
                  {pendingWebcamIds.map((id) => {
                    const cam = webcamCameras.find((c) => c.id === id)
                    const displayName = cam?.name || id
                    return (
                      <li key={id} className="mv-review-chip">
                        <span className="text-xs text-text font-medium truncate">
                          {displayName}
                        </span>
                        <button
                          type="button"
                          onClick={() => removePendingWebcam(id)}
                          aria-label={t('cameras.addModal.removeFromSelection', { name: displayName })}
                          className="p-0.5 rounded text-text-muted hover:text-text hover:bg-input shrink-0 transition-colors cursor-pointer"
                        >
                          <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
                            <path d="M18 6L6 18M6 6l12 12" />
                          </svg>
                        </button>
                      </li>
                    )
                  })}
                  {pendingIpDrafts.map((draft, i) => (
                    <li key={`ip-${draft.url}-${i}`} className="mv-review-chip">
                      <span className="text-xs text-text font-medium truncate">
                        {draft.name || draft.url}
                      </span>
                      <span className="text-[10px] font-medium text-text-muted shrink-0">
                        {draft.transport.toUpperCase()}
                      </span>
                      <button
                        type="button"
                        onClick={() => removePendingIp(i)}
                        aria-label={t('cameras.addModal.removeFromSelection', { name: draft.name || draft.url })}
                        className="p-0.5 rounded text-text-muted hover:text-text hover:bg-input shrink-0 transition-colors cursor-pointer"
                      >
                        <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
                          <path d="M18 6L6 18M6 6l12 12" />
                        </svg>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
              <span className="text-[11px] text-text-muted tabular-nums shrink-0">
                {pendingCount} {pendingCount === 1 ? t('cameras.addModal.cameraOne') : t('cameras.addModal.cameraOther')}
              </span>
            </div>
          </section>
        )}

        {/* Clean Borderless Footer */}
        <footer className="shrink-0 bg-bg">
          <div className="mv-canvas-inner py-2.5 flex flex-col gap-2">
            {modalError ? (
              <p
                role="alert"
                style={{
                  backgroundColor: 'rgb(var(--error) / 0.12)',
                  color: 'rgb(var(--error))'
                }}
                className="w-full text-xs rounded-xl px-3.5 py-2.5 text-left leading-relaxed"
              >
                {modalError}
              </p>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-xs text-text-muted">
                {hasUnsavedValidIp ? t('cameras.addModal.addHint') : ''}
              </span>
              <div className="flex items-center gap-2 ml-auto">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-full hover:bg-input text-text-muted hover:text-text px-4 py-2 text-xs font-medium transition-colors cursor-pointer"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="button"
                  disabled={submitting || effectivePendingCount === 0}
                  onClick={() => void handleConfirm()}
                  className={`rounded-full px-5 py-2 text-xs font-semibold transition-opacity ${
                    effectivePendingCount === 0 || submitting
                      ? 'bg-input/50 text-text-muted/50 cursor-not-allowed'
                      : 'bg-text text-bg hover:opacity-90 cursor-pointer'
                  }`}
                >
                  {submitting
                    ? t('cameras.addModal.adding')
                    : effectivePendingCount === 0
                      ? t('cameras.addModal.noneSelected')
                      : effectivePendingCount === 1
                        ? t('cameras.addModal.confirmOne')
                        : t('cameras.addModal.confirmMany', { count: effectivePendingCount })}
                </button>
              </div>
            </div>
          </div>
        </footer>
      </div>
    </div>
  )

  const portalTarget = sdk.ui?.overlayRoot?.()
  return portalTarget ? createPortal(modalContent, portalTarget) : modalContent
}

export default AddCameraModal
