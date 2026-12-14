import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { getSDK } from 'momai:sdk'
import { useI18n } from '../hooks/useI18n'
import {
  PREVIEW_WIDTH_DEFAULT,
  PREVIEW_WIDTH_OPTIONS,
  RTSP_CODEC_DEFAULT,
  resolveEconomyMode,
  resolvePreviewWidth,
  resolveRtspCodec,
  type RtspCodec
} from '../vision/rtsp'
import { parseCameraAuth, redactCameraUrl } from '../vision/rtsp-auth'
import visionIconPng from '../../icon.png'

const sdk = getSDK()

export interface EditingCameraTarget {
  id: string
  name: string
  source: 'webcam' | 'ip'
  url: string
  transport: 'tcp' | 'udp'
  previewWidth: number
  codec?: RtspCodec
  economyMode?: boolean
}

interface EditCameraModalProps {
  target: EditingCameraTarget | null
  onClose: () => void
  onSave: (
    oldId: string,
    payload: {
      name: string
      url: string
      username?: string
      password?: string
      transport: 'tcp' | 'udp'
      previewWidth: number
      codec: RtspCodec
      economyMode: boolean
    }
  ) => Promise<void>
  /** Called after "Limpar Cache e Conexões" succeeds so the parent can leave the modal and watch the reconnect. */
  onCacheCleared?: (cameraId: string) => void
}

function isValidCameraUrl(url: string): boolean {
  const value = url.trim()
  if (!value) return false
  return /^(https?:\/\/|rtsp:\/\/).+/i.test(value)
}

const EDIT_MODAL_CSS = `
.mv-editcam-backdrop {
  background: rgb(var(--bg-sidebar) / 0.62);
  backdrop-filter: blur(4px);
}
.mv-editcam-dialog {
  width: min(640px, 100%);
  max-height: min(86vh, 660px);
  container-type: inline-size;
}
.mv-edit-row-2 {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 0.75rem;
}
.mv-edit-row-name-url {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 0.75rem;
}
@container (min-width: 460px) {
  .mv-edit-row-2 {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .mv-edit-row-name-url {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.55fr);
  }
}
`

export default function EditCameraModal({
  target,
  onClose,
  onSave,
  onCacheCleared
}: EditCameraModalProps): JSX.Element | null {
  const { t } = useI18n()
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  // Baseline for "did the user change credentials?" so the Save button does
  // not light up just because the stored password was prefilled.
  const [initialCreds, setInitialCreds] = useState<{ username: string; password: string }>({
    username: '',
    password: ''
  })
  const [showPassword, setShowPassword] = useState(false)
  const [transport, setTransport] = useState<'tcp' | 'udp'>('udp')
  const [previewWidth, setPreviewWidth] = useState<number>(PREVIEW_WIDTH_DEFAULT)
  const [codec, setCodec] = useState<RtspCodec>(RTSP_CODEC_DEFAULT)
  const [economyMode, setEconomyMode] = useState<boolean>(true)
  const [showEconomyHelp, setShowEconomyHelp] = useState<boolean>(false)
  const [modalError, setModalError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [clearingCache, setClearingCache] = useState(false)
  const [clearCacheSuccess, setClearCacheSuccess] = useState(false)
  const [discoveredCameras, setDiscoveredCameras] = useState<
    Array<{ id: string; name: string; ip: string; suggestedUrl: string }>
  >([])
  const [isDiscovering, setIsDiscovering] = useState(false)
  const [selectedDiscoveredUrl, setSelectedDiscoveredUrl] = useState('')

  const fetchDiscovered = async () => {
    setIsDiscovering(true)
    try {
      const res = await sdk.api.post<{
        ok: boolean
        cameras?: Array<{ id: string; name: string; ip: string; suggestedUrl: string }>
      }>('/extensions/momai-vision/command', { toolName: 'discover_cameras', args: { timeoutMs: 2500 } })
      if (res?.data?.cameras && Array.isArray(res.data.cameras)) {
        setDiscoveredCameras(res.data.cameras)
      }
    } catch {
    } finally {
      setIsDiscovering(false)
    }
  }

  useEffect(() => {
    if (!target) return
    setName(target.name || '')
    if (target.source === 'ip' && target.url) {
      const parsed = parseCameraAuth(target.url)
      const initialUsername = parsed.username || 'admin'
      setUrl(parsed.cleanUrl)
      setUsername(initialUsername)
      setPassword(parsed.password)
      setInitialCreds({ username: initialUsername, password: parsed.password })
      if (!parsed.password) {
        void sdk.api
          .post<{ ok?: boolean; username?: string; password?: string }>('/extensions/momai-vision/command', {
            toolName: 'get_camera_credentials',
            args: { url: parsed.cleanUrl }
          })
          .then((res) => {
            const entry = res?.data
            if (!entry?.ok) return
            const nextUsername = entry.username || initialUsername
            const nextPassword = entry.password || ''
            setUsername(nextUsername)
            setPassword(nextPassword)
            setInitialCreds({ username: nextUsername, password: nextPassword })
          })
          .catch(() => {})
      }
    } else {
      setUrl(target.url || '')
      setUsername('')
      setPassword('')
      setInitialCreds({ username: '', password: '' })
    }
    setShowPassword(false)
    setTransport(target.transport === 'tcp' ? 'tcp' : 'udp')
    setPreviewWidth(resolvePreviewWidth(target.previewWidth))
    setCodec(resolveRtspCodec(target.codec))
    setEconomyMode(resolveEconomyMode(target.economyMode))
    setShowEconomyHelp(false)
    setModalError(null)
    setSubmitting(false)
    setSelectedDiscoveredUrl('')
    if (target.source === 'ip') {
      void fetchDiscovered()
    }
  }, [target])

  useEffect(() => {
    if (!target) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [target, onClose])

  if (!target) return null

  const isIp = target.source === 'ip'
  const trimmedName = name.trim()
  const trimmedUrl = url.trim()
  const finalUrl = isIp ? parseCameraAuth(trimmedUrl).cleanUrl : target.url
  const targetCleanUrl = isIp ? parseCameraAuth(target.url).cleanUrl : target.url
  const urlChanged = isIp && finalUrl !== targetCleanUrl
  const credentialsChanged =
    isIp && (username !== initialCreds.username || password !== initialCreds.password)
  const canSave = isIp
    ? trimmedName !== '' &&
      (urlChanged ||
        credentialsChanged ||
        transport !== target.transport ||
        previewWidth !== resolvePreviewWidth(target.previewWidth) ||
        codec !== resolveRtspCodec(target.codec) ||
        economyMode !== resolveEconomyMode(target.economyMode) ||
        trimmedName !== target.name) &&
      isValidCameraUrl(trimmedUrl) &&
      !submitting
    : trimmedName !== '' && trimmedName !== target.name && !submitting

  const handleSubmit = async () => {
    if (!canSave || !target) return
    setSubmitting(true)
    setModalError(null)
    try {
      await onSave(target.id, {
        name: trimmedName,
        url: finalUrl,
        ...(password ? { username, password } : {}),
        transport: isIp ? transport : 'tcp',
        previewWidth,
        codec,
        economyMode
      })
      onClose()
    } catch (err) {
      setModalError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleClearCache = async () => {
    if (clearingCache || !target) return
    setClearingCache(true)
    setClearCacheSuccess(false)
    setModalError(null)
    try {
      await sdk.api.post('/extensions/momai-vision/command', {
        toolName: 'clear_camera_cache',
        args: {
          cameraId: target.id,
          url: finalUrl
        }
      })
      setClearCacheSuccess(true)
      if (onCacheCleared) {
        onCacheCleared(target.id)
      } else {
        setTimeout(() => setClearCacheSuccess(false), 4000)
      }
    } catch (err) {
      setModalError(err instanceof Error ? err.message : String(err))
    } finally {
      setClearingCache(false)
    }
  }

  const modalContent = (
    <div
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
      className="absolute inset-0 z-[100] flex items-center justify-center p-4 pointer-events-auto mv-editcam-backdrop"
    >
      <style>{EDIT_MODAL_CSS}</style>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="vision-edit-camera-title"
        className="mv-editcam-dialog bg-card border border-border rounded-xl shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Desktop Header */}
        <header className="flex items-center justify-between gap-3 px-5 py-3.5 border-b border-border/40 bg-sidebar/40 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <span className="w-8 h-8 rounded-lg bg-input border border-border/50 flex items-center justify-center shrink-0">
              <img
                src={visionIconPng}
                alt="MomAI Vision"
                className="w-4 h-4 object-contain inline-block shrink-0"
                draggable={false}
              />
            </span>
            <h2 id="vision-edit-camera-title" className="text-sm font-semibold text-text tracking-tight truncate">
              {t('cameras.edit')}
            </h2>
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

        <div className="flex-1 overflow-y-auto custom-scrollbar min-h-0 p-5 space-y-4">
          {isIp ? (
            <div className="rounded-xl border border-border/40 bg-bg/40 p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <label className="text-[11px] font-semibold text-text">
                  {t('cameras.addModal.networkCamerasAvailable')}
                </label>
                <button
                  type="button"
                  disabled={isDiscovering}
                  onClick={() => void fetchDiscovered()}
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

              {isDiscovering && discoveredCameras.length === 0 ? (
                <div className="text-xs text-text-muted border border-dashed border-border/40 rounded-lg px-3 py-2.5 text-center bg-input/20 flex items-center justify-center gap-2">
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
              ) : discoveredCameras.length > 0 ? (
                <select
                  value={selectedDiscoveredUrl}
                  onChange={(e) => {
                    const chosen = e.target.value
                    if (!chosen) return
                    setSelectedDiscoveredUrl(chosen)
                    const parsed = parseCameraAuth(chosen)
                    setUrl(parsed.cleanUrl)
                    if (parsed.username) setUsername(parsed.username)
                    if (parsed.password) setPassword(parsed.password)
                    const found = discoveredCameras.find((d) => d.suggestedUrl === chosen)
                    if (found && (!name.trim() || name.trim() === t('cameras.defaultIpName'))) {
                      setName(found.name)
                    }
                  }}
                  className="w-full bg-input border border-border/50 rounded-lg px-3 py-2 text-xs text-text focus:outline-none focus:border-border transition-colors"
                >
                  <option value="">{t('cameras.addModal.selectDiscoveredCamera')}</option>
                  {discoveredCameras.map((cam) => (
                    <option key={cam.suggestedUrl} value={cam.suggestedUrl}>
                      {cam.name} ({cam.ip}) - ONVIF
                    </option>
                  ))}
                </select>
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
          ) : null}

          <div className="rounded-xl border border-border/40 bg-bg/40 p-4 space-y-3">
            <div className="mv-edit-row-name-url">
              <div>
                <label htmlFor="vision-edit-name" className="block text-[11px] font-medium text-text-muted mb-1">
                  {t('cameras.addModal.nameLabel')}
                </label>
                <input
                  id="vision-edit-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={t('cameras.addModal.namePlaceholder')}
                  className="w-full bg-input border border-border/50 rounded-lg px-3 py-2 text-xs text-text placeholder:text-text-muted/60 focus:outline-none focus:border-border transition-colors"
                />
              </div>

              <div>
                <label htmlFor="vision-edit-url" className="block text-[11px] font-medium text-text-muted mb-1">
                  {t('cameras.addModal.urlLabel')}
                </label>
                <input
                  id="vision-edit-url"
                  value={url}
                  disabled={!isIp}
                  onChange={(e) => {
                    const val = e.target.value
                    if (val.includes('@')) {
                      const parsed = parseCameraAuth(val)
                      setUrl(parsed.cleanUrl)
                      if (parsed.username) setUsername(parsed.username)
                      if (parsed.password) setPassword(parsed.password)
                    } else {
                      setUrl(val)
                    }
                    if (selectedDiscoveredUrl && val !== selectedDiscoveredUrl) {
                      setSelectedDiscoveredUrl('')
                    }
                  }}
                  placeholder={t('cameras.addModal.urlPlaceholder')}
                  className="w-full bg-input border border-border/50 rounded-lg px-3 py-2 text-xs text-text placeholder:text-text-muted/60 focus:outline-none focus:border-border transition-colors disabled:opacity-60"
                />
                {!isIp ? <p className="text-[11px] text-text-muted mt-1.5">{t('cameras.optWebcam')}</p> : null}
              </div>
            </div>

            {isIp ? (
              <div className="mv-edit-row-2">
                <div>
                  <label htmlFor="vision-edit-username" className="block text-[11px] font-medium text-text-muted mb-1">
                    {t('cameras.addModal.usernameLabel')}
                  </label>
                  <input
                    id="vision-edit-username"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder={t('cameras.addModal.usernamePlaceholder')}
                    className="w-full bg-input border border-border/50 rounded-lg px-3 py-2 text-xs text-text placeholder:text-text-muted/60 focus:outline-none focus:border-border transition-colors"
                  />
                </div>
                <div>
                  <label htmlFor="vision-edit-password" className="block text-[11px] font-medium text-text-muted mb-1">
                    {t('cameras.addModal.passwordLabel')}
                  </label>
                  <div className="relative">
                    <input
                      id="vision-edit-password"
                      type={showPassword ? 'text' : 'password'}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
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
            ) : null}
          </div>

          {isIp ? (
            <div className="rounded-xl border border-border/40 bg-bg/40 p-4 space-y-3">
              <div className="mv-edit-row-2 items-end">
                <div>
                  <span id="vision-edit-transport-label" className="block text-[11px] font-medium text-text-muted mb-1.5">
                    {t('cameras.addModal.transportLabel')}
                  </span>
                  <div role="radiogroup" aria-labelledby="vision-edit-transport-label" className="grid grid-cols-2 gap-2">
                    {(['udp', 'tcp'] as const).map((mode) => {
                      const selected = transport === mode
                      return (
                        <label
                          key={mode}
                          style={
                            selected
                              ? {
                                  backgroundColor: 'rgb(var(--accent) / 0.14)',
                                  borderColor: 'rgb(var(--accent) / 0.45)'
                                }
                              : undefined
                          }
                          className={`flex items-center gap-2 rounded-lg border px-3 py-2 transition-colors cursor-pointer ${
                            selected ? '' : 'bg-input border-border/50'
                          }`}
                        >
                          <input
                            type="radio"
                            name="vision-edit-transport"
                            value={mode}
                            checked={selected}
                            onChange={() => setTransport(mode)}
                            className="w-3.5 h-3.5 shrink-0"
                          />
                          <span className="text-xs font-medium text-text">
                            {t(mode === 'tcp' ? 'cameras.addModal.transportTcp' : 'cameras.addModal.transportUdp')}
                          </span>
                        </label>
                      )
                    })}
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 rounded-lg border border-border/50 bg-input px-3 py-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <button
                      id="vision-edit-economy"
                      type="button"
                      role="switch"
                      aria-checked={economyMode}
                      onClick={() => setEconomyMode((v) => !v)}
                      style={{
                        backgroundColor: economyMode ? 'var(--color-text)' : 'var(--color-border)'
                      }}
                      className="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors cursor-pointer"
                    >
                      <span
                        style={{
                          backgroundColor: 'var(--color-bg-main)',
                          transform: economyMode ? 'translateX(18px)' : 'translateX(2px)',
                          transition: 'transform 150ms ease'
                        }}
                        className="inline-block h-3.5 w-3.5 rounded-full shadow-sm"
                      />
                    </button>
                    <label htmlFor="vision-edit-economy" className="text-xs font-medium text-text cursor-pointer select-none truncate">
                      {t('cameras.addModal.economyModeLabel')}
                    </label>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowEconomyHelp((v) => !v)}
                    aria-label={t('cameras.addModal.economyModeLabel')}
                    aria-expanded={showEconomyHelp}
                    className="w-5 h-5 rounded-full bg-card hover:bg-bg border border-border/50 text-text-muted hover:text-text text-[11px] leading-none flex items-center justify-center shrink-0 transition-colors cursor-pointer"
                  >
                    ?
                  </button>
                </div>
              </div>

              {showEconomyHelp ? (
                <p role="status" className="text-[11px] leading-relaxed text-text-muted bg-card border border-border/50 rounded-lg px-3 py-2">
                  {t('cameras.addModal.economyModeHelp')}
                </p>
              ) : null}

              <div className="mv-edit-row-2">
                <div>
                  <label htmlFor="vision-edit-preview-width" className="block text-[11px] font-medium text-text-muted mb-1">
                    {t('cameras.addModal.previewWidthLabel')}
                  </label>
                  <select
                    id="vision-edit-preview-width"
                    value={previewWidth}
                    onChange={(e) => setPreviewWidth(resolvePreviewWidth(Number(e.target.value)))}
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
                  <label htmlFor="vision-edit-codec" className="block text-[11px] font-medium text-text-muted mb-1">
                    {t('cameras.addModal.codecLabel')}
                  </label>
                  <select
                    id="vision-edit-codec"
                    value={codec}
                    onChange={(e) => setCodec(resolveRtspCodec(e.target.value))}
                    className="w-full bg-input border border-border/50 rounded-lg px-3 py-2 text-xs text-text focus:outline-none focus:border-border transition-colors"
                  >
                    <option value="h264">{t('cameras.addModal.codecH264')}</option>
                    <option value="h265">{t('cameras.addModal.codecH265')}</option>
                  </select>
                  <p className="text-[11px] text-text-muted mt-1 leading-snug">{t('cameras.addModal.codecHelp')}</p>
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 pt-2 border-t border-border/30">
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
          ) : null}

          {urlChanged ? (
            <p className="text-[11px] leading-relaxed text-text-muted bg-card border border-border/40 rounded-lg px-3 py-2">
              {redactCameraUrl(target.id)}
            </p>
          ) : null}
        </div>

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
          <div className="flex gap-2 justify-end">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg bg-input hover:bg-card border border-border/50 text-text-muted hover:text-text px-4 py-2 text-xs font-medium transition-colors cursor-pointer"
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              disabled={submitting || !canSave}
              onClick={() => void handleSubmit()}
              className={`rounded-lg px-4 py-2 text-xs font-semibold transition-colors border ${
                !canSave
                  ? 'bg-input/50 border-border/30 text-text-muted/50 cursor-not-allowed'
                  : 'bg-text text-bg border-transparent hover:opacity-90 shadow-sm cursor-pointer'
              }`}
            >
              {submitting ? t('monitoring.saving') : t('common.save')}
            </button>
          </div>
        </footer>
      </div>
    </div>
  )

  const portalTarget = sdk.ui?.overlayRoot?.()
  return portalTarget ? createPortal(modalContent, portalTarget) : modalContent
}
