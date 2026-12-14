import { useCallback, useEffect, useState } from 'react'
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
import { extractRtspHost } from '../vision/freeze-recovery'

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

interface StoredCameraCredential {
  username?: string
  password?: string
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

function getStoredCameraCredentialsMap(): Record<string, StoredCameraCredential> {
  try {
    if (typeof localStorage === 'undefined') return {}
    const raw = localStorage.getItem(`${EXT_ID}:camera-credentials-map`)
    return raw ? (JSON.parse(raw) as Record<string, StoredCameraCredential>) : {}
  } catch {
    return {}
  }
}

function saveStoredCameraCredential(url: string, cred: StoredCameraCredential): void {
  try {
    if (typeof localStorage === 'undefined' || !url) return
    const clean = parseCameraAuth(url).cleanUrl.trim()
    const host = extractRtspHost(clean)
    const map = getStoredCameraCredentialsMap()
    if (clean) map[clean] = cred
    if (host) map[host] = cred
    localStorage.setItem(`${EXT_ID}:camera-credentials-map`, JSON.stringify(map))
  } catch { }
}

function findStoredCameraCredential(url: string): StoredCameraCredential | null {
  try {
    if (!url) return null
    const clean = parseCameraAuth(url).cleanUrl.trim()
    const host = extractRtspHost(clean)
    const map = getStoredCameraCredentialsMap()
    if (clean && map[clean]) return map[clean]
    if (host && map[host]) return map[host]
    if (host) {
      for (const [k, v] of Object.entries(map)) {
        if (k.includes(`://${host}:`) || k.includes(`://${host}/`) || k === host) {
          return v
        }
      }
    }
    return null
  } catch {
    return null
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
  width: min(760px, 100%);
  margin: 0 auto;
  padding-left: 1.5rem;
  padding-right: 1.5rem;
}
.mv-form-body {
  container-type: inline-size;
}
.mv-addcam-tab {
  position: relative;
  padding: 0.625rem 0;
}
.mv-addcam-tab-bar {
  position: absolute;
  left: 0;
  right: 0;
  bottom: -1px;
  height: 2px;
  border-radius: 9999px;
  background-color: rgb(var(--accent));
}
.mv-tab-count {
  font-size: 11px;
  line-height: 1;
  padding: 3px 6px;
  border-radius: 9999px;
  background-color: rgb(var(--bg-input));
  color: rgb(var(--text-muted));
  font-variant-numeric: tabular-nums;
}
.mv-panel {
  background-color: rgb(var(--bg-card));
  border: 1px solid rgb(var(--border) / 0.75);
  border-radius: 12px;
  padding: 0.95rem 1.05rem;
  box-shadow: 0 1px 2px rgb(0 0 0 / 0.03);
}
.mv-input {
  width: 100%;
  height: 36px;
  background-color: rgb(var(--bg-card));
  border: 1px solid rgb(var(--border) / 0.85);
  border-radius: 8px;
  padding: 0 0.75rem;
  font-size: 12.5px;
  color: rgb(var(--text-primary));
  box-shadow: 0 1px 2px rgb(0 0 0 / 0.03);
  transition: border-color 150ms ease, box-shadow 150ms ease, background-color 150ms ease;
}
.mv-input::placeholder {
  color: rgb(var(--text-muted) / 0.68);
}
.mv-input:hover:not(:disabled) {
  border-color: rgb(var(--text-muted) / 0.45);
}
.mv-input:focus {
  outline: none;
  border-color: rgb(var(--accent) / 0.75);
  box-shadow: 0 0 0 3px rgb(var(--accent) / 0.12);
}
.mv-input:disabled {
  opacity: 0.6;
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
  right: 0.625rem;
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
  height: 36px;
  padding: 3px;
  border-radius: 9px;
  background-color: rgb(var(--bg-input));
  border: 1px solid rgb(var(--border) / 0.75);
}
.mv-seg-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.25rem;
  border-radius: 6px;
  padding: 0 0.35rem 0 0.6rem;
  color: rgb(var(--text-muted));
  transition: background-color 150ms ease, color 150ms ease, box-shadow 150ms ease;
  min-width: 0;
}
.mv-seg-item-active {
  background-color: rgb(var(--bg-card));
  color: rgb(var(--text-primary));
  box-shadow: 0 1px 2px rgb(0 0 0 / 0.08), 0 0 0 1px rgb(var(--border) / 0.6);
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
  border: 1px solid rgb(var(--border) / 0.85);
  background-color: rgb(var(--bg-input) / 0.65);
  color: rgb(var(--text-muted));
  font-size: 10px;
  font-weight: 600;
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  cursor: pointer;
  transition: border-color 150ms ease, background-color 150ms ease, color 150ms ease;
}
.mv-help-btn:hover {
  border-color: rgb(var(--text-muted) / 0.55);
  color: rgb(var(--text-primary));
}
.mv-help-btn-active {
  border-color: rgb(var(--accent) / 0.7);
  background-color: rgb(var(--accent) / 0.14);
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
  border: 1px solid rgb(var(--border) / 0.9);
  background-color: rgb(var(--bg-card));
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  transition: border-color 150ms ease, background-color 150ms ease, box-shadow 150ms ease;
}
.mv-check-box-checked {
  background-color: rgb(var(--accent));
  border-color: rgb(var(--accent));
  color: rgb(var(--bg-main));
}
.mv-check-label:has(input:focus-visible) .mv-check-box {
  box-shadow: 0 0 0 3px rgb(var(--accent) / 0.18);
}
.mv-btn-secondary {
  background-color: rgb(var(--bg-card));
  border: 1px solid rgb(var(--border) / 0.85);
  color: rgb(var(--text-primary));
  border-radius: 8px;
  padding: 0.45rem 0.85rem;
  font-size: 12px;
  font-weight: 500;
  box-shadow: 0 1px 2px rgb(0 0 0 / 0.03);
  transition: border-color 150ms ease, background-color 150ms ease, opacity 150ms ease;
  cursor: pointer;
}
.mv-btn-secondary:hover:not(:disabled) {
  border-color: rgb(var(--text-muted) / 0.5);
  background-color: rgb(var(--bg-input) / 0.5);
}
.mv-btn-secondary:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.mv-review-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.375rem;
  background-color: rgb(var(--bg-card));
  border: 1px solid rgb(var(--border) / 0.75);
  border-radius: 8px;
  padding: 0.25rem 0.35rem 0.25rem 0.625rem;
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
    grid-template-columns: minmax(0, 1.25fr) minmax(0, 0.85fr) minmax(0, 1fr);
    gap: 0.75rem;
  }
  .mv-ip-opts-3 {
    grid-template-columns: minmax(0, 1.05fr) minmax(0, 0.95fr) minmax(0, 1.3fr);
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
  const [showPassword, setShowPassword] = useState(false)
  const [ipTransport, setIpTransport] = useState<'tcp' | 'udp'>('udp')
  const [ipPreviewWidth, setIpPreviewWidth] = useState<number>(PREVIEW_WIDTH_DEFAULT)
  const [ipCodec, setIpCodec] = useState<RtspCodec>(RTSP_CODEC_DEFAULT)
  const [ipEconomyMode, setIpEconomyMode] = useState<boolean>(true)
  const [helpTopic, setHelpTopic] = useState<HelpTopic>(null)
  const [rememberCredentials, setRememberCredentials] = useState(false)
  const [modalError, setModalError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [clearingCache, setClearingCache] = useState(false)
  const [clearCacheSuccess, setClearCacheSuccess] = useState(false)
  const [discoveredIpCameras, setDiscoveredIpCameras] = useState<
    Array<{ id: string; name: string; ip: string; suggestedUrl: string }>
  >([])
  const [isDiscovering, setIsDiscovering] = useState(false)
  const [selectedDiscoveredUrl, setSelectedDiscoveredUrl] = useState('')

  const webcamCameras = allCameras.filter((c) => c.source === 'webcam')
  const ipCameras = allCameras.filter((c) => c.source === 'ip')

  const fetchDiscoveredCameras = useCallback(async () => {
    setIsDiscovering(true)
    try {
      const res = await runCommand<{
        ok: boolean
        cameras?: Array<{ id: string; name: string; ip: string; suggestedUrl: string }>
      }>('discover_cameras', { timeoutMs: 2500 })
      if (res?.cameras && Array.isArray(res.cameras)) {
        setDiscoveredIpCameras(res.cameras)
      }
    } catch {
    } finally {
      setIsDiscovering(false)
    }
  }, [runCommand])

  useEffect(() => {
    if (isOpen && isActive && activeTab === 'ip') {
      void fetchDiscoveredCameras()
    }
  }, [isOpen, isActive, activeTab, fetchDiscoveredCameras])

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
      return
    }

    if (rememberCredentials) {
      const localCred = findStoredCameraCredential(url) || findStoredCameraCredential(cleanUrl)
      if (localCred && (localCred.password !== undefined || localCred.username)) {
        if (localCred.username) setIpUsername(localCred.username)
        setIpPassword(localCred.password || '')
        return
      }

      try {
        const res = await runCommand<{ ok?: boolean; username?: string; password?: string }>(
          'get_camera_credentials',
          { url: cleanUrl }
        )
        if (res?.ok) {
          if (res.username) setIpUsername(res.username)
          setIpPassword(res.password || '')
          return
        }
      } catch { }
    }

    setIpPassword('')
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
    setModalError(null)
    setSubmitting(false)
    setClearingCache(false)
    setClearCacheSuccess(false)
    setShowPassword(false)
    setIpUrl('')
    setIpName('')

    try {
      localStorage.removeItem(`${EXT_ID}:ip-draft`)
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(`${EXT_ID}:camera-defaults`) : null
      const saved = raw
        ? (JSON.parse(raw) as {
            username?: unknown
            password?: unknown
            url?: unknown
            transport?: unknown
            previewWidth?: unknown
            codec?: unknown
            economyMode?: unknown
            remember?: unknown
          })
        : null
      if (saved && saved.remember) {
        setIpUsername(typeof saved.username === 'string' && saved.username.trim() ? saved.username.trim() : 'admin')
        setIpPassword(typeof saved.password === 'string' ? saved.password : '')
        setIpTransport(saved.transport === 'tcp' ? 'tcp' : 'udp')
        setIpPreviewWidth(resolvePreviewWidth(saved.previewWidth))
        setIpCodec(resolveRtspCodec(saved.codec))
        setIpEconomyMode(resolveEconomyMode(saved.economyMode))
        setRememberCredentials(true)
        if (typeof saved.url === 'string' && saved.url) {
          void runCommand<{ ok?: boolean; username?: string; password?: string }>('get_camera_credentials', {
            url: saved.url
          })
            .then((res) => {
              if (res?.ok) {
                if (res.username) setIpUsername(res.username)
                if (res.password) setIpPassword(res.password)
              }
            })
            .catch(() => { })
        }
        return
      }
    } catch { }

    setIpUsername('admin')
    setIpPassword('')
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
      password?: string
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
        localStorage.setItem(`${EXT_ID}:camera-defaults`, JSON.stringify(defaults))
      } else {
        localStorage.removeItem(`${EXT_ID}:camera-defaults`)
      }
      localStorage.removeItem(`${EXT_ID}:ip-draft`)
    } catch { }
  }

  const handleToggleRememberCredentials = (checked: boolean) => {
    setRememberCredentials(checked)
    if (checked) {
      if (ipUrl.trim()) {
        saveStoredCameraCredential(ipUrl.trim(), {
          username: ipUsername,
          password: ipPassword
        })
      }
      persistCameraDefaults({
        username: ipUsername,
        password: ipPassword,
        url: ipUrl.trim() ? parseCameraAuth(ipUrl.trim()).cleanUrl : undefined,
        transport: ipTransport,
        previewWidth: ipPreviewWidth,
        codec: ipCodec,
        remember: true
      })
    } else {
      persistCameraDefaults(null)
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
      if (ipUrl.trim()) {
        saveStoredCameraCredential(ipUrl.trim(), {
          username: val,
          password: ipPassword
        })
      }
      persistCameraDefaults({
        username: val,
        password: ipPassword,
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
      if (ipUrl.trim()) {
        saveStoredCameraCredential(ipUrl.trim(), {
          username: ipUsername,
          password: val
        })
      }
      persistCameraDefaults({
        username: ipUsername,
        password: val,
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
      ...(password ? { username, password } : {}),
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
      const password = ipPassword || parsed.password
      saveStoredCameraCredential(stagedDraft.url, {
        username,
        password: password || ipPassword
      })
      persistCameraDefaults({
        username,
        password: password || ipPassword,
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
    setModalError(null)
  }

  const handleClearCache = async () => {
    setClearingCache(true)
    setClearCacheSuccess(false)
    setModalError(null)
    try {
      const cleanUrl = parseCameraAuth(ipUrl.trim()).cleanUrl
      await runCommand('clear_camera_cache', { url: cleanUrl || undefined })
      setClearCacheSuccess(true)
      setTimeout(() => setClearCacheSuccess(false), 4000)
    } catch (err) {
      setModalError(err instanceof Error ? err.message : String(err))
    } finally {
      setClearingCache(false)
    }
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
        const password = ipPassword || parsed.password
        saveStoredCameraCredential(draftItem.url, {
          username,
          password: password || ipPassword
        })
        persistCameraDefaults({
          username,
          password: password || ipPassword,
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

  const discoveredOptions: CustomSelectOption[] = discoveredIpCameras.map((cam) => {
    const isCamActive = isDiscoveredCameraActive(cam)
    return {
      value: cam.suggestedUrl,
      label: `${cam.name} (${cam.ip})`,
      badge: isCamActive ? t('cameras.addModal.activeBadge') : 'ONVIF',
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
        {/* Clean Full-Canvas Header + Flush Underline Tabs */}
        <header className="border-b border-border/30 bg-bg shrink-0">
          <div className="mv-canvas-inner">
            <div className="flex items-start justify-between gap-4 pt-5 pb-3">
              <div className="min-w-0">
                <h2
                  id="vision-camera-dialog-title"
                  className="text-base font-semibold text-text tracking-tight truncate"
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
                className="w-8 h-8 rounded-lg bg-transparent hover:bg-input text-text-muted hover:text-text flex items-center justify-center shrink-0 transition-colors cursor-pointer"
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

            <div role="tablist" className="flex items-center gap-6">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'webcam'}
                onClick={() => setActiveTab('webcam')}
                className={`mv-addcam-tab text-[13px] flex items-center gap-2 transition-colors cursor-pointer ${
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
                className={`mv-addcam-tab text-[13px] flex items-center gap-2 transition-colors cursor-pointer ${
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

        {/* Spacious Single-Column Workbench Body */}
        <div className="mv-form-body flex-1 min-h-0 overflow-y-auto custom-scrollbar">
          <div className="mv-canvas-inner py-5">
            {activeTab === 'webcam' && (
              <div className="mv-panel space-y-3.5 overflow-visible">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <svg
                      className="w-4 h-4 text-text-muted shrink-0"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <rect x="2" y="6" width="14" height="12" rx="2" />
                      <path d="M16 10l6-3v10l-6-3z" />
                    </svg>
                    <h3 className="text-xs font-semibold text-text">
                      {t('cameras.addModal.webcamAvailable')}
                    </h3>
                  </div>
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
                  <div className="rounded-lg border border-border/30 bg-bg px-4 py-5 text-xs text-text-muted">
                    {t('cameras.addModal.noWebcam')}
                  </div>
                ) : webcamOptions.length === 0 ? (
                  <div className="rounded-lg border border-border/30 bg-bg px-4 py-5 text-xs text-text-muted">
                    {t('cameras.addModal.allSelected')}
                  </div>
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
                    <p className="text-[11px] text-text-muted mt-2">{t('cameras.addModal.selectToAdd')}</p>
                  </div>
                )}
              </div>
            )}

            {activeTab === 'ip' && (
              <div className="space-y-3.5">
                {/* Panel 1: Network Discovery */}
                <div className="mv-panel space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <svg
                        className="w-3.5 h-3.5 text-text-muted shrink-0"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.9"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <circle cx="12" cy="12" r="2" />
                        <path d="M16.24 7.76a6 6 0 0 1 0 8.49" />
                        <path d="M7.76 16.24a6 6 0 0 1 0-8.49" />
                        <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
                        <path d="M4.93 19.07a10 10 0 0 1 0-14.14" />
                      </svg>
                      <label className="text-xs font-semibold text-text">
                        {t('cameras.addModal.networkCamerasAvailable')}
                      </label>
                    </div>
                    <button
                      type="button"
                      disabled={isDiscovering}
                      onClick={() => void fetchDiscoveredCameras()}
                      className="inline-flex items-center gap-1.5 text-xs text-text-muted hover:text-text transition-colors cursor-pointer disabled:opacity-50"
                      title={t('cameras.addModal.refreshDiscovery')}
                    >
                      <svg
                        style={isDiscovering ? { color: 'rgb(var(--accent))' } : undefined}
                        className={`w-3.5 h-3.5 ${isDiscovering ? 'animate-spin' : ''}`}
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
                      <span>
                        {isDiscovering ? t('cameras.addModal.searchingNetwork') : t('cameras.addModal.refreshDiscovery')}
                      </span>
                    </button>
                  </div>

                  {isDiscovering && discoveredOptions.length === 0 ? (
                    <div className="text-xs text-text-muted py-1.5 flex items-center gap-2">
                      <svg
                        style={{ color: 'rgb(var(--accent))' }}
                        className="w-3.5 h-3.5 animate-spin"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                      >
                        <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                      </svg>
                      <span>{t('cameras.addModal.searchingNetwork')}</span>
                    </div>
                  ) : discoveredOptions.length > 0 ? (
                    <div className="relative overflow-visible z-30">
                      <CustomSelect
                        value={selectedDiscoveredUrl}
                        onChange={handleSelectDiscoveredCamera}
                        options={discoveredOptions}
                        placeholder={t('cameras.addModal.selectDiscoveredCamera')}
                        size="sm"
                        direction="down"
                        className="w-full"
                      />
                    </div>
                  ) : (
                    <div className="border-l-2 border-border/50 pl-3 py-0.5 space-y-1">
                      <p className="text-[11px] font-medium text-text">
                        {t('cameras.addModal.noNetworkCamerasTitle')}
                      </p>
                      <ul className="space-y-0.5 text-[11px] leading-relaxed text-text-muted list-disc pl-4">
                        <li>{t('cameras.addModal.noNetworkCamerasHintNvr')}</li>
                        <li>{t('cameras.addModal.noNetworkCamerasHintWifi')}</li>
                        <li>{t('cameras.addModal.noNetworkCamerasHintManual')}</li>
                      </ul>
                    </div>
                  )}
                </div>

                {/* Panel 2: Connection, Credentials & Stream Options */}
                <div className="mv-panel space-y-4">
                  <div className="space-y-3">
                    <div>
                      <div className="flex items-center justify-between gap-2 mb-1">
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
                              const localCred = findStoredCameraCredential(cleanUrl)
                              if (localCred && (localCred.password || localCred.username)) {
                                if (localCred.username) setIpUsername(localCred.username)
                                if (localCred.password) setIpPassword(localCred.password)
                              }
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
                        <label htmlFor="vision-ip-name" className="block text-[11px] font-medium text-text-muted mb-1">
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
                        <label htmlFor="vision-ip-username" className="block text-[11px] font-medium text-text-muted mb-1">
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
                        <label htmlFor="vision-ip-password" className="block text-[11px] font-medium text-text-muted mb-1">
                          {t('cameras.addModal.passwordLabel')}
                        </label>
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
                  </div>

                  {/* Stream & Transport Options */}
                  <div className="pt-4 border-t border-border/30 space-y-3">
                    <div className="mv-ip-opts-3 items-end">
                      <div>
                        <span id="vision-ip-transport-label" className="block text-[11px] font-medium text-text-muted mb-1">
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
                        <div className="flex items-center justify-between gap-1 mb-1">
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
                        <div className="flex items-center justify-between gap-1 mb-1">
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

                    <div className="flex flex-wrap items-center justify-between gap-4 pt-2 border-t border-border/25">
                      <div className="flex items-center gap-2">
                        <button
                          id="vision-ip-economy"
                          type="button"
                          role="switch"
                          aria-checked={ipEconomyMode}
                          onClick={() => setIpEconomyMode((v) => !v)}
                          style={{
                            backgroundColor: ipEconomyMode ? 'rgb(var(--accent))' : 'rgb(var(--border))'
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
                          className="text-xs font-medium text-text cursor-pointer select-none"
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
                    </div>

                    {helpText ? (
                      <p
                        role="status"
                        style={{
                          backgroundColor: 'rgb(var(--bg-input) / 0.65)',
                          borderLeft: '2px solid rgb(var(--accent) / 0.65)'
                        }}
                        className="rounded-r-lg px-3 py-2 text-[11px] leading-relaxed text-text-muted"
                      >
                        {helpText}
                      </p>
                    ) : null}
                  </div>
                </div>

                {/* Utility & Batch Action Row */}
                <div className="space-y-2 pt-0.5">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <button
                      type="button"
                      disabled={clearingCache}
                      onClick={() => void handleClearCache()}
                      title={t('cameras.addModal.clearCacheHelp')}
                      className="inline-flex items-center gap-1.5 rounded-lg text-text-muted hover:text-text hover:bg-input text-xs font-medium px-2.5 py-1.5 transition-colors disabled:opacity-50 cursor-pointer"
                    >
                      <svg
                        className={`w-3.5 h-3.5 ${clearingCache ? 'animate-spin' : ''}`}
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
                        <path d="M21 3v5h-5" />
                        <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
                        <path d="M3 21v-5h5" />
                      </svg>
                      <span>{clearingCache ? t('cameras.addModal.clearCacheLoading') : t('cameras.addModal.clearCacheBtn')}</span>
                    </button>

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

                  {clearCacheSuccess ? (
                    <p
                      role="status"
                      style={{ color: 'rgb(var(--success))' }}
                      className="text-xs flex items-center gap-1.5"
                    >
                      <span>✓</span>
                      <span>{t('cameras.addModal.clearCacheSuccess')}</span>
                    </p>
                  ) : null}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Docked Review Staging Tray — renders only when cameras are queued */}
        {pendingCount > 0 && (
          <section
            aria-label={t('cameras.addModal.review')}
            className="shrink-0 border-t border-border/30 bg-card/60"
          >
            <div className="mv-canvas-inner py-2.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h3 className="text-xs font-semibold text-text">
                    {t('cameras.addModal.review')}
                  </h3>
                  <span className="mv-tab-count">{pendingCount}</span>
                </div>
                <span className="text-[11px] text-text-muted tabular-nums">
                  {pendingCount} {pendingCount === 1 ? t('cameras.addModal.cameraOne') : t('cameras.addModal.cameraOther')} · {t('cameras.addModal.confirmOnce')}
                </span>
              </div>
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
          </section>
        )}

        {/* Clean Full-Width Desktop Footer */}
        <footer className="shrink-0 border-t border-border/30 bg-bg">
          <div className="mv-canvas-inner py-3.5 flex flex-col gap-2">
            {modalError ? (
              <p
                role="alert"
                style={{
                  backgroundColor: 'rgb(var(--error) / 0.12)',
                  borderColor: 'rgb(var(--error) / 0.35)',
                  color: 'rgb(var(--error))'
                }}
                className="w-full text-xs border rounded-lg px-3 py-2 text-left leading-relaxed"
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
                  className="rounded-lg hover:bg-input text-text-muted hover:text-text px-4 py-2 text-xs font-medium transition-colors cursor-pointer"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="button"
                  disabled={submitting || effectivePendingCount === 0}
                  onClick={() => void handleConfirm()}
                  className={`rounded-lg px-4 py-2 text-xs font-semibold transition-opacity ${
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
