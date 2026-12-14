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

type EditHelpTopic = 'economy' | 'previewWidth' | 'codec' | null

function isValidCameraUrl(url: string): boolean {
  const value = url.trim()
  if (!value) return false
  return /^(https?:\/\/|rtsp:\/\/).+/i.test(value)
}

const EDIT_MODAL_CSS = `
.mv-editcam-canvas {
  container-type: inline-size;
}
.mv-edit-inner {
  width: min(760px, 100%);
  margin: 0 auto;
  padding-left: 1.5rem;
  padding-right: 1.5rem;
}
.mv-form-body {
  container-type: inline-size;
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
  justify-content: center;
  border-radius: 6px;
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
  justify-content: center;
  width: 100%;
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
.mv-field-row-3 {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 0.75rem;
}
.mv-edit-opts-3 {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 0.75rem;
}
@container (min-width: 560px) {
  .mv-field-row-3 {
    grid-template-columns: minmax(0, 1.25fr) minmax(0, 0.85fr) minmax(0, 1fr);
    gap: 0.75rem;
  }
  .mv-edit-opts-3 {
    grid-template-columns: minmax(0, 1.05fr) minmax(0, 0.95fr) minmax(0, 1.3fr);
    gap: 0.75rem;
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
  const [helpTopic, setHelpTopic] = useState<EditHelpTopic>(null)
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
    setHelpTopic(null)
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

  const toggleHelp = (topic: Exclude<EditHelpTopic, null>) => {
    setHelpTopic((prev) => (prev === topic ? null : topic))
  }

  const helpText =
    helpTopic === 'economy'
      ? t('cameras.addModal.economyModeHelp')
      : helpTopic === 'previewWidth'
        ? t('cameras.addModal.previewWidthHelp')
        : helpTopic === 'codec'
          ? t('cameras.addModal.codecHelp')
          : null

  const modalContent = (
    <div className="absolute inset-0 z-[100] flex flex-col bg-bg pointer-events-auto overflow-hidden">
      <style>{EDIT_MODAL_CSS}</style>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="vision-edit-camera-title"
        className="mv-editcam-canvas flex-1 min-h-0 flex flex-col bg-bg"
      >
        {/* Clean Full-Canvas Desktop Header */}
        <header className="border-b border-border/30 bg-bg shrink-0">
          <div className="mv-edit-inner flex items-center justify-between gap-4 py-4">
            <h2 id="vision-edit-camera-title" className="text-base font-semibold text-text tracking-tight truncate">
              {t('cameras.edit')}
            </h2>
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
        </header>

        <div className="mv-form-body flex-1 overflow-y-auto custom-scrollbar min-h-0">
          <div className="mv-edit-inner py-5 space-y-3.5">
            {isIp ? (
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
                    onClick={() => void fetchDiscovered()}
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

                {isDiscovering && discoveredCameras.length === 0 ? (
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
                ) : discoveredCameras.length > 0 ? (
                  <div className="mv-select-wrap">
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
                      className="mv-input mv-select"
                    >
                      <option value="">{t('cameras.addModal.selectDiscoveredCamera')}</option>
                      {discoveredCameras.map((cam) => (
                        <option key={cam.suggestedUrl} value={cam.suggestedUrl}>
                          {cam.name} ({cam.ip}) - ONVIF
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
            ) : null}

            <div className="mv-panel space-y-4">
              {isIp ? (
                <div className="space-y-3">
                  <div>
                    <label htmlFor="vision-edit-url" className="block text-[11px] font-medium text-text-muted mb-1">
                      {t('cameras.addModal.urlLabel')}
                    </label>
                    <input
                      id="vision-edit-url"
                      value={url}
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
                      className={`mv-input ${url ? 'mv-input-mono' : ''}`}
                    />
                  </div>

                  <div className="mv-field-row-3">
                    <div>
                      <label htmlFor="vision-edit-name" className="block text-[11px] font-medium text-text-muted mb-1">
                        {t('cameras.addModal.nameLabel')}
                      </label>
                      <input
                        id="vision-edit-name"
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        placeholder={t('cameras.addModal.namePlaceholder')}
                        className="mv-input"
                      />
                    </div>

                    <div>
                      <label htmlFor="vision-edit-username" className="block text-[11px] font-medium text-text-muted mb-1">
                        {t('cameras.addModal.usernameLabel')}
                      </label>
                      <input
                        id="vision-edit-username"
                        value={username}
                        onChange={(e) => setUsername(e.target.value)}
                        placeholder={t('cameras.addModal.usernamePlaceholder')}
                        className="mv-input"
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
              ) : (
                <div className="space-y-3">
                  <div>
                    <label htmlFor="vision-edit-name" className="block text-[11px] font-medium text-text-muted mb-1">
                      {t('cameras.addModal.nameLabel')}
                    </label>
                    <input
                      id="vision-edit-name"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder={t('cameras.addModal.namePlaceholder')}
                      className="mv-input"
                    />
                  </div>
                  <div>
                    <label htmlFor="vision-edit-url" className="block text-[11px] font-medium text-text-muted mb-1">
                      {t('cameras.addModal.urlLabel')}
                    </label>
                    <input
                      id="vision-edit-url"
                      value={url}
                      disabled
                      placeholder={t('cameras.addModal.urlPlaceholder')}
                      className={`mv-input ${url ? 'mv-input-mono' : ''}`}
                    />
                    <p className="text-[11px] text-text-muted mt-1.5">{t('cameras.optWebcam')}</p>
                  </div>
                </div>
              )}

              {isIp ? (
                <div className="pt-4 border-t border-border/30 space-y-3">
                  <div className="mv-edit-opts-3 items-end">
                    <div>
                      <span id="vision-edit-transport-label" className="block text-[11px] font-medium text-text-muted mb-1">
                        {t('cameras.addModal.transportLabel')}
                      </span>
                      <div role="radiogroup" aria-labelledby="vision-edit-transport-label" className="mv-seg-group">
                        {(['udp', 'tcp'] as const).map((mode) => {
                          const selected = transport === mode
                          return (
                            <div key={mode} className={`mv-seg-item ${selected ? 'mv-seg-item-active' : ''}`}>
                              <label className="mv-seg-label">
                                <input
                                  type="radio"
                                  name="vision-edit-transport"
                                  value={mode}
                                  checked={selected}
                                  onChange={() => setTransport(mode)}
                                  className="mv-sr-only"
                                />
                                <span>
                                  {t(mode === 'tcp' ? 'cameras.addModal.transportTcp' : 'cameras.addModal.transportUdp')}
                                </span>
                              </label>
                            </div>
                          )
                        })}
                      </div>
                    </div>

                    <div>
                      <div className="flex items-center justify-between gap-1 mb-1">
                        <label htmlFor="vision-edit-preview-width" className="text-[11px] font-medium text-text-muted truncate">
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
                          id="vision-edit-preview-width"
                          value={previewWidth}
                          onChange={(e) => setPreviewWidth(resolvePreviewWidth(Number(e.target.value)))}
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
                        <label htmlFor="vision-edit-codec" className="text-[11px] font-medium text-text-muted truncate">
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
                          id="vision-edit-codec"
                          value={codec}
                          onChange={(e) => setCodec(resolveRtspCodec(e.target.value))}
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
                        id="vision-edit-economy"
                        type="button"
                        role="switch"
                        aria-checked={economyMode}
                        onClick={() => setEconomyMode((v) => !v)}
                        style={{
                          backgroundColor: economyMode ? 'rgb(var(--accent))' : 'var(--color-border)'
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
                      <label htmlFor="vision-edit-economy" className="text-xs font-medium text-text cursor-pointer select-none">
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
              ) : null}
            </div>

            {isIp ? (
              <div className="space-y-2 pt-0.5">
                <div className="flex items-center justify-between gap-2">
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
            ) : null}

            {urlChanged ? (
              <p className="text-[11px] leading-relaxed text-text-muted border-l-2 border-border/60 pl-3 py-0.5">
                {redactCameraUrl(target.id)}
              </p>
            ) : null}
          </div>
        </div>

        <footer className="shrink-0 border-t border-border/30 bg-bg">
          <div className="mv-edit-inner py-3.5 flex flex-col gap-2">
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
                className="rounded-lg hover:bg-input text-text-muted hover:text-text px-4 py-2 text-xs font-medium transition-colors cursor-pointer"
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                disabled={submitting || !canSave}
                onClick={() => void handleSubmit()}
                className={`rounded-lg px-4 py-2 text-xs font-semibold transition-opacity ${
                  !canSave
                    ? 'bg-input/50 text-text-muted/50 cursor-not-allowed'
                    : 'bg-text text-bg hover:opacity-90 cursor-pointer'
                }`}
              >
                {submitting ? t('monitoring.saving') : t('common.save')}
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
