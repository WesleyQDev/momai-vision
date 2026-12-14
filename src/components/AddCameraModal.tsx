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
import visionIconPng from '../../icon.png'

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
.mv-modal-backdrop {
  background: rgb(var(--bg-sidebar) / 0.62);
  backdrop-filter: blur(4px);
}
.mv-addcam-dialog {
  width: min(880px, 100%);
  max-height: min(86vh, 660px);
  container-type: inline-size;
}
.mv-addcam-body {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}
.mv-addcam-rail {
  display: flex;
  flex-direction: column;
  border-bottom: 1px solid rgb(var(--border) / 0.4);
  background: rgb(var(--bg-sidebar) / 0.55);
}
.mv-addcam-tablist {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.375rem;
}
.mv-addcam-main {
  flex: 1;
  min-width: 0;
  padding: 1.125rem;
}
.mv-field-row-name-url {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 0.75rem;
}
.mv-field-row-2 {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 0.75rem;
}
@container (min-width: 640px) {
  .mv-addcam-body {
    display: grid;
    grid-template-columns: 236px minmax(0, 1fr);
    overflow: hidden;
  }
  .mv-addcam-rail {
    height: 100%;
    min-height: 0;
    overflow: hidden;
    border-bottom: 0;
    border-right: 1px solid rgb(var(--border) / 0.4);
  }
  .mv-addcam-tablist {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }
  .mv-addcam-main {
    height: 100%;
    overflow-y: auto;
    padding: 1.25rem;
  }
  .mv-field-row-name-url {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.55fr);
  }
  .mv-field-row-2 {
    grid-template-columns: repeat(2, minmax(0, 1fr));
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
  const [ipEconomyHelp, setIpEconomyHelp] = useState<boolean>(false)
  const [transportHelp, setTransportHelp] = useState<'tcp' | 'udp' | null>(null)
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
    setTransportHelp(null)
    setIpEconomyHelp(false)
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

  const modalContent = (
    <div
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
      className="absolute inset-0 z-[100] flex items-center justify-center p-4 pointer-events-auto mv-modal-backdrop"
    >
      <style>{MODAL_CSS}</style>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="vision-camera-dialog-title"
        className="mv-addcam-dialog bg-card border border-border rounded-xl shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Desktop Studio Header */}
        <header className="flex items-center justify-between gap-4 px-5 py-3.5 border-b border-border/40 bg-sidebar/40 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <span className="w-8 h-8 rounded-lg bg-input border border-border/50 flex items-center justify-center shrink-0">
              <img
                src={visionIconPng}
                alt="MomAI Vision"
                className="w-4 h-4 object-contain inline-block shrink-0"
                draggable={false}
              />
            </span>
            <div className="min-w-0">
              <h2
                id="vision-camera-dialog-title"
                className="text-sm font-semibold text-text tracking-tight truncate"
              >
                {t('cameras.addModal.title')}
              </h2>
              <p className="text-xs text-text-muted truncate mt-0.5">
                {t('cameras.addModal.subtitle')}
              </p>
            </div>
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
        </header>

        {/* Two-Column Desktop Studio Body */}
        <div className="mv-addcam-body custom-scrollbar">
          {/* Left Source Rail + Persistent Queue */}
          <aside className="mv-addcam-rail">
            <div className="p-3.5 space-y-2 shrink-0">
              <p className="text-[11px] font-medium text-text-muted px-1.5">
                {t('cameras.addModal.sourcesHeading')}
              </p>
              <div role="tablist" className="mv-addcam-tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'webcam'}
                  onClick={() => setActiveTab('webcam')}
                  className={`relative w-full px-3 py-2 rounded-lg text-xs flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                    activeTab === 'webcam'
                      ? 'bg-card border border-border/60 text-text font-semibold shadow-sm'
                      : 'border border-transparent text-text-muted hover:text-text hover:bg-input/60 font-medium'
                  }`}
                >
                  {activeTab === 'webcam' && (
                    <span
                      aria-hidden="true"
                      className="absolute left-0 top-1.5 bottom-1.5 rounded-r"
                      style={{ width: '3px', backgroundColor: 'rgb(var(--accent))' }}
                    />
                  )}
                  <span className="flex items-center gap-2 min-w-0">
                    <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                      <circle cx="12" cy="13" r="3.5" />
                    </svg>
                    <span className="truncate">{t('cameras.addModal.webcamTab')}</span>
                  </span>
                  <span className="px-1.5 py-0.5 rounded-md text-[10px] leading-none font-medium tabular-nums bg-input border border-border/30 text-text-muted shrink-0">
                    {webcamCameras.length}
                  </span>
                </button>

                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'ip'}
                  onClick={() => setActiveTab('ip')}
                  className={`relative w-full px-3 py-2 rounded-lg text-xs flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                    activeTab === 'ip'
                      ? 'bg-card border border-border/60 text-text font-semibold shadow-sm'
                      : 'border border-transparent text-text-muted hover:text-text hover:bg-input/60 font-medium'
                  }`}
                >
                  {activeTab === 'ip' && (
                    <span
                      aria-hidden="true"
                      className="absolute left-0 top-1.5 bottom-1.5 rounded-r"
                      style={{ width: '3px', backgroundColor: 'rgb(var(--accent))' }}
                    />
                  )}
                  <span className="flex items-center gap-2 min-w-0">
                    <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <circle cx="12" cy="12" r="8.5" />
                      <path d="M12 3.5a15 15 0 0 1 3.8 8.5A15 15 0 0 1 12 20.5A15 15 0 0 1 8.2 12 15 15 0 0 1 12 3.5z" />
                      <path d="M3.5 12h17" />
                    </svg>
                    <span className="truncate">{t('cameras.addModal.ipTab')}</span>
                  </span>
                  <span className="px-1.5 py-0.5 rounded-md text-[10px] leading-none font-medium tabular-nums bg-input border border-border/30 text-text-muted shrink-0">
                    {ipCameras.length}
                  </span>
                </button>
              </div>
            </div>

            <div className="border-t border-border/30 flex-1 min-h-0 flex flex-col p-3.5">
              <div className="flex items-center justify-between gap-2 px-1 mb-2 shrink-0">
                <span className="text-[11px] font-semibold text-text">
                  {t('cameras.addModal.review')}
                </span>
                {pendingCount > 0 && (
                  <span className="px-1.5 py-0.5 rounded-full text-[10px] leading-none font-semibold tabular-nums bg-input border border-border/40 text-text">
                    {pendingCount}
                  </span>
                )}
              </div>

              {pendingCount === 0 ? (
                <div className="rounded-lg border border-dashed border-border/40 bg-bg/40 p-3 space-y-2">
                  <p className="text-[11px] leading-relaxed text-text-muted">
                    {t('cameras.addModal.queueEmpty')}
                  </p>
                  {hasUnsavedValidIp && (
                    <div
                      className="flex items-center gap-1.5 rounded-md border px-2 py-1 text-[10px] font-medium"
                      style={{
                        backgroundColor: 'rgb(var(--success) / 0.12)',
                        borderColor: 'rgb(var(--success) / 0.3)',
                        color: 'rgb(var(--success))'
                      }}
                    >
                      <span
                        className="w-1.5 h-1.5 rounded-full shrink-0"
                        style={{ backgroundColor: 'rgb(var(--success))' }}
                      />
                      <span className="truncate">{t('cameras.addModal.readyOnConfirm')}</span>
                    </div>
                  )}
                </div>
              ) : (
                <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
                  <div className="flex-1 overflow-y-auto custom-scrollbar space-y-1.5 pr-1">
                    <ul className="space-y-1.5">
                      {pendingWebcamIds.map((id) => {
                        const cam = webcamCameras.find((c) => c.id === id)
                        const displayName = cam?.name || id
                        return (
                          <li
                            key={id}
                            className="flex items-center justify-between gap-2 rounded-lg border border-border/40 bg-card px-2.5 py-2"
                          >
                            <span className="text-[11px] text-text truncate flex items-center gap-2 min-w-0">
                              <span className="w-5 h-5 rounded-md bg-input border border-border/30 flex items-center justify-center shrink-0">
                                <svg className="w-3 h-3 text-text-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                                  <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                                  <circle cx="12" cy="13" r="3" />
                                </svg>
                              </span>
                              <span className="truncate font-medium">{displayName}</span>
                            </span>
                            <button
                              type="button"
                              onClick={() => removePendingWebcam(id)}
                              aria-label={t('cameras.addModal.removeFromSelection', { name: displayName })}
                              className="w-5 h-5 rounded-md bg-input hover:bg-bg border border-border/40 text-text-muted hover:text-text flex items-center justify-center shrink-0 transition-colors cursor-pointer"
                            >
                              <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                                <path d="M18 6L6 18M6 6l12 12" />
                              </svg>
                            </button>
                          </li>
                        )
                      })}
                      {pendingIpDrafts.map((draft, i) => (
                        <li
                          key={`ip-${draft.url}-${i}`}
                          className="flex items-center justify-between gap-2 rounded-lg border border-border/40 bg-card px-2.5 py-2"
                        >
                          <span className="text-[11px] text-text truncate flex items-center gap-2 min-w-0">
                            <span className="w-5 h-5 rounded-md bg-input border border-border/30 flex items-center justify-center shrink-0">
                              <svg className="w-3 h-3 text-text-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                                <circle cx="12" cy="12" r="7.5" />
                                <path d="M12 4a15 15 0 0 1 3.2 8A15 15 0 0 1 12 20A15 15 0 0 1 8.8 12 15 15 0 0 1 12 4z" />
                                <path d="M4.5 12h15" />
                              </svg>
                            </span>
                            <span className="truncate font-medium">{draft.name || draft.url}</span>
                            <span className="px-1.5 py-0.5 rounded text-[9px] leading-none font-semibold bg-input border border-border/30 text-text-muted shrink-0">
                              {draft.transport.toUpperCase()}
                            </span>
                          </span>
                          <button
                            type="button"
                            onClick={() => removePendingIp(i)}
                            aria-label={t('cameras.addModal.removeFromSelection', { name: draft.name || draft.url })}
                            className="w-5 h-5 rounded-md bg-input hover:bg-bg border border-border/40 text-text-muted hover:text-text flex items-center justify-center shrink-0 transition-colors cursor-pointer"
                          >
                            <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                              <path d="M18 6L6 18M6 6l12 12" />
                            </svg>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                  <p className="text-[10px] text-text-muted mt-2 px-1 shrink-0 tabular-nums">
                    {pendingCount} {pendingCount === 1 ? t('cameras.addModal.cameraOne') : t('cameras.addModal.cameraOther')} · {t('cameras.addModal.confirmOnce')}
                  </p>
                </div>
              )}
            </div>
          </aside>

          {/* Right Configuration Workspace */}
          <div className="mv-addcam-main custom-scrollbar space-y-4">
            {activeTab === 'webcam' && (
              <div className="rounded-xl border border-border/40 bg-bg/40 p-5 space-y-4 overflow-visible">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-xs font-semibold text-text">
                      {t('cameras.addModal.webcamAvailable')}
                    </h3>
                    <p className="text-xs text-text-muted mt-1 leading-relaxed">
                      {t('cameras.addModal.webcamSectionDesc')}
                    </p>
                  </div>
                  <span className="px-2 py-1 rounded-md text-[11px] font-medium tabular-nums bg-input border border-border/40 text-text-muted shrink-0">
                    {t('cameras.addModal.webcamAvailableCount', {
                      available: webcamOptions.length,
                      active: activeWebcamCount
                    })}
                  </span>
                </div>

                {webcamCameras.length === 0 ? (
                  <div className="text-xs text-text-muted border border-dashed border-border/40 rounded-lg px-4 py-8 text-center bg-input/20 flex flex-col items-center gap-2">
                    <svg className="w-5 h-5 text-text-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                      <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                      <circle cx="12" cy="13" r="3.5" />
                    </svg>
                    <span>{t('cameras.addModal.noWebcam')}</span>
                  </div>
                ) : webcamOptions.length === 0 ? (
                  <div className="text-xs text-text-muted border border-dashed border-border/40 rounded-lg px-4 py-8 text-center bg-input/20 flex flex-col items-center gap-2">
                    <svg className="w-5 h-5 text-text-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <polyline points="20 6 9 17 4 12" />
                    </svg>
                    <span>{t('cameras.addModal.allSelected')}</span>
                  </div>
                ) : (
                  <div className="relative overflow-visible z-30 space-y-2">
                    <CustomSelect
                      value={selectedWebcamId}
                      onChange={handleSelectWebcam}
                      options={webcamOptions}
                      placeholder={t('cameras.addModal.selectWebcam')}
                      size="sm"
                      direction="down"
                      className="w-full"
                    />
                    <p className="text-[11px] text-text-muted">{t('cameras.addModal.selectToAdd')}</p>
                  </div>
                )}
              </div>
            )}

            {activeTab === 'ip' && (
              <div className="space-y-3.5">
                {/* Band 1: Network Discovery */}
                <div className="rounded-xl border border-border/40 bg-bg/40 p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <label className="text-[11px] font-semibold text-text">
                      {t('cameras.addModal.networkCamerasAvailable')}
                    </label>
                    <button
                      type="button"
                      disabled={isDiscovering}
                      onClick={() => void fetchDiscoveredCameras()}
                      className="inline-flex items-center gap-1.5 text-[11px] text-text-muted hover:text-text transition-colors cursor-pointer disabled:opacity-50"
                      title={t('cameras.addModal.refreshDiscovery')}
                    >
                      <svg
                        style={isDiscovering ? { color: 'rgb(var(--accent))' } : undefined}
                        className={`w-3 h-3 ${isDiscovering ? 'animate-spin' : ''}`}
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
                      <span>{isDiscovering ? t('cameras.addModal.searchingNetwork') : t('cameras.addModal.refreshDiscovery')}</span>
                    </button>
                  </div>

                  {isDiscovering && discoveredOptions.length === 0 ? (
                    <div className="text-xs text-text-muted border border-dashed border-border/40 rounded-lg px-3.5 py-3 text-center bg-input/20 flex items-center justify-center gap-2">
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
                    <div className="text-[11px] text-text-muted border border-dashed border-border/40 rounded-lg p-3 bg-input/20 space-y-1.5">
                      <div className="flex items-center gap-1.5 font-medium text-text text-[11px]">
                        <svg
                          style={{ color: 'rgb(var(--warning))' }}
                          className="w-3.5 h-3.5 shrink-0"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        >
                          <circle cx="12" cy="12" r="10" />
                          <line x1="12" y1="8" x2="12" y2="12" />
                          <line x1="12" y1="16" x2="12.01" y2="16" />
                        </svg>
                        <span>{t('cameras.addModal.noNetworkCamerasTitle')}</span>
                      </div>
                      <ul className="space-y-1 text-[11px] leading-relaxed text-text-muted list-disc pl-4">
                        <li>{t('cameras.addModal.noNetworkCamerasHintNvr')}</li>
                        <li>{t('cameras.addModal.noNetworkCamerasHintWifi')}</li>
                        <li>{t('cameras.addModal.noNetworkCamerasHintManual')}</li>
                      </ul>
                    </div>
                  )}
                </div>

                {/* Band 2: Connection & Credentials */}
                <div className="rounded-xl border border-border/40 bg-bg/40 p-4 space-y-3">
                  <p className="text-[11px] font-semibold text-text">
                    {t('cameras.addModal.connectionSection')}
                  </p>
                  <div className="mv-field-row-name-url">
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
                        className="w-full bg-input border border-border/50 rounded-lg px-3 py-2 text-xs text-text placeholder:text-text-muted/60 focus:outline-none focus:border-border transition-colors"
                      />
                    </div>
                    <div>
                      <label htmlFor="vision-ip-url" className="block text-[11px] font-medium text-text-muted mb-1">
                        {t('cameras.addModal.urlLabel')}
                      </label>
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
                        className="w-full bg-input border border-border/50 rounded-lg px-3 py-2 text-xs text-text placeholder:text-text-muted/60 focus:outline-none focus:border-border transition-colors"
                      />
                    </div>
                  </div>

                  <div className="mv-field-row-2">
                    <div>
                      <label htmlFor="vision-ip-username" className="block text-[11px] font-medium text-text-muted mb-1">
                        {t('cameras.addModal.usernameLabel')}
                      </label>
                      <input
                        id="vision-ip-username"
                        value={ipUsername}
                        onChange={(e) => handleUsernameChange(e.target.value)}
                        placeholder={t('cameras.addModal.usernamePlaceholder')}
                        className="w-full bg-input border border-border/50 rounded-lg px-3 py-2 text-xs text-text placeholder:text-text-muted/60 focus:outline-none focus:border-border transition-colors"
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
                          className="w-full bg-input border border-border/50 rounded-lg pl-3 pr-8 py-2 text-xs text-text placeholder:text-text-muted/60 focus:outline-none focus:border-border transition-colors"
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

                  <div className="pt-0.5">
                    <label className="inline-flex items-center gap-2 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={rememberCredentials}
                        onChange={(e) => handleToggleRememberCredentials(e.target.checked)}
                        className="w-3.5 h-3.5 shrink-0"
                      />
                      <span className="text-[11px] text-text-muted">
                        {t('cameras.addModal.rememberIp')}
                      </span>
                    </label>
                  </div>
                </div>

                {/* Band 3: Stream & Video Options */}
                <div className="rounded-xl border border-border/40 bg-bg/40 p-4 space-y-3">
                  <p className="text-[11px] font-semibold text-text">
                    {t('cameras.addModal.streamSection')}
                  </p>

                  <div className="mv-field-row-2 items-end">
                    <div>
                      <span id="vision-ip-transport-label" className="block text-[11px] font-medium text-text-muted mb-1.5">
                        {t('cameras.addModal.transportLabel')}
                      </span>
                      <div role="radiogroup" aria-labelledby="vision-ip-transport-label" className="grid grid-cols-2 gap-2">
                        {(['udp', 'tcp'] as const).map((mode) => {
                          const selected = ipTransport === mode
                          return (
                            <div
                              key={mode}
                              style={
                                selected
                                  ? {
                                      backgroundColor: 'rgb(var(--accent) / 0.14)',
                                      borderColor: 'rgb(var(--accent) / 0.45)'
                                    }
                                  : undefined
                              }
                              className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-2 transition-colors ${
                                selected ? '' : 'bg-input border-border/50'
                              }`}
                            >
                              <label className="flex items-center gap-1.5 flex-1 min-w-0 cursor-pointer">
                                <input
                                  type="radio"
                                  name="vision-ip-transport"
                                  value={mode}
                                  checked={selected}
                                  onChange={() => setIpTransport(mode)}
                                  className="w-3.5 h-3.5 shrink-0"
                                />
                                <span className="text-xs font-medium text-text">
                                  {t(mode === 'tcp' ? 'cameras.addModal.transportTcp' : 'cameras.addModal.transportUdp')}
                                </span>
                              </label>
                              <button
                                type="button"
                                onClick={() => setTransportHelp((prev) => (prev === mode ? null : mode))}
                                aria-label={t('cameras.addModal.transportHelpAbout', { mode: mode.toUpperCase() })}
                                aria-expanded={transportHelp === mode}
                                className="w-5 h-5 rounded-full bg-card hover:bg-input border border-border/50 text-text-muted hover:text-text text-[11px] leading-none flex items-center justify-center shrink-0 transition-colors cursor-pointer"
                              >
                                ?
                              </button>
                            </div>
                          )
                        })}
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2 rounded-lg border border-border/50 bg-input px-3 py-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <button
                          id="vision-ip-economy"
                          type="button"
                          role="switch"
                          aria-checked={ipEconomyMode}
                          onClick={() => setIpEconomyMode((v) => !v)}
                          style={{
                            backgroundColor: ipEconomyMode ? 'var(--color-text)' : 'var(--color-border)'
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
                          className="text-xs font-medium text-text cursor-pointer select-none truncate"
                        >
                          {t('cameras.addModal.economyModeLabel')}
                        </label>
                      </div>
                      <button
                        type="button"
                        onClick={() => setIpEconomyHelp((v) => !v)}
                        aria-label={t('cameras.addModal.economyModeLabel')}
                        aria-expanded={ipEconomyHelp}
                        className="w-5 h-5 rounded-full bg-card hover:bg-bg border border-border/50 text-text-muted hover:text-text text-[11px] leading-none flex items-center justify-center shrink-0 transition-colors cursor-pointer"
                      >
                        ?
                      </button>
                    </div>
                  </div>

                  {transportHelp ? (
                    <p role="status" className="text-[11px] leading-relaxed text-text-muted bg-card border border-border/50 rounded-lg px-3 py-2">
                      {t(transportHelp === 'tcp' ? 'cameras.addModal.transportTcpHelp' : 'cameras.addModal.transportUdpHelp')}
                    </p>
                  ) : null}

                  {ipEconomyHelp ? (
                    <p role="status" className="text-[11px] leading-relaxed text-text-muted bg-card border border-border/50 rounded-lg px-3 py-2">
                      {t('cameras.addModal.economyModeHelp')}
                    </p>
                  ) : null}

                  <div className="mv-field-row-2">
                    <div>
                      <label htmlFor="vision-ip-preview-width" className="block text-[11px] font-medium text-text-muted mb-1">
                        {t('cameras.addModal.previewWidthLabel')}
                      </label>
                      <select
                        id="vision-ip-preview-width"
                        value={ipPreviewWidth}
                        onChange={(e) => setIpPreviewWidth(resolvePreviewWidth(Number(e.target.value)))}
                        title={t('cameras.addModal.previewWidthHelp')}
                        className="w-full bg-input border border-border/50 rounded-lg px-3 py-2 text-xs text-text focus:outline-none focus:border-border transition-colors"
                      >
                        {PREVIEW_WIDTH_OPTIONS.map((width) => (
                          <option key={width} value={width}>
                            {t(`cameras.addModal.previewWidth${width}`)}
                          </option>
                        ))}
                      </select>
                      <p className="text-[11px] text-text-muted mt-1 leading-snug">{t('cameras.addModal.previewWidthHelp')}</p>
                    </div>

                    <div>
                      <label htmlFor="vision-ip-codec" className="block text-[11px] font-medium text-text-muted mb-1">
                        {t('cameras.addModal.codecLabel')}
                      </label>
                      <select
                        id="vision-ip-codec"
                        value={ipCodec}
                        onChange={(e) => setIpCodec(resolveRtspCodec(e.target.value))}
                        title={t('cameras.addModal.codecHelp')}
                        className="w-full bg-input border border-border/50 rounded-lg px-3 py-2 text-xs text-text focus:outline-none focus:border-border transition-colors"
                      >
                        <option value="h264">{t('cameras.addModal.codecH264')}</option>
                        <option value="h265">{t('cameras.addModal.codecH265')}</option>
                      </select>
                      <p className="text-[11px] text-text-muted mt-1 leading-snug">{t('cameras.addModal.codecHelp')}</p>
                    </div>
                  </div>

                  {/* Inline IP Action Row */}
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border/30">
                    <button
                      type="button"
                      disabled={clearingCache}
                      onClick={() => void handleClearCache()}
                      title={t('cameras.addModal.clearCacheHelp')}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-input hover:bg-card border border-border/50 text-text-muted hover:text-text text-xs font-medium px-3 py-1.5 transition-colors disabled:opacity-50 cursor-pointer"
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
                      className="inline-flex items-center gap-1.5 rounded-lg bg-input hover:bg-card disabled:opacity-40 disabled:cursor-not-allowed border border-border/50 text-text text-xs font-medium px-3.5 py-1.5 transition-colors cursor-pointer"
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
                      style={{
                        backgroundColor: 'rgb(var(--success) / 0.12)',
                        borderColor: 'rgb(var(--success) / 0.32)',
                        color: 'rgb(var(--success))'
                      }}
                      className="text-[11px] border rounded-lg px-3 py-1.5 flex items-center gap-2"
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

        {/* Unified Desktop Footer */}
        <footer className="shrink-0 px-5 py-3.5 border-t border-border/40 bg-sidebar/50 flex flex-col gap-2.5">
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
            <span className="text-[11px] text-text-muted">
              {hasUnsavedValidIp ? t('cameras.addModal.addHint') : ''}
            </span>
            <div className="flex items-center gap-2 ml-auto">
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg bg-input hover:bg-card border border-border/50 text-text-muted hover:text-text px-4 py-2 text-xs font-medium transition-colors cursor-pointer"
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                disabled={submitting || effectivePendingCount === 0}
                onClick={() => void handleConfirm()}
                className={`rounded-lg px-4 py-2 text-xs font-semibold transition-colors border ${
                  effectivePendingCount === 0 || submitting
                    ? 'bg-input/50 border-border/30 text-text-muted/50 cursor-not-allowed'
                    : 'bg-text text-bg border-transparent hover:opacity-90 shadow-sm cursor-pointer'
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
        </footer>
      </div>
    </div>
  )

  const portalTarget = sdk.ui?.overlayRoot?.()
  return portalTarget ? createPortal(modalContent, portalTarget) : modalContent
}

export default AddCameraModal
