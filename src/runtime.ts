/**
 * MomAI Vision — extension worker runtime.
 *
 * Runs inside the extension host sandbox (persistent worker, reset:false).
 * Owns: camera sources (webcam via host bridge, IP/MJPEG via fetch), the CV
 * engine subprocess, the trigger engine, snapshots, alerts and overlays.
 * All camera/detection logic lives HERE — never in the host app.
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { decode, encode } from 'jpeg-js'
import { MotionGate } from './vision/motion'
import { ptLabel } from './vision/labels'
import { LatestWinsQueue } from './vision/detect-queue'
import { createFramePushQueue, type FramePushQueue } from './vision/frame-push'
import { shouldPushFrame } from './vision/frame-push-gate'
import { buildOrphanFfmpegKillScript, encodePowerShellCommand } from './vision/orphan-ffmpeg'
import {
  assertCameraUrlSafe,
  validateCameraUrl,
  fetchCameraUrlSafe,
  readResponseBytesWithLimit,
  MAX_SNAPSHOT_BODY_BYTES
} from './vision/camera-url'
import {
  discoverOnvifCameras,
  lookupArpMac,
  replaceUrlHost,
  extractUrlHost,
  type DiscoveredIpCamera
} from './vision/discovery'
import {
  dispatchPtzCommand,
  fetchPtzPresets,
  resolveOrProbePtzEndpoint,
  sanitizeCachedEndpoint,
  setPtzCachedEndpoint,
  type PtzDirection,
  type CachedEndpoint
} from './vision/onvif-ptz'
import {
  RTSP_FIRST_FRAME_WATCHDOG_MS,
  RTSP_FRESH_ATTEMPT_GRACE_MS,
  RTSP_MID_STREAM_CHECK_MS,
  RTSP_MID_STREAM_STALL_MS,
  RTSP_PREFERRED_TRANSPORT_DEFAULT,
  RTSP_PROFILE_SWITCH_DELAY_MS,
  buildRtspFfmpegArgs,
  createRtspDecoderLogThrottle,
  decideRtspProfileTransition,
  decideRtspReconnect,
  isBenignRtspStderr,
  isRtspBitstreamNoise,
  isRtspMidStreamStalled,
  nextReconnectDelayMs,
  resolveInitialTransport,
  resolvePreviewWidth,
  resolveRtspCodec,
  resolveEconomyMode,
  resolveRtspStreamProfile,
  shouldLogRetry,
  splitStderrLines,
  type RtspCodec,
  type RtspStreamProfile,
  type RtspTransport
} from './vision/rtsp'
import {
  createMonitorState,
  evaluateMonitor,
  inSchedule,
  normalizeClassName,
  automationTimingToMonitor,
  type MonitorConfig,
  type MonitorState,
  type MonitorAction,
  type Trigger,
  type Detection
} from './vision/triggers'
import { markRtspClearCooldown, rtspCooldownRemaining } from './vision/rtsp-cooldown'
import { redactCameraUrl, buildAuthenticatedUrl, parseCameraAuth } from './vision/rtsp-auth'
import {
  CREDENTIALS_KEY,
  credentialKey,
  getCredential,
  hasCredential,
  loadCredentialMap,
  putCredential,
  removeCredential,
  saveCredentialMap,
  type CredentialMap
} from './credentials'
import {
  FROZEN_HARD_COOLDOWN_MS,
  extractRtspHost,
  shouldHardResetFrozen
} from './vision/freeze-recovery'
import { filterDetectionsInZone, type Point } from './vision/zone'
import {
  loadSnapshots,
  recordSnapshot,
  deleteSnapshotRecord,
  clearSnapshots,
  pruneSnapshots,
  loadAlerts,
  recordAlert,
  trimAlerts,
  clearAlerts,
  deleteAlertsWhere,
  ALERT_RETENTION_MS,
  MAX_ALERTS,
  resolveSnapshotRetentionMs
} from './snapshots-store'

const SKILL_ID = process.env.MOMAI_EXTENSION_ID || 'momai-vision'
// A porta padrão do node-core do host é 8050 (não 8000).
const API_URL = process.env.MOMAI_API_URL || 'http://127.0.0.1:8050'
const SESSION_TOKEN = process.env.MOMAI_SESSION_TOKEN || ''
// Engine lives in cv/ next to runtime.js (installed layout) or in dist/cv/
// (repo layout mirrored by build for the .dev junction workflow).
const workerDir = path.dirname(fileURLToPath(import.meta.url))
const ENGINE_DIR = path.join(workerDir, 'cv', 'engine.cjs')
const ENGINE_DIR_FALLBACK = path.join(workerDir, 'dist', 'cv', 'engine.cjs')

interface MomaiBridge {
  log: (msg: string) => void
  sendEvent: (eventType: string, data: unknown) => void
  sendStructuredResponse: (data: unknown) => void
  storage: {
    get: (key: string) => Promise<unknown>
    set: (key: string, value: unknown, opts?: { ttlMs?: number }) => Promise<void>
    delete?: (key: string) => Promise<void>
  }
  collections?: {
    insert: (name: string, record: unknown) => Promise<{ id: number }>
    list: (name: string, opts?: { limit?: number }) => Promise<any[]>
    remove: (name: string, id: number) => Promise<unknown>
    clear: (name: string, opts?: { olderThanMs?: number }) => Promise<{ removed: number }>
  }
  loadAsset: (relativePath: string) => Promise<{ bytes: Uint8Array; text: string }>
  saveFile: (relativePath: string, content: Uint8Array | { bytes: Uint8Array } | string) => Promise<{ ok: boolean; path: string }>
  /** OS vault (Electron safeStorage) forwarded by the host; absent in standalone servers. */
  secureStorage?: {
    encrypt: (plain: string) => Promise<string | null>
    decrypt: (encryptedBase64: string) => Promise<string | null>
  }
}

let bridge: MomaiBridge | null = null

// ---------------------------------------------------------------------------
// Host HTTP API
// ---------------------------------------------------------------------------

// Deadline padrão das chamadas ao host. O bridge interno do host tem timeouts
// de até 30s por operação; sem um teto local aqui, um host/bridge travado
// deixava sockets e promises pendurados indefinidamente no worker.
const HOST_FETCH_TIMEOUT_MS = 15000

type HostFetchInit = RequestInit & { timeoutMs?: number }

function composeAbortSignals(signals: Array<AbortSignal | null | undefined>): AbortSignal | undefined {
  const valid = signals.filter((s): s is AbortSignal => Boolean(s))
  if (valid.length === 0) return undefined
  if (valid.length === 1) return valid[0]
  const anyFn = (AbortSignal as unknown as { any?: (list: AbortSignal[]) => AbortSignal }).any
  if (typeof anyFn === 'function') return anyFn(valid)
  const controller = new AbortController()
  for (const signal of valid) {
    if (signal.aborted) {
      controller.abort(signal.reason)
      break
    }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true })
  }
  return controller.signal
}

async function hostFetch(pathname: string, init: HostFetchInit = {}): Promise<Response> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-extension-id': SKILL_ID
  }
  if (SESSION_TOKEN) headers['Authorization'] = `Bearer ${SESSION_TOKEN}`
  if (init.headers) {
    Object.assign(headers, init.headers as Record<string, string>)
  }
  const timeoutMs =
    typeof init.timeoutMs === 'number' && Number.isFinite(init.timeoutMs) && init.timeoutMs > 0
      ? init.timeoutMs
      : HOST_FETCH_TIMEOUT_MS
  const { timeoutMs: _timeoutMs, signal: externalSignal, ...rest } = init
  const deadline = new AbortController()
  const timer = setTimeout(() => {
    try {
      deadline.abort(new Error(`host request timed out after ${timeoutMs}ms: ${pathname}`))
    } catch { }
  }, timeoutMs)
  const unrefTimer = timer as unknown as { unref?: () => void }
  if (typeof unrefTimer.unref === 'function') unrefTimer.unref()
  try {
    const signal = composeAbortSignals([externalSignal, deadline.signal])
    return await fetch(`${API_URL}${pathname}`, {
      ...rest,
      headers,
      ...(signal ? { signal } : {})
    })
  } finally {
    clearTimeout(timer)
  }
}

async function hostJson<T>(pathname: string, init: HostFetchInit = {}): Promise<T> {
  const res = await hostFetch(pathname, init)
  if (!res.ok) {
    throw new Error(`host request failed: ${pathname} (${res.status})`)
  }
  return (await res.json()) as T
}

// Limita qualquer chamada ao host (fetch/IPC) com um timeout firme. O host
// (node-core → bridge da câmera → hidden window) tem timeouts internos de 30s
// por operação de hardware; esperar isso no worker bloqueia o fluxo de UI
// (ex.: o modal "Adicionar câmera" espera o list_cameras). Com este limite,
// nenhuma chamada ao host segura a resposta de um comando por mais que o
// valor configurado — a operação continua no fundo e converge pelos retries
// do sync (5s) / reconnect, mas nunca mais trava o caller. O 4º argumento
// opcional (AbortController/AbortSignal) aborta a operação subjacente quando
// o deadline estoura ou quando o sinal externo já foi abortado.
export function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
  abort?: AbortController | AbortSignal
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const controller =
      abort && typeof (abort as AbortController).abort === 'function'
        ? (abort as AbortController)
        : undefined
    const signal = controller ? controller.signal : (abort as AbortSignal | undefined)
    let timer: ReturnType<typeof setTimeout> | undefined
    let settled = false
    const abortError = (): Error => {
      const reason = signal?.reason
      if (reason instanceof Error) return reason
      return new Error(`${label} aborted`)
    }
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(abortError())
    }
    if (signal?.aborted) {
      promise.catch(() => { })
      reject(abortError())
      return
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      const err = new Error(`${label} timed out after ${ms}ms`)
      try {
        controller?.abort(err)
      } catch { }
      reject(err)
    }, ms)
    promise.then(
      (v) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(v)
      },
      (e) => {
        if (settled) return
        settled = true
        cleanup()
        reject(e)
      }
    )
  })
}

// Redige credenciais embutidas em URLs antes de logar/persistir/retornar
// stderr do FFmpeg, lastError e mensagens de erro. Cobre múltiplas URLs na
// mesma linha (redactCameraUrl sozinho só troca a primeira ocorrência).
export function redactLogText(text: string): string {
  if (!text || typeof text !== 'string') return ''
  return text
    .split(/(\s+)/)
    .map((part) => (/:\/\//.test(part) ? redactCameraUrl(part) : part))
    .join('')
    .replace(/:\/\/[^@\s]*@/g, '://***@')
}

// Escapa curingas do operador -like do PowerShell (* ? [ ]) e o próprio
// backtick de escape antes de o host montar o padrão do filtro.
export function escapePowerShellLikePattern(value: string): string {
  return String(value || '').replace(/[`*?\[\]]/g, '`$&')
}

// Log com throttle por chave: evita inundar o log em falhas repetitivas de
// storage/tick sem esconder o primeiro erro.
const logThrottleAt = new Map<string, number>()
function logThrottled(key: string, message: string, intervalMs: number = 10000): void {
  const now = Date.now()
  const last = logThrottleAt.get(key) || 0
  if (now - last < intervalMs) return
  logThrottleAt.set(key, now)
  bridge?.log(message)
}

// Envolve hostFetch com o mesmo deadline e abortando a requisição subjacente.
async function timedHostFetch(
  pathname: string,
  init: HostFetchInit = {},
  ms: number = HOST_FETCH_TIMEOUT_MS,
  label: string = `host ${pathname}`
): Promise<Response> {
  const controller = new AbortController()
  const signal = composeAbortSignals([init.signal, controller.signal])
  return withTimeout(
    hostFetch(pathname, { ...init, ...(signal ? { signal } : {}) }),
    ms,
    label,
    controller
  )
}

// ---------------------------------------------------------------------------
// Cameras
// ---------------------------------------------------------------------------

interface CameraEntry {
  id: string
  name: string
  source: 'webcam' | 'ip'
  deviceId?: string
  url?: string
  /** Decrypted credentials kept in memory only (never persisted). */
  username?: string
  password?: string
  /** User-chosen RTSP transport. Retries never switch transports. */
  transport?: RtspTransport
  /** MJPEG preview width in px (curated set; 640 default). */
  previewWidth?: number
  /** Video codec protocol for RTSP cameras ('h264' default or 'h265'). */
  codec?: RtspCodec
  /** Economy mode: throttle background FPS when no viewer is attached (false default). */
  economyMode?: boolean
  /** ONVIF endpoint reference URN or unique hardware ID */
  urn?: string
  /** Network MAC address if discovered */
  macAddress?: string
}

const ipCameras: CameraEntry[] = []
let webcamCache: CameraEntry[] = []

interface StoredConfig {
  retentionDays?: number
  maxSnapshots?: number
  ipCameras?: Array<{
    id: string
    name: string
    /** Clean URL only: credentials live encrypted in the credential store. */
    url: string
    transport?: RtspTransport
    previewWidth?: number
    codec?: RtspCodec
    economyMode?: boolean
    urn?: string
    macAddress?: string
  }>
  selectedCameras?: string[]
  pausedCameras?: string[]
  sendActions?: MonitorAction[]
  detectionZones?: Record<string, Point[]>
  showBoxes?: Record<string, boolean>
  showZones?: Record<string, boolean>
}

// Cache da config: o bridge.storage.get lê o config.json do DISCO a cada
// chamada. O toolGetFrame chamava loadConfig a cada frame (66ms × N câmeras),
// saturando o worker com I/O de disco e atrasando cada resposta (~2s por
// frame). Agora a leitura real acontece no máximo a cada 2s; o toolConfigure
// invalida o cache para a mudança valer na hora.
let _configCache: StoredConfig | null = null
let _configCacheAt = 0

async function loadConfig(): Promise<StoredConfig> {
  const now = Date.now()
  if (_configCache && now - _configCacheAt < 2000) return _configCache
  const config = ((await bridge!.storage.get('config')) || {}) as StoredConfig
  _configCache = config || {}
  _configCacheAt = now
  return _configCache
}

function invalidateConfigCache(): void {
  _configCacheAt = 0
}

// Serializa read-modify-write do config: toolConfigure, reload_camera e o
// remap de webcam escrevem concorrentemente (poll 5s + ações do usuário); um
// merge ingênuo lê o arquivo antigo e a última gravação vence, perdendo
// campos escritos no meio. A promise chain faz cada escrita ler o estado mais
// recente antes de gravar.
let configWriteChain: Promise<void> = Promise.resolve()

function withConfigWriteLock<T>(task: () => Promise<T>): Promise<T> {
  const result = configWriteChain.then(task, task)
  configWriteChain = result.then(
    () => { },
    () => { }
  )
  return result
}

/** Lê o config atual, aplica `mutator` e persiste (serializado). */
async function updateConfig(mutator: (config: StoredConfig) => void): Promise<StoredConfig> {
  return withConfigWriteLock(async () => {
    const current = ((await bridge!.storage.get('config')) || {}) as StoredConfig
    mutator(current)
    await bridge!.storage.set('config', current)
    invalidateConfigCache()
    return current
  })
}

// ---------------------------------------------------------------------------
// Camera credentials (OS vault / encrypted at rest)
// ---------------------------------------------------------------------------

let credentialMap: CredentialMap | null = null
let credentialsMigrated = false

async function credentialStore(): Promise<CredentialMap> {
  if (!credentialMap) {
    credentialMap = bridge ? await loadCredentialMap(bridge.storage) : {}
  }
  return credentialMap
}

/**
 * One-time migration of legacy configs that embedded `user:pass@` in the
 * camera URL. Moves the secret into the encrypted store, rewrites the config
 * to the clean URL and remaps every reference (selection, pause, zones and
 * persisted monitors) so nothing loses its camera.
 */
async function migrateCameraCredentials(): Promise<void> {
  if (credentialsMigrated || !bridge) return
  credentialsMigrated = true
  try {
    const config = await loadConfig()
    const cameras = Array.isArray(config.ipCameras) ? config.ipCameras : []
    const remap = new Map<string, string>()
    const map = await credentialStore()
    let changed = false
    for (const cam of cameras) {
      if (!cam || typeof cam.url !== 'string') continue
      const parsed = parseCameraAuth(cam.url)
      if (!parsed.username && !parsed.password) continue
      const cleanUrl = parsed.cleanUrl
      remap.set(`ip:${cam.url}`, `ip:${cleanUrl}`)
      if (parsed.password) {
        await putCredential(
          bridge.storage,
          bridge.secureStorage,
          map,
          cleanUrl,
          parsed.username,
          parsed.password
        )
      }
      cam.url = cleanUrl
      // The stored id mirrors the URL and must not keep the legacy secret.
      if (typeof cam.id === 'string' && cam.id.startsWith('ip:')) {
        cam.id = `ip:${cleanUrl}`
      }
      changed = true
    }
    if (!changed) return
    const remapId = (id: string): string => remap.get(id) ?? id
    const remapList = (list?: string[]): string[] | undefined =>
      Array.isArray(list) ? list.map(remapId) : list
    const remapRecord = <T>(record?: Record<string, T>): Record<string, T> | undefined => {
      if (!record) return record
      const next: Record<string, T> = {}
      for (const [key, value] of Object.entries(record)) next[remapId(key)] = value
      return next
    }
    await updateConfig((cfg) => {
      cfg.ipCameras = cameras
      cfg.selectedCameras = remapList(cfg.selectedCameras)
      cfg.pausedCameras = remapList(cfg.pausedCameras)
      cfg.detectionZones = remapRecord(cfg.detectionZones)
      cfg.showBoxes = remapRecord(cfg.showBoxes)
      cfg.showZones = remapRecord(cfg.showZones)
    })
    try {
      const stored = (await bridge.storage.get('monitors')) as Array<{ cameraId?: string }> | null
      if (Array.isArray(stored)) {
        let monitorsChanged = false
        for (const monitor of stored) {
          if (monitor && typeof monitor.cameraId === 'string' && remap.has(monitor.cameraId)) {
            monitor.cameraId = remapId(monitor.cameraId)
            monitorsChanged = true
          }
        }
        if (monitorsChanged) await bridge.storage.set('monitors', stored)
      }
    } catch { }
    bridge.log(`[vision] migrated ${remap.size} camera credential(s) out of plain URLs`)
  } catch (err) {
    credentialsMigrated = false
    bridge.log(
      `[vision] camera credential migration failed: ${err instanceof Error ? err.message : String(err)}`
    )
  }
}

/** Resolves stored credentials and builds the authenticated URL used in memory. */
async function authenticateCameraUrl(
  cleanUrl: string
): Promise<{ url: string; username?: string; password?: string }> {
  if (!bridge) return { url: cleanUrl }
  const map = await credentialStore()
  const credential = await getCredential(bridge.storage, bridge.secureStorage, map, cleanUrl)
  if (!credential) return { url: cleanUrl }
  return {
    url: buildAuthenticatedUrl(cleanUrl, credential.username, credential.password),
    username: credential.username,
    password: credential.password
  }
}

async function syncIpCameras(): Promise<void> {
  await migrateCameraCredentials()
  const config = await loadConfig()
  ipCameras.length = 0
  for (const cam of config.ipCameras || []) {
    if (cam && cam.url && typeof cam.url === 'string') {
      const cleanUrl = credentialKey(cam.url)
      const auth = await authenticateCameraUrl(cleanUrl)
      const transport = cam.transport === 'tcp' || cam.transport === 'udp' ? cam.transport : undefined
      ipCameras.push({
        id: `ip:${cleanUrl}`,
        name: cam.name || 'Câmera IP',
        source: 'ip',
        url: auth.url,
        username: auth.username,
        password: auth.password,
        transport,
        previewWidth: resolvePreviewWidth(cam.previewWidth),
        codec: resolveRtspCodec(cam.codec),
        economyMode: resolveEconomyMode(cam.economyMode),
        urn: cam.urn,
        macAddress: cam.macAddress
      })
    }
  }
  restartStreamsOnPreviewWidthChange()

  // Preaquece o endpoint ONVIF PTZ de câmeras IP em background para que o primeiro clique responda instantaneamente
  for (const cam of ipCameras) {
    const host = extractRtspHost(cam.url || cam.id)
    if (host) {
      void resolveOrProbePtzEndpoint(host, cam.username, cam.password).catch(() => { })
    }
  }
}

/**
 * A preview-width or codec change in the config only takes effect on a new FFmpeg
 * session, so restart just the affected camera (best effort, background).
 */
function restartStreamsOnPreviewWidthChange(): void {
  for (const cam of ipCameras) {
    const entry = mjpegStreams.get(cam.id)
    if (!entry) continue
    const nextEconomyMode = resolveEconomyMode(cam.economyMode)
    if (entry.economyMode !== nextEconomyMode) {
      entry.economyMode = nextEconomyMode
      evaluateRtspProfile(cam.id)
    }
    const widthMatches = entry.previewWidth === resolvePreviewWidth(cam.previewWidth)
    const codecMatches = entry.codec === resolveRtspCodec(cam.codec)
    if (widthMatches && codecMatches) continue
    bridge?.log(
      `[vision] stream settings for ${cam.name} changed (${entry.previewWidth}w/${entry.codec} → ${resolvePreviewWidth(cam.previewWidth)}w/${resolveRtspCodec(cam.codec)}), restarting stream`
    )
    stopMjpeg(cam.id)
    void startMjpeg(cam).catch(() => { })
  }
}

let webcamEnumeratedOnce = false
let webcamRefreshInFlight: Promise<void> | null = null
let lastWebcamRefreshAt = 0

async function refreshWebcams(force = false): Promise<void> {
  await syncIpCameras()
  const now = Date.now()
  if (!force && webcamEnumeratedOnce && now - lastWebcamRefreshAt < 10_000) {
    return
  }
  if (webcamRefreshInFlight) {
    return webcamRefreshInFlight
  }
  const task = (async () => {
    // O /media/camera/* valida a permissão contra o registry do host. No boot,
    // o worker pode chamar ANTES do skill ser indexado (403 transitório) —
    // retries com backoff garantem que o cache de webcams seja populado assim
    // que o registry do host estiver pronto.
    // CADA tentativa é limitada (2.5s): o bridge da câmera tem timeout interno
    // de 30s por operação e, sem este limite, o pior caso aqui era 8×30s = 4
    // minutos segurando o boot (restoreMonitors) e os comandos list_cameras.
    const maxAttempts = webcamEnumeratedOnce ? 2 : 8
    let lastErr: unknown = null
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const listController = new AbortController()
        const data = await withTimeout(
          hostJson<{ cameras: Array<{ deviceId: string; label: string }> }>('/media/camera/list', {
            signal: listController.signal
          }),
          2500,
          'camera list',
          listController
        )
        if (Array.isArray(data?.cameras)) {
          webcamCache = data.cameras.map((cam) => ({
            id: `webcam:${cam.deviceId}`,
            name: cam.label || 'Webcam',
            source: 'webcam',
            deviceId: cam.deviceId
          }))
          webcamEnumeratedOnce = true
          lastWebcamRefreshAt = Date.now()
          return
        }
      } catch (err) {
        lastErr = err
        if (attempt < maxAttempts - 1) {
          const delay = Math.min(2000, 300 * (attempt + 1))
          await new Promise((r) => setTimeout(r, delay))
        }
      }
    }
    bridge?.log(`[vision] webcam list failed: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`)
    if (!webcamEnumeratedOnce) {
      webcamCache = []
    }
  })()
  webcamRefreshInFlight = task.finally(() => {
    if (webcamRefreshInFlight === task) {
      webcamRefreshInFlight = null
    }
  })
  return webcamRefreshInFlight
}

function listCameras(): CameraEntry[] {
  return [...webcamCache, ...ipCameras]
}

/**
 * Returns only the cameras that have actually been added/selected by the user.
 * Discovered computer webcams that were never added are excluded from the main
 * views and status.
 */
async function getConfiguredCameras(): Promise<CameraEntry[]> {
  const config = await loadConfig()
  const selectedSet = new Set(config.selectedCameras || [])

  const result: CameraEntry[] = []
  const addedIds = new Set<string>()

  // 1. Webcams selected by the user
  for (const id of selectedSet) {
    if (!id.startsWith('webcam:')) continue
    if (addedIds.has(id)) continue
    addedIds.add(id)
    const cached = webcamCache.find((c) => c.id === id)
    if (cached) {
      result.push(cached)
    } else {
      result.push({
        id,
        name: 'Webcam',
        source: 'webcam',
        deviceId: id.slice('webcam:'.length)
      })
    }
  }

  // 2. IP cameras configured in config.ipCameras
  for (const ipCam of ipCameras) {
    if (addedIds.has(ipCam.id)) continue
    addedIds.add(ipCam.id)
    result.push(ipCam)
  }

  return result
}

function findCamera(id: string): CameraEntry | undefined {
  if (!id) return undefined
  const cameras = listCameras()
  const direct = cameras.find((c) => c.id === id)
  if (direct) return direct
  const norm = id.trim().toLowerCase()
  const byName =
    cameras.find((c) => c.name.trim().toLowerCase() === norm) ||
    cameras.find((c) => c.name.trim().toLowerCase().includes(norm))
  if (byName) return byName
  // Fallback para câmera IP: se o ID for no formato "ip:..." e houver apenas 1 câmera IP
  // no sistema, resolve essa câmera para evitar órfãos após troca de IP por DHCP
  if (id.startsWith('ip:')) {
    const ipCams = cameras.filter((c) => c.source === 'ip')
    if (ipCams.length === 1) return ipCams[0]
  }
  return undefined
}

// MJPEG stream client — keeps the latest frame in memory, nothing on disk.
// O frame é guardado como Buffer BINÁRIO; o encode base64 (caro, ~24x/s por
// câmera) só acontece sob demanda quando getCameraFrame() é chamado (ticker
// de monitor 1/s), nunca no caminho quente do stream.
interface StreamEntry {
  controller: AbortController
  latest: Buffer | null
  latestTs: number
  /** Última vez que um consumidor (ticker/get_frame/snapshot) leu o frame. */
  lastConsumerTs: number
  /** Preview subscribers reported by the host (null until the first response). */
  subscribers: number | null
  /** Last frame push to the host, used by the subscriber-aware cadence gate. */
  lastPushAt: number
  /** Preview width this session was spawned with (restart on change). */
  previewWidth: number
  /** Video codec this session was spawned with (restart on change). */
  codec: RtspCodec
  /** Whether background FPS throttling (Economy Mode) is enabled for this camera. */
  economyMode: boolean
  /** Active RTSP stream profile ('live' | 'monitor' | 'standby'). */
  profile: RtspStreamProfile
  /** Timestamp of the last time subscribers > 0 was observed. */
  lastLiveAt: number
  /** Switch FFmpeg profile in-place without clearing latest cached frame. */
  switchProfile?: (nextProfile: RtspStreamProfile) => void
}
const mjpegStreams = new Map<string, StreamEntry>()
function parseCameraUrl(rawUrl: string): { urlsToTry: string[]; headers: Record<string, string> } {
  const headers: Record<string, string> = {}
  let urlStr = rawUrl.trim()
  const urlsToTry: string[] = []

  if (urlStr.startsWith('rtsp://')) {
    try {
      const match = urlStr.match(/^rtsp:\/\/(?:([^:@]+):([^@]+)@)?([^:/]+)(?::(\d+))?(.*)$/)
      if (match) {
        const [, user, pass, host, port, path] = match
        const creds = user && pass ? `${user}:${pass}` : ''
        const authPrefix = creds ? `${encodeURIComponent(user)}:${encodeURIComponent(pass)}@` : ''
        const baseHost = host
        urlsToTry.push(`http://${authPrefix}${baseHost}:5000/onvif/snapshot`)
        urlsToTry.push(`http://${authPrefix}${baseHost}:8080/video`)
        urlsToTry.push(`http://${authPrefix}${baseHost}:8080/snapshot.jpg`)
        urlsToTry.push(`http://${authPrefix}${baseHost}/snapshot.jpg`)
        urlsToTry.push(`http://${authPrefix}${baseHost}:${port || 554}${path || '/onvif1'}`)
      }
    } catch { }
    if (urlsToTry.length === 0) {
      urlsToTry.push(urlStr.replace(/^rtsp:\/\//, 'http://'))
    }
  } else {
    urlsToTry.push(urlStr)
  }

  return { urlsToTry, headers }
}

// One POST in flight per camera, latest frame wins while the host responds.
// Overlapping fire-and-forget POSTs could reach /media/camera/frame/* out of
// order under load, and the host relays frames by arrival order — the preview
// then steps back one frame before resuming. Serializing keeps the stream
// monotonic; frames that lose the race are counted as drops (fine for live).
const framePushQueues = new Map<string, FramePushQueue>()

const FRAME_PUSH_TIMEOUT_MS = 2500

function framePushQueueFor(cameraId: string): FramePushQueue {
  let queue = framePushQueues.get(cameraId)
  if (!queue) {
    queue = createFramePushQueue({
      send: async (buf: Uint8Array) => {
        // Timeout covers a busy host: aborting too early under CPU load
        // (YOLO at 100%) starves the preview while detection keeps working;
        // failures are counted in the camera metrics (get_status).
        const ac = new AbortController()
        const t = setTimeout(() => ac.abort(), FRAME_PUSH_TIMEOUT_MS)
        try {
          const res = await hostFetch(`/media/camera/frame/${encodeURIComponent(cameraId)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'image/jpeg' },
            body: new Uint8Array(buf),
            signal: ac.signal as any
          })
          // The host reports the live preview subscriber count so the push
          // gate can drop to a heartbeat when nobody is watching. Older hosts
          // omit the field; subscribers stays null ("unknown" = no throttle).
          if (res.ok) {
            const payload = (await res.json().catch(() => null)) as {
              subscribers?: unknown
            } | null
            const entry = mjpegStreams.get(cameraId)
            if (entry && payload && typeof payload.subscribers === 'number') {
              entry.subscribers = payload.subscribers
              if (payload.subscribers > 0) {
                entry.lastLiveAt = Date.now()
              }
              evaluateRtspProfile(cameraId)
            }
          }
        } finally {
          clearTimeout(t)
        }
      },
      onDrop: () => {
        metricFor(cameraId).framesDropped++
        metricFor(cameraId).pushDropped++
      },
      onError: () => {
        metricFor(cameraId).pushFailed++
      }
    })
    framePushQueues.set(cameraId, queue)
  }
  return queue
}

function evaluateRtspProfile(cameraId: string): void {
  const entry = mjpegStreams.get(cameraId)
  if (!entry || !entry.switchProfile || entry.controller.signal.aborted) return
  const hasActiveMonitor = getActiveMonitorsForCamera(cameraId).length > 0
  const desiredProfile = resolveRtspStreamProfile({
    subscribers: entry.subscribers,
    hasActiveMonitor,
    economyMode: entry.economyMode
  })
  const decision = decideRtspProfileTransition({
    currentProfile: entry.profile,
    desiredProfile,
    lastLiveAt: entry.lastLiveAt,
    now: Date.now()
  })
  if (decision.switchNow && decision.nextProfile !== entry.profile) {
    bridge?.log(`[vision] RTSP: switching ${cameraId} profile (${entry.profile} → ${decision.nextProfile})`)
    entry.switchProfile(decision.nextProfile)
  }
}

function disposeFramePushQueue(cameraId: string): void {
  framePushQueues.get(cameraId)?.dispose()
  framePushQueues.delete(cameraId)
}

function pushIpFrameToHost(cameraId: string, frameData: Buffer | string): void {
  const entry = mjpegStreams.get(cameraId)
  const now = Date.now()
  if (
    entry &&
    !shouldPushFrame({ lastPushAt: entry.lastPushAt, now, subscribers: entry.subscribers })
  ) {
    metricFor(cameraId).pushThrottled++
    return
  }
  if (entry) entry.lastPushAt = now
  const buf = Buffer.isBuffer(frameData) ? frameData : Buffer.from(frameData, 'base64')
  framePushQueueFor(cameraId).push(buf)
}

async function startMjpeg(camera: CameraEntry): Promise<void> {
  if (isCameraPausedById(camera.id) && !reloadingCameras.has(camera.id)) return
  if (rtspConnectingCams.has(camera.id)) return
  if (mjpegStreams.has(camera.id)) return
  if (rtspSessions.has(camera.id)) return

  // SSRF: só http/https/rtsp e nunca loopback/link-local/metadata (a
  // validação completa com DNS acontece no toolConfigure; aqui a checagem
  // síncrona pega esquema/literal — configs legadas não validam o stream).
  if (camera.url) {
    const validation = validateCameraUrl(camera.url)
    if (!validation.ok) {
      bridge?.log(`[vision] câmera ${camera.name}: URL bloqueada (${validation.error}) — stream ignorado`)
      return
    }
  }

  // RTSP direto: se a URL for rtsp://, conecta diretamente via FFmpeg sem passar
  // pelos fallbacks HTTP lentos (evita atraso de até 15s e timeouts).
  const isRtsp = !!camera.url && camera.url.startsWith('rtsp://')
  if (isRtsp) {
    void startRtspStream(camera).catch((e) => {
      bridge?.log(`[vision] RTSP start failed for ${camera.name}: ${e instanceof Error ? e.message : String(e)}`)
    })
    return
  }

  const controller = new AbortController()
  const entry: StreamEntry = {
    controller,
    latest: null,
    latestTs: 0,
    lastConsumerTs: Date.now(),
    subscribers: null,
    lastPushAt: 0,
    previewWidth: resolvePreviewWidth(camera.previewWidth),
    codec: resolveRtspCodec(camera.codec),
    economyMode: resolveEconomyMode(camera.economyMode),
    profile: 'live',
    lastLiveAt: 0
  }
  mjpegStreams.set(camera.id, entry)

  void (async () => {
    try {
      const { urlsToTry } = parseCameraUrl(camera.url!)
      let activeUrl = urlsToTry[0]

      for (const targetUrl of urlsToTry) {
        if (controller.signal.aborted) break
        const validation = await assertCameraUrlSafe(targetUrl).catch(() => ({
          ok: false as const,
          error: 'falha ao validar URL'
        }))
        if (!validation.ok) continue
        try {
          let reqUrl = targetUrl
          const reqHeaders: Record<string, string> = {}
          try {
            const parsed = new URL(targetUrl)
            if (parsed.username || parsed.password) {
              const creds = `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`
              reqHeaders['Authorization'] = `Basic ${Buffer.from(creds).toString('base64')}`
              parsed.username = ''
              parsed.password = ''
              reqUrl = parsed.toString()
            }
          } catch { }

          // Timeout curto por candidato: não segurar a thread da webcam por 21s de TCP timeout
          // se o IP estiver com URL/path errado (ex.: rtsp /onvif1 inexistente). Cada tentativa
          // tem no máximo 3s — se falhar, tenta próximo candidato e só depois RTSP.
          // Redirect manual + revalidação de Location (mesmo host/validador SSRF).
          // O controller por candidato garante cancelamento efetivo no timeout.
          const candidateController = new AbortController()
          const candidateSignal = composeAbortSignals([controller.signal, candidateController.signal])
          const fetched = await withTimeout(
            fetchCameraUrlSafe(reqUrl, {
              headers: reqHeaders,
              ...(candidateSignal ? { signal: candidateSignal } : {})
            }),
            3000,
            `http candidate ${redactLogText(reqUrl)}`,
            candidateController
          ).catch(() => null)
          if (!fetched) continue
          const res = fetched.response
          reqUrl = fetched.finalUrl
          if (!res.ok || !res.body) continue

          const contentType = res.headers.get('content-type') || ''

          // Single JPEG snapshot endpoint — muitas IPs baratas entregam JPEG estático até 1-5fps.
          // Poll adaptativo: mede duração do fetch, aplica backoff exponencial em falha e registra métrica.
          if (contentType.toLowerCase().includes('image/jpeg')) {
            let jpegBytes: Uint8Array
            try {
              jpegBytes = await readResponseBytesWithLimit(res, MAX_SNAPSHOT_BODY_BYTES)
            } catch {
              continue
            }
            const jpegBuffer = Buffer.from(jpegBytes)
            if (jpegBuffer.byteLength === 0) continue
            entry.latest = jpegBuffer
            entry.latestTs = Date.now()
            pushIpFrameToHost(camera.id, jpegBuffer)
            activeUrl = targetUrl

            let failCount = 0
            while (!controller.signal.aborted) {
              const started = Date.now()
              let ok = false
              try {
                const pollController = new AbortController()
                const pollSignal = composeAbortSignals([controller.signal, pollController.signal])
                const snapFetched = await withTimeout(
                  fetchCameraUrlSafe(reqUrl, {
                    headers: reqHeaders,
                    ...(pollSignal ? { signal: pollSignal } : {})
                  }),
                  4000,
                  'snapshot poll',
                  pollController
                ).catch(() => null)
                if (snapFetched) reqUrl = snapFetched.finalUrl
                const snapRes = snapFetched?.response ?? null
                if (snapRes && !snapRes.ok) {
                  try { await snapRes.body?.cancel() } catch { }
                }
                if (snapRes && snapRes.ok) {
                  const jpegPollBytes = await readResponseBytesWithLimit(
                    snapRes,
                    MAX_SNAPSHOT_BODY_BYTES
                  )
                  const jpegPollBuffer = Buffer.from(jpegPollBytes)
                  if (jpegPollBuffer.byteLength > 0) {
                    const fetchMs = Date.now() - started
                    const m = metricFor(camera.id)
                    m.fetchMs.push(fetchMs)
                    if (m.fetchMs.length > 30) m.fetchMs.shift()
                    m.snapshotPollMs.push(fetchMs)
                    if (m.snapshotPollMs.length > 30) m.snapshotPollMs.shift()
                    entry.latest = jpegPollBuffer
                    entry.latestTs = Date.now()
                    pushIpFrameToHost(camera.id, jpegPollBuffer)
                    ok = true
                  }
                }
              } catch { }
              if (controller.signal.aborted) break
              if (ok) {
                failCount = 0
                const wait = Math.max(0, 42 - (Date.now() - started))
                if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
              } else {
                failCount = Math.min(failCount + 1, 6)
                const backoff = Math.min(2000, 100 * Math.pow(1.8, failCount))
                await new Promise((resolve) => setTimeout(resolve, backoff))
              }
            }
            return
          }

          // MJPEG Stream binary reader — scans raw Uint8Array chunks for JPEG SOI (0xFFD8) and EOI (0xFFD9)
          // Otimizado: evita cópia extra quando o buffer pendente está vazio (caso comum LAN: 1 chunk = 1 frame)
          // e mede parseMs por chunk para diagnóstico.
          const reader = res.body.getReader()
          const SOI = Buffer.from([0xff, 0xd8])
          const EOI = Buffer.from([0xff, 0xd9])
          let streamBuf: any = Buffer.alloc(0)
          while (!controller.signal.aborted) {
            const { done, value } = await reader.read()
            if (done) break
            if (value) {
              if (streamBuf.length === 0) {
                streamBuf = Buffer.isBuffer(value as Buffer) ? (value as Buffer) : Buffer.from(value as Uint8Array)
              } else {
                streamBuf = Buffer.concat([streamBuf, Buffer.isBuffer(value as Buffer) ? (value as Buffer) : Buffer.from(value as Uint8Array)])
              }
              const tParse0 = Date.now()
              while (true) {
                const soi = streamBuf.indexOf(SOI)
                if (soi === -1) break
                const eoi = streamBuf.indexOf(EOI, soi + 2)
                if (eoi === -1) break
                const frame = streamBuf.subarray(soi, eoi + 2) as Buffer
                streamBuf = streamBuf.subarray(eoi + 2) as Buffer
                entry.latest = Buffer.from(frame)
                entry.latestTs = Date.now()
                pushIpFrameToHost(camera.id, frame)
              }
              const parseMs = Date.now() - tParse0
              if (parseMs > 0) {
                const m = metricFor(camera.id)
                m.parseMs.push(parseMs)
                if (m.parseMs.length > 30) m.parseMs.shift()
              }
              if (streamBuf.length > 5 * 1024 * 1024) {
                streamBuf = Buffer.alloc(0)
              }
            }
          }
          return
        } catch {
          // try next URL candidate
        }
      }
      // All HTTP fallback URLs failed — if the original URL was rtsp://,
      // try the raw RTSP client com timeout isolado (não bloquear webcam).
      if (isRtsp) {
        mjpegStreams.delete(camera.id) // release slot for startRtspStream
        bridge?.log(`[vision] HTTP fallbacks failed for ${camera.name}, trying raw RTSP…`)
        await startRtspStream(camera).catch((e) => {
          bridge?.log(`[vision] RTSP start failed for ${camera.name}: ${e instanceof Error ? e.message : String(e)}`)
        })
        return
      }
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        bridge?.log(`[vision] Camera stream ${camera.name} stopped: ${err instanceof Error ? err.message : String(err)}`)
      }
    } finally {
      // Only delete if no RTSP session took over
      if (!rtspSessions.has(camera.id)) {
        mjpegStreams.delete(camera.id)
      }
    }
  })()
}

function stopMjpeg(cameraId: string): void {
  const entry = mjpegStreams.get(cameraId)
  if (entry) {
    entry.controller.abort()
    mjpegStreams.delete(cameraId)
  }
  void stopRtsp(cameraId)
  disposeFramePushQueue(cameraId)
}

// Frozen IP recovery (stage 2): same steps as manual "clear cache and
// connections" but scoped to one camera and with a short local quiet
// window. Tracks light attempts and rate-limits the heavy reset.
const ipFrozenLightAttempts = new Map<string, number>()
const ipLastHardResetTs = new Map<string, number>()
const ipHardCooldownUntil = new Map<string, number>()

async function runEncodedPowerShell(script: string): Promise<void> {
  const { execFile } = await import('node:child_process')
  await new Promise<void>((resolve) => {
    try {
      execFile(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShellCommand(script)],
        { timeout: 5000, windowsHide: true },
        () => resolve()
      )
    } catch {
      resolve()
    }
  })
}

async function killOrphanFfmpegForCamera(camera: CameraEntry): Promise<void> {
  if (process.platform !== 'win32') return
  const host = extractRtspHost(camera.url || camera.id)
  if (!host) return
  try {
    const script = buildOrphanFfmpegKillScript(escapePowerShellLikePattern(host))
    await runEncodedPowerShell(script)
  } catch {
    // Best-effort cleanup: a missing PowerShell or a locked process just
    // leaves the previous behavior (the strategy retry handles it).
  }
}

// TTL dos streams MJPEG/RTSP: um stream sem consumidor ativo (monitor ativo,
// câmera selecionada na página ou leitura recente de frame) é derrubado após
// STREAM_TTL_MS. Antes, toolListCameras iniciava stream para TODAS as câmeras
// IP e nenhum caminho os parava sem ticker — leaks de ffmpeg/fetch contínuo
// que consumiam CPU/banda para sempre.
const STREAM_TTL_MS = 60000

async function sweepMjpegStreams(): Promise<void> {
  await remapOrphanIpCameraIds().catch(() => { })
  const now = Date.now()
  const config = await loadConfig().catch(() => ({} as StoredConfig))
  const selected = new Set(config.selectedCameras || [])
  const paused = new Set(config.pausedCameras || [])

  // 1) Câmeras IP com monitor ativo: garante o stream de pé (restart se
  //    morreu — ffmpeg caiu, câmera reiniciou etc.).
  const activeMonitorIds = new Set<string>()
  for (const m of monitors.values()) {
    if (!m.config.paused && !paused.has(m.config.cameraId)) activeMonitorIds.add(m.config.cameraId)
  }
  for (const m of autoMonitorsCache) {
    if (!m.config.paused && !paused.has(m.config.cameraId)) activeMonitorIds.add(m.config.cameraId)
  }
  for (const cameraId of activeMonitorIds) {
    if (paused.has(cameraId)) continue
    if (rtspConnectingCams.has(cameraId)) continue
    const cam = findCamera(cameraId)
    if (cam && cam.source === 'ip' && !mjpegStreams.has(cameraId) && !rtspSessions.has(cameraId)) {
      void startMjpeg(cam).catch(() => { })
    } else if (cam && cam.source === 'ip') {
      void reconnectIpIfStale(cam).catch(() => { })
    }
  }

  // 1b) Câmeras IP selecionadas só para preview (sem monitor) também precisam de auto-restart
  for (const cameraId of selected) {
    if (paused.has(cameraId)) continue
    if (rtspConnectingCams.has(cameraId)) continue
    const cam = findCamera(cameraId)
    if (!cam || cam.source !== 'ip') continue
    if (!mjpegStreams.has(cameraId) && !rtspSessions.has(cameraId)) {
      void startMjpeg(cam).catch(() => { })
    } else {
      void reconnectIpIfStale(cam).catch(() => { })
    }
  }

  // 2) Streams sem consumidor ativo (sem monitor, sem câmera selecionada,
  //    câmera pausada, sem leitura recente de frame): derruba após o TTL ou imediatamente se pausada.
  for (const [id, entry] of [...mjpegStreams]) {
    if (paused.has(id)) {
      bridge?.log(`[vision] stream de ${redactCameraUrl(id)} pausada — encerrando`)
      stopMjpeg(id)
      continue
    }
    if (activeMonitorIds.has(id)) continue
    if (selected.has(id)) continue
    const lastActive = Math.max(entry.latestTs, entry.lastConsumerTs || 0)
    if (now - lastActive > STREAM_TTL_MS) {
      bridge?.log(`[vision] stream de ${redactCameraUrl(id)} ocioso — encerrando`)
      stopMjpeg(id)
    }
  }

  for (const id of rtspSessions.keys()) {
    if (paused.has(id)) {
      bridge?.log(`[vision] RTSP session de ${redactCameraUrl(id)} pausada — encerrando`)
      stopRtsp(id)
    }
  }
}

// ---------------------------------------------------------------------------
// RTSP client — FFmpeg with TCP-interleaved RTP first, H.264/H.265→JPEG
// transcode. For cameras (e.g. Yoosee/HiChip) that don't expose HTTP
// snapshot endpoints and whose RTSP implementation is too non-standard for
// FFmpeg's own RTSP demuxer.
// ---------------------------------------------------------------------------

interface RtspSession {
  ffmpeg: import('node:child_process').ChildProcess | null
  alive: boolean
  retryTimer?: ReturnType<typeof setTimeout>
}

const CHILD_KILL_ESCALATION_MS = 1000
const CHILD_EXIT_WAIT_MS = 4000

/**
 * Encerra um child process com escalonamento SIGTERM → SIGKILL e aguarda o
 * evento exit/close. Resolve mesmo se o processo já tiver saído ou se o kill
 * falhar, com um teto de segurança para não travar o worker para sempre.
 */
export function terminateChildProcess(
  child: import('node:child_process').ChildProcess | null,
  label: string
): Promise<void> {
  if (!child) return Promise.resolve()
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  void label
  return new Promise<void>((resolve) => {
    let finished = false
    let escalationTimer: ReturnType<typeof setTimeout> | undefined
    let safetyTimer: ReturnType<typeof setTimeout> | undefined
    const finish = () => {
      if (finished) return
      finished = true
      if (escalationTimer) clearTimeout(escalationTimer)
      if (safetyTimer) clearTimeout(safetyTimer)
      child.removeListener('exit', finish)
      child.removeListener('close', finish)
      child.removeListener('error', finish)
      resolve()
    }
    child.once('exit', finish)
    child.once('close', finish)
    child.once('error', finish)
    try {
      child.kill('SIGTERM')
    } catch {
      finish()
      return
    }
    escalationTimer = setTimeout(() => {
      if (finished) return
      try {
        child.kill('SIGKILL')
      } catch {
        finish()
      }
    }, CHILD_KILL_ESCALATION_MS)
    safetyTimer = setTimeout(finish, CHILD_EXIT_WAIT_MS)
  })
}

const rtspSessions = new Map<string, RtspSession>()
const rtspConnectingCams = new Set<string>()
const rtspExiting = new Map<string, Promise<void>>()

function trackRtspExit(cameraId: string, promise: Promise<void>): Promise<void> {
  const tracked = promise.catch(() => { }).finally(() => {
    if (rtspExiting.get(cameraId) === tracked) rtspExiting.delete(cameraId)
  })
  rtspExiting.set(cameraId, tracked)
  return tracked
}

function waitForRtspExit(cameraId: string): Promise<void> {
  return rtspExiting.get(cameraId) || Promise.resolve()
}

function stopRtsp(cameraId: string): Promise<void> {
  const session = rtspSessions.get(cameraId)
  if (!session) return waitForRtspExit(cameraId)
  session.alive = false
  if (session.retryTimer) {
    clearTimeout(session.retryTimer)
    session.retryTimer = undefined
  }
  rtspSessions.delete(cameraId)
  return trackRtspExit(
    cameraId,
    terminateChildProcess(session.ffmpeg, `ffmpeg:${redactLogText(cameraId)}`)
  )
}

// Shared cooldown written by "clear cache and connections". While it is
// active no worker starts or restarts an RTSP session, so the camera gets the
// quiet window it needs to drop stuck sessions. The value lives in the shared
// extension storage, so every runtime worker sees the same window.
const rtspCooldownLogAt = new Map<string, number>()

async function rtspCooldownFor(cameraId: string): Promise<number> {
  if (!bridge?.storage) return 0
  try {
    return await rtspCooldownRemaining(bridge.storage, cameraId)
  } catch {
    return 0
  }
}

function logRtspCooldownSkip(camera: CameraEntry, remainingMs: number): void {
  const last = rtspCooldownLogAt.get(camera.id) || 0
  if (Date.now() - last < 10_000) return
  rtspCooldownLogAt.set(camera.id, Date.now())
  bridge?.log(
    `[vision] RTSP: ${camera.name} cooling down for ${Math.ceil(remainingMs / 1000)}s after connection reset — waiting...`
  )
}

// Connection health per IP camera. Lets get_status distinguish "connecting"
// (FFmpeg still starting, within grace) from "failed" (bad credentials,
// camera offline) so the UI never shows "connecting" forever on a dead end.
interface IpConnectState {
  startedAt: number
  firstFrameAt: number
  lastError: string
  failures: number
}

const ipConnectState = new Map<string, IpConnectState>()
const orphanCleanedCams = new Set<string>()

function connectStateFor(cameraId: string): IpConnectState {
  let state = ipConnectState.get(cameraId)
  if (!state) {
    state = { startedAt: 0, firstFrameAt: 0, lastError: '', failures: 0 }
    ipConnectState.set(cameraId, state)
  }
  return state
}

async function startRtspStream(camera: CameraEntry): Promise<void> {
  if (rtspConnectingCams.has(camera.id)) return
  if (rtspSessions.has(camera.id)) return
  if (mjpegStreams.has(camera.id)) return

  const hardUntil = ipHardCooldownUntil.get(camera.id) || 0
  if (Date.now() < hardUntil) {
    return
  }

  rtspConnectingCams.add(camera.id)
  try {
    const cooldown = await rtspCooldownFor(camera.id)
    if (cooldown > 0) {
      logRtspCooldownSkip(camera, cooldown)
      return
    }

    const url = camera.url!
    const entry: StreamEntry = {
      controller: new AbortController(),
      latest: null,
      latestTs: 0,
      lastConsumerTs: Date.now(),
      subscribers: null,
      lastPushAt: 0,
      previewWidth: resolvePreviewWidth(camera.previewWidth),
      codec: resolveRtspCodec(camera.codec),
      economyMode: resolveEconomyMode(camera.economyMode),
      profile: resolveRtspStreamProfile({
        // Start in standby/monitor when economyMode is on so boot doesn't open
        // a 'live' FFmpeg stream only to tear it down on the first host ACK.
        // If a viewer is already subscribed, the first frame ACK promotes to 'live'.
        subscribers: 0,
        hasActiveMonitor: getActiveMonitorsForCamera(camera.id).length > 0,
        economyMode: resolveEconomyMode(camera.economyMode)
      }),
      lastLiveAt: 0
    }
    if (entry.profile === 'live') {
      entry.lastLiveAt = Date.now()
    }
    mjpegStreams.set(camera.id, entry)

    const connectState = connectStateFor(camera.id)
    // A fresh supervisor (worker restart/hot reload) can coexist with an orphan
    // FFmpeg from the previous process. These cameras commonly accept a single
    // RTSP session, so clear the orphan before the first attempt — otherwise
    // every retry gets a silent "no RTP" until the stale session dies inside
    // the camera.
    const isFreshSupervisor =
      !orphanCleanedCams.has(camera.id) && connectState.failures === 0 && connectState.firstFrameAt === 0
    if (isFreshSupervisor) {
      orphanCleanedCams.add(camera.id)
      await killOrphanFfmpegForCamera(camera)
    }
    connectState.startedAt = Date.now()
    connectState.firstFrameAt = 0
    connectState.lastError = ''

    const { spawn } = await import('node:child_process')
    bridge?.log(`[vision] RTSP: connecting via FFmpeg to ${camera.name}...`)

    const redactedUrl = url.replace(/:\/\/[^@]+@/, '://***@')
    let jpegBuf: any = Buffer.alloc(0)
    const SOI = Buffer.from([0xff, 0xd8])
    const EOI = Buffer.from([0xff, 0xd9])
    // Shared across reconnect attempts so a corrupt stream logs once per
    // window instead of once per lost frame.
    const decoderLogThrottle = createRtspDecoderLogThrottle()

    const initialTransport = resolveInitialTransport(camera.transport)
    let switchSeq = 0

    entry.switchProfile = (nextProfile: RtspStreamProfile) => {
      if (entry.controller.signal.aborted) return
      entry.profile = nextProfile
      if (nextProfile === 'live') {
        entry.lastLiveAt = Date.now()
      }
      const seq = ++switchSeq
      const activeSession = rtspSessions.get(camera.id)
      const waitExit = activeSession ? stopRtsp(camera.id) : waitForRtspExit(camera.id)
      void waitExit
        .then(async () => {
          if (seq !== switchSeq) return
          if (entry.controller.signal.aborted || entry.profile !== nextProfile) return
          await new Promise((r) => setTimeout(r, RTSP_PROFILE_SWITCH_DELAY_MS))
          if (seq !== switchSeq) return
          if (entry.controller.signal.aborted || entry.profile !== nextProfile) return
          return trySpawn(resolveInitialTransport(camera.transport))
        })
        .catch((err: unknown) => {
          logLifecycleError(
            `[vision] RTSP profile switch failed for ${camera.name}: ${err instanceof Error ? err.message : String(err)}`
          )
        })
    }

    const trySpawn = async (transport: RtspTransport) => {
      const pendingExit = rtspExiting.get(camera.id)
      if (pendingExit) await pendingExit
      if (entry.controller.signal.aborted) return
      const cooldown = await rtspCooldownFor(camera.id)
      if (cooldown > 0) {
        logRtspCooldownSkip(camera, cooldown)
        return
      }
      if (entry.controller.signal.aborted) return
      const existingSession = rtspSessions.get(camera.id)
      if (existingSession?.alive) return
      const activeProfile = entry.profile
      bridge?.log(`[vision] RTSP: connecting via FFmpeg to ${camera.name} (${redactedUrl}) [${transport}] [${resolveRtspCodec(camera.codec)}] [${activeProfile}]...`)
      const ffmpegArgs = buildRtspFfmpegArgs(url, transport, camera.previewWidth, camera.codec, activeProfile)
      const ffmpeg = spawn('ffmpeg', ffmpegArgs, { stdio: ['ignore', 'pipe', 'pipe'] })

      const session: RtspSession = { ffmpeg, alive: true }
      rtspSessions.set(camera.id, session)
      let hadFirstFrame = false
      let stderrBuf = ''

      // A silent UDP stall (camera stops sending RTP, control connection open)
      // never exits FFmpeg — without this, a dead session sits forever with no
      // frames and no restart. The per-spawn `session` guard keeps a stale
      // watchdog from killing a newer retry.
      const firstFrameWatchdog = setTimeout(() => {
        if (!hadFirstFrame && session.alive && !entry.controller.signal.aborted) {
          bridge?.log(`[vision] RTSP: no frame from ${camera.name} [${transport}] after ${RTSP_FIRST_FRAME_WATCHDOG_MS / 1000}s — restarting...`)
          connectState.failures++
          try { ffmpeg.kill() } catch { } // 'exit' below applies the reconnect policy
        }
      }, RTSP_FIRST_FRAME_WATCHDOG_MS)

      let midStreamWatchdog: ReturnType<typeof setInterval> | undefined
      const stopMidStreamWatchdog = (): void => {
        if (midStreamWatchdog) {
          clearInterval(midStreamWatchdog)
          midStreamWatchdog = undefined
        }
      }
      const startMidStreamWatchdog = (): void => {
        if (midStreamWatchdog) return
        midStreamWatchdog = setInterval(() => {
          if (!session.alive || entry.controller.signal.aborted) return
          if (rtspSessions.get(camera.id) !== session) {
            stopMidStreamWatchdog()
            return
          }
          if (isRtspMidStreamStalled(entry.latestTs)) {
            bridge?.log(`[vision] RTSP: no frame from ${camera.name} [${transport}] for ${RTSP_MID_STREAM_STALL_MS / 1000}s mid-stream — restarting...`)
            try { ffmpeg.kill() } catch { } // 'exit' below restarts on the same transport
          }
        }, RTSP_MID_STREAM_CHECK_MS)
        if (typeof (midStreamWatchdog as unknown as { unref?: () => void }).unref === 'function') {
          ; (midStreamWatchdog as unknown as { unref: () => void }).unref()
        }
      }

      ffmpeg.stdout!.on('data', (chunk: Buffer) => {
        // A superseded session (kill in flight or a newer spawn) can still
        // flush buffered stdout; pushing those frames after the current
        // session's would make the preview step back. Ignore stale data.
        if (!session.alive || entry.controller.signal.aborted || rtspSessions.get(camera.id) !== session) {
          return
        }
        if (!hadFirstFrame) {
          hadFirstFrame = true
          clearTimeout(firstFrameWatchdog)
          connectState.firstFrameAt = Date.now()
          connectState.lastError = ''
          connectState.failures = 0
          bridge?.log(`[vision] RTSP: first frame received for ${camera.name}!`)
          startMidStreamWatchdog()
          if (!camera.urn || !camera.macAddress) {
            void associateCameraIdentity(camera).catch(() => { })
          }
        }
        if (jpegBuf.length === 0) jpegBuf = chunk
        else jpegBuf = Buffer.concat([jpegBuf, chunk])
        while (true) {
          const soi = jpegBuf.indexOf(SOI)
          if (soi === -1) {
            if (jpegBuf.length > 512 * 1024) jpegBuf = Buffer.alloc(0)
            break
          }
          if (soi > 0) {
            jpegBuf = jpegBuf.subarray(soi) as Buffer
          }
          const eoi = jpegBuf.indexOf(EOI, 2)
          if (eoi === -1) {
            if (jpegBuf.length > 1024 * 1024) jpegBuf = Buffer.alloc(0)
            break
          }
          const frame = jpegBuf.subarray(0, eoi + 2) as Buffer
          jpegBuf = jpegBuf.subarray(eoi + 2) as Buffer
          entry.latest = Buffer.from(frame)
          entry.latestTs = Date.now()
          pushIpFrameToHost(camera.id, frame)
        }
      })

      const handleStderrLine = (rawLine: string): void => {
        const line = redactLogText(rawLine)
        if (isBenignRtspStderr(line)) return
        const lower = line.toLowerCase()
        if (
          lower.includes('poc') ||
          lower.includes('rps') ||
          lower.includes('nalu') ||
          lower.includes('pps id') ||
          lower.includes('last message repeated')
        ) return
        if (isRtspBitstreamNoise(line)) {
          // A damaged bitstream repeats the same errors for every lost frame.
          // Keep the evidence, but cap it to one line per window so a camera
          // that keeps corrupting frames stays visible without flooding.
          const slot = decoderLogThrottle.take()
          if (!slot.log) return
          const pending = slot.suppressed > 0 ? ` (${slot.suppressed} repeats suppressed)` : ''
          bridge?.log(`[vision] RTSP FFmpeg decoder stderr for ${camera.name}${pending}: ${line.slice(0, 200)}`)
          return
        }
        bridge?.log(`[vision] RTSP FFmpeg stderr (${camera.name}): ${line.slice(0, 200)}`)
      }

      // FFmpeg writes multi-line stderr in arbitrary chunks, so classify whole
      // lines: a message split across writes ("Last message repe...") would
      // otherwise dodge the noise filters and reach the log as an unknown error.
      let stderrLineBuf = ''
      ffmpeg.stderr!.on('data', (data: Buffer) => {
        const msg = data.toString()
        stderrBuf += msg
        if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000)
        const split = splitStderrLines(stderrLineBuf, msg)
        stderrLineBuf = split.pending
        for (const line of split.lines) handleStderrLine(line)
      })

      ffmpeg.on('error', (err) => {
        bridge?.log(
          `[vision] RTSP: spawn failed for ${camera.name}: ${redactLogText(err.message)} (is ffmpeg installed?)`
        )
        connectState.lastError = 'ffmpeg-missing'
        connectState.failures++
        session.alive = false
        clearTimeout(firstFrameWatchdog)
        stopMidStreamWatchdog()
        if (session.retryTimer) {
          clearTimeout(session.retryTimer)
          session.retryTimer = undefined
        }
        rtspSessions.delete(camera.id)
        mjpegStreams.delete(camera.id)
      })

      ffmpeg.on('exit', (code, signal) => {
        clearTimeout(firstFrameWatchdog)
        stopMidStreamWatchdog()
        if (!session.alive) return
        session.alive = false
        bridge?.log(`[vision] RTSP FFmpeg exit for ${camera.name} code=${code} signal=${signal} hadFirstFrame=${hadFirstFrame} stderr=${redactLogText(stderrBuf).slice(-200)}`)
        if (entry.controller.signal.aborted) {
          bridge?.log(`[vision] RTSP: FFmpeg stopped for ${camera.name} [${transport}] code=${code}`)
          rtspSessions.delete(camera.id)
          mjpegStreams.delete(camera.id)
          return
        }
        const decision = decideRtspReconnect({
          failedTransport: transport,
          stderrLower: stderrBuf.toLowerCase(),
          hadFirstFrame
        })
        if (decision.action === 'backoff-auth') {
          connectState.lastError = 'auth'
          connectState.failures++
          bridge?.log(`[vision] RTSP: authentication failed for ${camera.name} — check user/password, retrying in ${Math.round(decision.delayMs / 1000)}s...`)
          session.retryTimer = setTimeout(() => {
            if (entry.controller.signal.aborted) {
              rtspSessions.delete(camera.id)
              mjpegStreams.delete(camera.id)
              return
            }
            try { ffmpeg.kill() } catch { }
            void trySpawn(resolveInitialTransport(camera.transport))
          }, decision.delayMs)
          return
        }
        if (decision.action === 'backoff-socket-lock') {
          connectState.failures++
          const hint = redactLogText(stderrBuf.trim()).slice(-160) || `exit code=${code} signal=${signal}`
          // (already redacted; stored memory only and re-redacted when returned)
          connectState.lastError = hint
          bridge?.log(
            `[vision] RTSP: ${camera.name} port busy, server error or timed out — cooling down for ${Math.round(decision.delayMs / 1000)}s to release camera sockets...`
          )
          session.retryTimer = setTimeout(() => {
            if (entry.controller.signal.aborted) {
              rtspSessions.delete(camera.id)
              mjpegStreams.delete(camera.id)
              return
            }
            try { ffmpeg.kill() } catch { }
            void trySpawn(resolveInitialTransport(camera.transport))
          }, decision.delayMs)
          return
        }
        connectState.failures++
        // Never-connected streaks back off progressively (3s → 15s cap) so an
        // offline camera or wrong transport neither hammers the camera nor
        // floods the log. Mid-stream drops keep the fast restart.
        const delayMs = hadFirstFrame ? decision.delayMs : nextReconnectDelayMs(connectState.failures)
        if (!hadFirstFrame) {
          const hint = redactLogText(stderrBuf.trim()).slice(-160) || `exit code=${code} signal=${signal}`
          connectState.lastError = hint
        }
        if (hadFirstFrame || shouldLogRetry(connectState.failures)) {
          bridge?.log(`[vision] RTSP: FFmpeg exited for ${camera.name} [${transport}] code=${code} signal=${signal} — restarting in ${delayMs}ms...`)
        }
        session.retryTimer = setTimeout(() => {
          if (entry.controller.signal.aborted) {
            rtspSessions.delete(camera.id)
            mjpegStreams.delete(camera.id)
            return
          }
          try { ffmpeg.kill() } catch { }
          void trySpawn(resolveInitialTransport(camera.transport))
        }, delayMs)
      })

      entry.controller.signal.addEventListener('abort', () => {
        clearTimeout(firstFrameWatchdog)
        stopMidStreamWatchdog()
        if (rtspSessions.get(camera.id) === session) {
          void stopRtsp(camera.id)
        } else {
          session.alive = false
          if (session.retryTimer) {
            clearTimeout(session.retryTimer)
            session.retryTimer = undefined
          }
        }
        mjpegStreams.delete(camera.id)
      }, { once: true })

      return ffmpeg
    }

    void trySpawn(initialTransport)
  } finally {
    rtspConnectingCams.delete(camera.id)
  }
}

// ---------------------------------------------------------------------------
// Webcam stream subscription — same MJPEG-in-memory pattern as IP cameras.
// A webcam monitored/ticked asks the host to keep it streaming; instead of a
// GET /media/camera/frame/:deviceId round-trip (which re-encodes the JPEG to
// base64 in node-core on EVERY read) per 1s tick, the worker subscribes once to
// /media/camera/stream/:deviceId and keeps the latest frame in memory. This
// removes the per-tick node-core trip and its base64 encode, so a busy CPU
// (YOLO running) no longer delays each webcam tick the way it used to.
// O frame é guardado binário; base64 só sob demanda em getCameraFrame().
// `latestTs` permite checar frescura do stream sem GET /frame no node-core.
// ---------------------------------------------------------------------------

interface WebcamStreamEntry {
  controller: AbortController
  latest: Buffer | null
  latestTs: number
}
const webcamStreams = new Map<string, WebcamStreamEntry>()

async function startWebcamStream(camera: CameraEntry): Promise<void> {
  if (!camera || camera.source !== 'webcam' || !camera.deviceId) return
  if (webcamStreams.has(camera.id)) return

  const controller = new AbortController()
  const entry: WebcamStreamEntry = { controller, latest: null, latestTs: 0 }
  webcamStreams.set(camera.id, entry)

  void (async () => {
    const deviceId = encodeURIComponent(camera.deviceId!)
    try {
      const res = await hostFetch(`/media/camera/stream/${deviceId}`, {
        headers: { Accept: 'image/jpeg' },
        signal: controller.signal
      })
      if (!res.ok || !res.body) throw new Error(`stream HTTP ${res.status}`)
      const reader = res.body.getReader()
      const SOI = Buffer.from([0xff, 0xd8])
      const EOI = Buffer.from([0xff, 0xd9])
      let buf: any = Buffer.alloc(0)
      while (!controller.signal.aborted) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
          if (buf.length === 0) buf = Buffer.isBuffer(value as Buffer) ? (value as Buffer) : Buffer.from(value as Uint8Array)
          else buf = Buffer.concat([buf, Buffer.isBuffer(value as Buffer) ? (value as Buffer) : Buffer.from(value as Uint8Array)])
          while (true) {
            const soi = buf.indexOf(SOI)
            if (soi === -1) break
            const eoi = buf.indexOf(EOI, soi + 2)
            if (eoi === -1) break
            const frame = buf.subarray(soi, eoi + 2) as Buffer
            buf = buf.subarray(eoi + 2) as Buffer
            entry.latest = Buffer.from(frame)
            entry.latestTs = Date.now()
          }
          if (buf.length > 5 * 1024 * 1024) buf = Buffer.alloc(0)
        }
      }
    } catch {
      // stream died (e.g. watch stopped); cleared by caller
    } finally {
      webcamStreams.delete(camera.id)
    }
  })()
}

function stopWebcamStream(cameraId: string): void {
  const entry = webcamStreams.get(cameraId)
  if (entry) {
    entry.controller.abort()
    webcamStreams.delete(cameraId)
  }
}

interface CameraFrameOptions {
  /** When set, only frames with a timestamp strictly newer than this are accepted. */
  minTs?: number
}

export function isFrameNewerThan(latestTs: number | undefined, minTs: number | undefined): boolean {
  if (typeof minTs !== 'number' || !Number.isFinite(minTs) || minTs <= 0) return true
  return typeof latestTs === 'number' && Number.isFinite(latestTs) && latestTs > minTs
}

async function getCameraFrame(
  camera: CameraEntry,
  opts: CameraFrameOptions = {}
): Promise<{ jpegBase64: string; width?: number; height?: number } | null> {
  const minTs = typeof opts.minTs === 'number' && Number.isFinite(opts.minTs) ? opts.minTs : 0
  const isFresh = (ts: number | undefined): boolean => isFrameNewerThan(ts, minTs)
  if (camera.source === 'ip') {
    const entry = mjpegStreams.get(camera.id)
    if (!entry || !entry.latest || entry.latest.length === 0) return null
    if (!isFresh(entry.latestTs)) return null
    // Base64 sob demanda: o frame é mantido binário no stream (~24x/s) e só é
    // encoded aqui quando alguém consome (ticker 1/s / snapshot / get_frame).
    entry.lastConsumerTs = Date.now()
    return { jpegBase64: entry.latest.toString('base64') }
  }
  // Webcam: prefer the in-memory subscribed frame (no per-tick round-trip).
  if (camera.source === 'webcam' && camera.deviceId) {
    const entry = webcamStreams.get(camera.id)
    if (entry && entry.latest && entry.latest.length > 0) {
      if (!isFresh(entry.latestTs)) return null
      return { jpegBase64: entry.latest.toString('base64') }
    }
    // Fallback: pull the latest stored frame from node-core (cold start).
    try {
      const frameController = new AbortController()
      const data = await withTimeout(
        hostJson<{ jpegBase64: string; width?: number; height?: number; ts?: number }>(
          `/media/camera/frame/${encodeURIComponent(camera.deviceId)}`,
          { signal: frameController.signal }
        ),
        5000,
        'webcam frame',
        frameController
      )
      if (minTs > 0 && typeof data.ts === 'number' && data.ts <= minTs) return null
      return data
    } catch {
      return null
    }
  }
  if (!camera.deviceId) return null
  try {
    const frameController = new AbortController()
    const data = await withTimeout(
      hostJson<{ jpegBase64: string; width?: number; height?: number; ts?: number }>(
        `/media/camera/frame/${encodeURIComponent(camera.deviceId)}`,
        { signal: frameController.signal }
      ),
      5000,
      'camera frame',
      frameController
    )
    if (minTs > 0 && typeof data.ts === 'number' && data.ts <= minTs) return null
    return data
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// CV engine subprocess
// ---------------------------------------------------------------------------

interface EngineProcess {
  child: import('node:child_process').ChildProcess
  pending: Map<string, { resolve: (v: EngineResult) => void; reject: (e: Error) => void }>
  nextId: number
  ready: Promise<void>
  /** In-flight escalated termination (idempotent). */
  terminating?: Promise<void>
}

interface EngineResult {
  boxes: Detection[]
  ms?: number
  error?: string
}

let engine: EngineProcess | null = null
let lastEngineSpawnTs = 0

// Guarda de concorrência: warmup e o primeiro detect podem chamar ensureEngine
// no mesmo tick. Sem isto os dois passam pelo check de `engine` nulo e spawnam
// dois children de ~38MB (um fica órfão). Compartilha a promise em voo.
let engineStarting: Promise<EngineProcess> | null = null
let engineShutdown: Promise<void> | null = null

/**
 * Encerra o child do engine com escalonamento (SIGTERM → SIGKILL), rejeita os
 * detects pendentes, zera o estado global e só então libera um novo spawn.
 */
function shutdownEngineProcess(eng: EngineProcess, reason: string): Promise<void> {
  if (eng.terminating) return eng.terminating
  if (engine === eng) engine = null
  warmupDone = null
  for (const [, entry] of eng.pending) {
    entry.reject(new Error(`CV engine stopped (${reason})`))
  }
  eng.pending.clear()
  try {
    eng.child.send({ type: 'shutdown' })
  } catch { }
  const task = terminateChildProcess(eng.child, `engine:${reason}`).finally(() => {
    if (engine === eng) engine = null
  })
  eng.terminating = task
  const tracked = task.catch(() => { }).finally(() => {
    if (engineShutdown === tracked) engineShutdown = null
  })
  engineShutdown = tracked
  return task
}

function ensureEngine(): Promise<EngineProcess> {
  if (engine && engine.child.connected) return Promise.resolve(engine)
  if (engineStarting) return engineStarting
  engineStarting = (async () => {
    if (engineShutdown) await engineShutdown
    if (engine && !engine.child.connected) {
      await shutdownEngineProcess(engine, 'disconnected').catch(() => { })
    }
    if (engine && engine.child.connected) return engine
    return spawnEngine()
  })().finally(() => {
    engineStarting = null
  })
  return engineStarting
}

async function spawnEngine(): Promise<EngineProcess> {
  if (engine && engine.child.connected) return engine
  const { spawn } = await import('node:child_process')
  const enginePath = await requireEnginePath()
  lastEngineSpawnTs = Date.now()
  const spawnT0 = Date.now()
  logLifecycle('[vision] CV engine starting (on-demand YOLO init)...')
  const child = spawn(process.execPath, [enginePath], {
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env }
  })
  const pending = new Map<string, { resolve: (v: EngineResult) => void; reject: (e: Error) => void }>()
  const engineProcess: EngineProcess = { child, pending, nextId: 1, ready: Promise.resolve() }
  // O child manda 'ready' SOMENTE APÓS carregar o WASM (~13MB) + modelo ONNX
  // (~10MB) via readFileSync síncrono (ver src/engine.ts: init assíncrono).
  // Logo, aguardar 'ready' aqui garante que o primeiro 'detect' só é enviado
  // com o modelo de fato carregado — era a causa dos boxes só aparecerem
  // "depois de muito tempo": o ack precoce (top-level do módulo) fazia o
  // detect chegar a um child ainda bloqueado no load, ficar enfileirado no IPC
  // e estourar o timeout de 60s (com a resposta pós-timeout descartada).
  engineProcess.ready = new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => {
      reject(new Error('CV engine ready timeout (WASM/model load)'))
    }, 90000)
    const onReady = (msg: unknown) => {
      if (msg && typeof msg === 'object' && (msg as { type?: string }).type === 'ready') {
        clearTimeout(t)
        child.removeListener('message', onReady)
        resolve()
      }
    }
    const onDied = () => {
      clearTimeout(t)
      reject(new Error('CV engine died before ready'))
    }
    child.on('message', onReady)
    child.once('exit', onDied)
    child.once('error', onDied)
  })
  child.on('message', (msg: unknown) => {
    const m = msg as { type?: string; id?: string }
    if (m.type === 'detect-result' && m.id) {
      const entry = pending.get(m.id)
      if (!entry) return
      pending.delete(m.id)
      const r = msg as { boxes?: Detection[]; error?: string }
      entry.resolve({ boxes: r.boxes || [], error: r.error })
    }
  })
  child.on('exit', (code) => {
    for (const [, entry] of pending) {
      entry.reject(new Error('CV engine exited'))
    }
    pending.clear()
    engine = null
    warmupDone = null
    // Only pre-warm when something still needs detection or live boxes.
    // Without this guard an idle shutdown would be undone immediately by
    // respawning a child nobody asked for.
    if (!anyYoloDemand()) {
      logLifecycle(`[vision] CV engine stopped (YOLO shutdown complete, exit code=${code ?? 'unknown'})`)
      return
    }
    logLifecycleError(`[vision] CV engine exited unexpectedly (code=${code ?? 'unknown'}), re-warming on demand...`)
    // Re-aquece um child novo para pré-carregar o modelo (rate-limited para
    // não entrar em loop de respawn se o engine morrer durante o load). O
    // ensureEngine só spawna sob demanda; este warmup antecipa o load para o
    // próximo detect não esperar os 10-60s no meio do uso.
    if (Date.now() - lastEngineSpawnTs > 30000) {
      lastEngineSpawnTs = Date.now()
      void warmupEngine().catch(() => { })
    }
  })
  child.on('error', (err) => {
    for (const [, entry] of pending) entry.reject(err)
    pending.clear()
    engine = null
    warmupDone = null
  })
  child.stderr?.on('data', (data: Buffer) => {
    const s = data.toString().trim()
    if (s && (s.toLowerCase().includes('error') || s.toLowerCase().includes('fail') || s.toLowerCase().includes('exception'))) {
      bridge?.log(`[vision] engine stderr: ${s.slice(0, 200)}`)
    }
  })
  engine = engineProcess
  try {
    await engineProcess.ready
  } catch (err) {
    // O child não ficou pronto — derruba e aguarda o exit para não deixar um
    // processo órfão nem respawnar em cima do anterior.
    logLifecycleError(`[vision] CV engine failed to start (${Date.now() - spawnT0}ms): ${err instanceof Error ? err.message : String(err)}`)
    engine = null
    warmupDone = null
    await terminateChildProcess(child, 'engine-start-failed')
    throw err
  }
  logLifecycle(`[vision] CV engine ready in ${Date.now() - spawnT0}ms (${enginePath})`)
  return engineProcess
}

async function engineDetect(jpegBase64: string): Promise<EngineResult> {
  const eng = await ensureEngine()
  const id = `d${eng.nextId++}`
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      eng.pending.delete(id)
      // Filho travado não pode continuar sendo reutilizado: mata com
      // escalonamento, zera engine/warmupDone e garante que o próximo spawn
      // espere o exit (ensureEngine aguarda engineShutdown).
      void shutdownEngineProcess(eng, 'detect-timeout')
      reject(new Error('CV engine detect timed out'))
    }, 60000)
    eng.pending.set(id, {
      resolve: (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      reject: (e) => {
        clearTimeout(timer)
        reject(e)
      }
    })
    try {
      eng.child.send({ type: 'detect', id, jpegBase64 })
    } catch (err) {
      clearTimeout(timer)
      eng.pending.delete(id)
      reject(err instanceof Error ? err : new Error(String(err)))
    }
  })
}

// Pré-carrega o session YOLO do engine (WASM 13MB + ONNX 10MB) sem inferir.
// Chamado no boot do worker para que o primeiro frame_pump não espere a carga
// síncrona (~10-60s) que bloqueia o event loop do child.
async function warmupEngine(): Promise<void> {
  const eng = await ensureEngine()
  return new Promise<void>((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      eng.child.removeListener('message', onMsg)
      eng.child.removeListener('exit', onExit)
      eng.child.removeListener('error', onExit)
    }
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      cleanup()
      fn()
    }
    const onMsg = (msg: unknown) => {
      const m = msg as { type?: string; ok?: boolean; error?: string }
      if (m.type === 'warmup-result') {
        finish(() => {
          if (m.ok) resolve()
          else reject(new Error(m.error || 'CV engine warmup failed'))
        })
      }
    }
    const onExit = () => {
      finish(() => reject(new Error('CV engine exited during warmup')))
    }
    timer = setTimeout(() => {
      finish(() => reject(new Error('CV engine warmup timed out')))
    }, 90000)
    eng.child.on('message', onMsg)
    eng.child.once('exit', onExit)
    eng.child.once('error', onExit)
    try {
      eng.child.send({ type: 'warmup' })
    } catch (err) {
      finish(() => reject(err instanceof Error ? err : new Error(String(err))))
    }
  })
}

// Inferência YOLO por-câmera com drop-oldest (evita o lock global).
//
// O sidecar é WASM (single/multi-thread mas limitado), então inferências
// concorrentes de N câmeras + N pumps disputam a mesma CPU e o motor chega a
// 100%. A abordagem antiga serializava tudo numa ÚNICA fila global
// (engineDetectSerial): quando o YOLO ficava ocupado, as inferências de todas
// as câmeras se acumulavam na mesma promise chain e UMA câmera bloqueava as
// outras — era isso que fazia as 3 câmeras congelarem juntas.
//
// Agora cada câmera tem sua própria fila latest-wins (LatestWinsQueue) que
// guarda APENAS o frame mais recente. Quando um novo frame chega durante uma
// inferência em andamento, ele substitui o pendente (drop-oldest) — o YOLO
// sempre processa o último frame, nunca acumula backlog e nenhuma câmera
// espera a vez de outra. Durante o load do modelo (child bloqueado), os
// submits seguintes substituem o pendente em vez de enfileirar dezenas de
// detects no IPC do child.
const detectionSlots = new Map<string, LatestWinsQueue>()

function ensureDetectionSlot(cameraId: string): LatestWinsQueue {
  let slot = detectionSlots.get(cameraId)
  if (!slot) {
    slot = new LatestWinsQueue()
    detectionSlots.set(cameraId, slot)
  }
  return slot
}

/**
 * Submete um frame para detecção YOLO com prioridade ao frame mais recente.
 * Retorna a Promise do resultado correspondente ao frame que for processado.
 * Frames intermediários são descartados (drop-oldest); nunca há fila longa.
 */
async function engineDetectSerial(cameraId: string, jpegBase64: string): Promise<EngineResult> {
  return ensureDetectionSlot(cameraId).submit(jpegBase64, (payload) => runDetectionFor(cameraId, payload))
}

// Inferências aguardando OU segurando o mutex global. Contador observacional:
// NÃO altera a lógica do acquireEngine — apenas expõe "mutex indisponível"
// para o frame_pump responder IMEDIATAMENTE com o cache (engineBusy: true)
// quando o engine está ocupado por outra câmera/RTSP, em vez de bloquear no
// grace do primeiro frame.
let engineInferenceCount = 0

/** Roda UMA inferência (mutex global + métricas) para o payload dado. */
async function runDetectionFor(cameraId: string, jpegBase64: string): Promise<EngineResult> {
  engineInferenceCount++
  const release = await acquireEngine()
  const t0 = Date.now()
  metricFor(cameraId).yoloAt = t0
  metricFor(cameraId).framesYolo++
  try {
    return await engineDetect(jpegBase64)
  } finally {
    metricFor(cameraId).yoloMs.push(Date.now() - t0)
    if (metricFor(cameraId).yoloMs.length > 30) metricFor(cameraId).yoloMs.shift()
    release()
    engineInferenceCount--
  }
}

// ---------------------------------------------------------------------------
// Instrumentação de performance por câmera (FPS de captura / YOLO / render /
// descarte). Permite identificar em qual etapa os frames são perdidos,
// exatamente como o pedido pede:
//   Camera X: Capture 21 FPS | YOLO 12 FPS | Dropped 9 FPS
// As métricas são expostas em GET /extensions/momai-vision/command get_status.
// ---------------------------------------------------------------------------

interface CameraMetrics {
  captureAt: number
  yoloAt: number
  yoloMs: number[]
  renderAt: number
  framesIn: number
  framesYolo: number
  framesDropped: number
  fetchMs: number[]
  parseMs: number[]
  pushDropped: number
  pushFailed: number
  pushThrottled: number
  snapshotPollMs: number[]
}

const cameraMetrics = new Map<string, CameraMetrics>()

function metricFor(cameraId: string): CameraMetrics {
  let m = cameraMetrics.get(cameraId)
  if (!m) {
    m = { captureAt: 0, yoloAt: 0, yoloMs: [], renderAt: 0, framesIn: 0, framesYolo: 0, framesDropped: 0, fetchMs: [], parseMs: [], pushDropped: 0, pushFailed: 0, pushThrottled: 0, snapshotPollMs: [] }
    cameraMetrics.set(cameraId, m)
  }
  return m
}

function fpsBetween(from: number, to: number): number {
  if (!from || !to || to <= from) return 0
  return Math.round(1000 / (to - from))
}

function avgMs(arr: number[]): number {
  return arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : 0
}

function summaryMetrics(cameraId: string): Record<string, number> {
  const m = metricFor(cameraId)
  const yoloFps = fpsBetween(m.yoloAt, Date.now())
  const capFps = fpsBetween(m.captureAt, Date.now())
  return {
    captureFps: capFps,
    yoloFps,
    renderFps: fpsBetween(m.renderAt, Date.now()),
    framesIn: m.framesIn,
    framesYolo: m.framesYolo,
    framesDropped: m.framesDropped,
    pushDropped: m.pushDropped,
    pushFailed: m.pushFailed,
    pushThrottled: m.pushThrottled,
    yoloAvgMs: avgMs(m.yoloMs),
    fetchAvgMs: avgMs(m.fetchMs),
    parseAvgMs: avgMs(m.parseMs),
    snapshotPollAvgMs: avgMs(m.snapshotPollMs),
    queue: detectionSlots.get(cameraId)?.pendingCount?.() ?? 0
  }
}

// Mutex GLOBAL do engine: mesmo com filas por-câmera, se 3 câmeras + 3 pumps
// submeterem inferências ao mesmo tempo, o WASM fica a 100% de CPU e trava
// TUDO (o MJPEG das 3 câmeras e o encode da webcam disputam a mesma CPU que
// o YOLO). Com no máximo 1 inferência por vez no sistema inteiro, a CPU nunca
// satura, mas cada câmera continua independente para ENVIAR o frame mais
// recente (drop-oldest por câmera) — a inferência em si é serializada.
let engineLock: Promise<unknown> = Promise.resolve()

function acquireEngine(): Promise<() => void> {
  let release: () => void = () => { }
  const prev = engineLock
  engineLock = new Promise((r) => (release = r as () => void))
  return prev.then(() => release)
}

async function requireEnginePath(): Promise<string> {
  const fs = await import('node:fs')
  try {
    if (fs.existsSync(ENGINE_DIR)) return ENGINE_DIR
  } catch { }
  return ENGINE_DIR_FALLBACK
}

function stopEngine(reason: string = 'idle'): Promise<void> {
  clearEngineIdleTimer()
  const eng = engine
  warmupDone = null
  if (!eng) {
    return engineShutdown || Promise.resolve()
  }
  logLifecycle(`[vision] CV engine stopping (YOLO shutdown, reason=${reason})...`)
  // Mata o filho com SIGTERM → SIGKILL, zera engine/warmupDone e aguarda o
  // exit; o próximo ensureEngine espera este shutdown antes de respawnar.
  return shutdownEngineProcess(eng, reason)
}

export { stopEngine }
export { resizeJpegBase64 }
export { remapOrphanIpCameraIds, findCamera }

// ---------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------

export interface SnapshotMeta {
  id: string
  cameraId: string
  ts: number
  trigger?: string
  description?: string
}

const MAX_SNAPSHOTS = 200

/**
 * Picks the snapshot a `show_snapshot` call refers to: an explicit id, the
 * newest snapshot of a camera, or the newest snapshot overall. Pure so the
 * selection rules stay unit-testable without booting the worker.
 */
export function resolveSnapshotForShow(
  snapshots: SnapshotMeta[],
  query: { snapshotId?: string; cameraId?: string }
): SnapshotMeta | null {
  const list = Array.isArray(snapshots) ? snapshots.filter(Boolean) : []
  if (list.length === 0) return null
  const wantedId = typeof query.snapshotId === 'string' ? query.snapshotId.trim() : ''
  if (wantedId) {
    return list.find((entry) => entry.id === wantedId) || null
  }
  const newestFirst = [...list].sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0))
  const wantedCamera = typeof query.cameraId === 'string' ? query.cameraId.trim() : ''
  if (wantedCamera) {
    return newestFirst.find((entry) => entry.cameraId === wantedCamera) || null
  }
  return newestFirst[0] || null
}

export interface SnapshotCard {
  type: 'vision_alert'
  data: {
    cameraId: string
    cameraName: string
    triggeredBy: 'snapshot'
    snapshotId: string
    ts: number
    description?: string
    imageDataUri?: string
  }
}

/**
 * Chat card for a saved snapshot. A print is not an alert: `triggeredBy`
 * tells the panel to render the print layout, and the card deliberately has
 * no `monitorId` — there is no monitor behind a manual capture, so the panel
 * must not offer a pause action for it.
 */
export function buildSnapshotCard(input: {
  snapshotId: string
  cameraId: string
  cameraName?: string
  ts: number
  description?: string
  imageDataUri?: string | null
}): SnapshotCard {
  return {
    type: 'vision_alert',
    data: {
      cameraId: input.cameraId,
      cameraName: input.cameraName || input.cameraId,
      triggeredBy: 'snapshot',
      snapshotId: input.snapshotId,
      ts: input.ts,
      ...(input.description ? { description: input.description } : {}),
      ...(input.imageDataUri ? { imageDataUri: input.imageDataUri } : {})
    }
  }
}

async function loadIndex(): Promise<SnapshotMeta[]> {
  return loadSnapshots(bridge!, 1000)
}

async function saveSnapshot(jpegBase64: string, meta: Omit<SnapshotMeta, 'id' | 'ts'>): Promise<SnapshotMeta> {
  const config = await loadConfig()
  const maxSnapshots = Math.min(Math.max(Number(config.maxSnapshots) || MAX_SNAPSHOTS, 20), 1000)
  const maxAgeMs = resolveSnapshotRetentionMs(config.retentionDays)
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const bytes = Uint8Array.from(Buffer.from(jpegBase64, 'base64'))
  await bridge!.saveFile(`snapshots/${id}.jpg`, bytes)
  const entry: SnapshotMeta = { id, ts: Date.now(), ...meta }
  await recordSnapshot(bridge!, entry)
  // Prune: drop rows over count/age limits, then delete files that fell out.
  const removedIds = await pruneSnapshots(bridge!, { maxCount: maxSnapshots, maxAgeMs })
  if (removedIds.length > 0) {
    void deleteSnapshotFiles(removedIds)
  }
  return entry
}

// O saveFile do worker resolve DENTRO de skillPath (process.argv[3] = caminho
// do skill passado pelo host no spawn; ver src/worker.ts). Calcular via
// MOMAI_DATA_DIR divergia no layout dev (junction no repositório) e os arquivos
// de snapshot vazavam. O fallback antigo permanece para segurança.
function resolveSnapshotsDir(): string {
  const skillPath = process.argv[3]
  const modeStorageDir = process.env.MOMAI_EXTENSION_STORAGE_DIR
  return skillPath
    ? path.join(skillPath, 'snapshots')
    : modeStorageDir
      ? path.join(modeStorageDir, 'snapshots')
      : path.join(process.env.MOMAI_DATA_DIR || '', 'extensions', SKILL_ID, 'snapshots')
}

const SNAPSHOT_ID_PATTERN = /^[A-Za-z0-9._-]+$/

/**
 * Resolves a snapshot id to a file inside snapshotsDir. Uses the same strict
 * id allowlist as readSnapshotFile and verifies the resolved path stays in
 * snapshotsDir (defense in depth against path traversal).
 */
export function resolveSnapshotFilePath(id: string, snapshotsDir: string): string | null {
  if (typeof id !== 'string' || !SNAPSHOT_ID_PATTERN.test(id)) return null
  const base = path.resolve(snapshotsDir)
  const target = path.resolve(base, `${id}.jpg`)
  if (path.dirname(target) !== base) return null
  const rel = path.relative(base, target)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
  return target
}

async function deleteSnapshotFiles(ids: string[]): Promise<void> {
  try {
    const fs = await import('node:fs/promises')
    const snapshotsDir = path.resolve(resolveSnapshotsDir())
    for (const id of ids) {
      const target = resolveSnapshotFilePath(id, snapshotsDir)
      if (!target) continue
      try {
        await fs.unlink(target)
      } catch { }
    }
  } catch { }
}

/**
 * Reads a saved snapshot JPEG back as base64. The id comes from tool arguments,
 * so reject anything that is not a plain file name before touching the disk.
 */
async function readSnapshotFile(id: string): Promise<string | null> {
  const target = resolveSnapshotFilePath(id, resolveSnapshotsDir())
  if (!target) return null
  try {
    const fs = await import('node:fs/promises')
    const bytes = await fs.readFile(target)
    return bytes.toString('base64')
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Embed de imagens em payloads (SSE / structuredResponse / overlay)
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// O frame full-res (1080p/4K) vira ~1-3MB em base64 — embutir isso em cada
// structuredResponse/overlay incha o IPC e, no histórico de alertas, estourava
// a quota de 1MB do bridge de storage. Reduzimos para no máximo 640px de
// largura (qualidade ~0.7) antes de embutir. O caminho do pump do card não
// muda: ele já redimensiona para 640 na origem (webcam via canvas) e o YOLO
// recebe 640x640 internamente.
const MAX_EMBED_WIDTH = 640
const EMBED_JPEG_QUALITY = 85

/**
 * Reads the image width straight from the JPEG SOF marker, without decoding
 * pixels. Lets already-small frames skip the expensive decode/resize/encode
 * round-trip entirely.
 */
export function readJpegWidth(jpegBase64: string): number | null {
  try {
    const buf = Buffer.from(jpegBase64, 'base64')
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null
    let offset = 2
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset += 1
        continue
      }
      const marker = buf[offset + 1]
      const isStartOfFrame =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      if (isStartOfFrame) {
        return buf.readUInt16BE(offset + 7)
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2
        continue
      }
      const segmentLength = buf.readUInt16BE(offset + 2)
      if (segmentLength < 2) return null
      offset += 2 + segmentLength
    }
    return null
  } catch {
    return null
  }
}

function resizeJpegBase64(jpegBase64: string): string | null {
  try {
    const knownWidth = readJpegWidth(jpegBase64)
    if (knownWidth !== null && knownWidth <= MAX_EMBED_WIDTH) return jpegBase64

    const jpeg = Buffer.from(jpegBase64, 'base64')
    const raw = decode(new Uint8Array(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength), {
      useTArray: true,
      maxMemoryUsageInMB: 128
    })
    const { width, height } = raw
    if (!width || !height) return null
    if (width <= MAX_EMBED_WIDTH) return jpegBase64
    const scale = MAX_EMBED_WIDTH / width
    const newWidth = MAX_EMBED_WIDTH
    const newHeight = Math.max(1, Math.round(height * scale))
    const src = raw.data
    const dst = Buffer.alloc(newWidth * newHeight * 4)
    for (let y = 0; y < newHeight; y++) {
      const sy = Math.min(Math.floor(y / scale), height - 1)
      for (let x = 0; x < newWidth; x++) {
        const sx = Math.min(Math.floor(x / scale), width - 1)
        const si = (sy * width + sx) * 4
        const di = (y * newWidth + x) * 4
        dst[di] = src[si]
        dst[di + 1] = src[si + 1]
        dst[di + 2] = src[si + 2]
        dst[di + 3] = src[si + 3]
      }
    }
    const out = encode({ data: dst, width: newWidth, height: newHeight }, EMBED_JPEG_QUALITY)
    return Buffer.from(out.data).toString('base64')
  } catch {
    return null
  }
}

function toEmbeddedDataUri(jpegBase64: string): string | null {
  const resized = resizeJpegBase64(jpegBase64)
  // Never embed the full-res frame as a fallback: the panel/page load it on
  // demand via snapshotId, and a multi-MB data URI would block IPC/event loop.
  return resized ? `data:image/jpeg;base64,${resized}` : null
}

function parseHexColor(hex: string): { r: number; g: number; b: number } | null {
  const v = hex.trim()
  if (/^#[0-9a-f]{6}$/i.test(v)) {
    return { r: parseInt(v.slice(1, 3), 16), g: parseInt(v.slice(3, 5), 16), b: parseInt(v.slice(5, 7), 16) }
  }
  return null
}

// Same stable per-class hues as the UI overlay fallback palette: the worker
// has no host theme, so boxes burned into automation images use the fixed
// palette the page falls back to (no new dependency, no native canvas).
const ANNOTATE_CLASS_COLORS = [
  '#10b981', '#3b82f6', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899',
  '#14b8a6', '#f97316', '#84cc16', '#06b6d4'
]

function annotateClassColor(className: string): { r: number; g: number; b: number } {
  let hash = 0
  for (const ch of className) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
  const parsed = parseHexColor(ANNOTATE_CLASS_COLORS[hash % ANNOTATE_CLASS_COLORS.length])
  return parsed || { r: 16, g: 185, b: 129 }
}

/**
 * Burns detection boxes into a JPEG (base64) and returns the annotated
 * base64, or null when there is nothing to draw or the input is invalid.
 * Pure function: never touches disk, so snapshots stay single and clean —
 * the annotated variant only lives in the outgoing alert payload.
 */
export function annotateJpegWithBoxes(
  jpegBase64: string,
  boxes: Array<{ className: string; confidence: number; x1: number; y1: number; x2: number; y2: number }>
): string | null {
  try {
    if (!Array.isArray(boxes) || boxes.length === 0) return null
    if (typeof jpegBase64 !== 'string' || !jpegBase64) return null
    const jpeg = Buffer.from(jpegBase64, 'base64')
    const raw = decode(new Uint8Array(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength), {
      useTArray: true,
      maxMemoryUsageInMB: 128
    })
    const { width, height } = raw
    if (!width || !height) return null
    const data = Buffer.from(raw.data)
    const thickness = Math.max(2, Math.round(Math.min(width, height) * 0.006))
    const barH = Math.max(thickness + 2, Math.round(height * 0.025))
    let drew = false
    const setPixel = (x: number, y: number, r: number, g: number, b: number) => {
      if (x < 0 || y < 0 || x >= width || y >= height) return
      const i = (y * width + x) * 4
      data[i] = r
      data[i + 1] = g
      data[i + 2] = b
      data[i + 3] = 255
    }
    for (const box of boxes) {
      const x1 = Math.round((box.x1 ?? 0) * width)
      const y1 = Math.round((box.y1 ?? 0) * height)
      const x2 = Math.round((box.x2 ?? 0) * width)
      const y2 = Math.round((box.y2 ?? 0) * height)
      if (x2 <= 0 || y2 <= 0 || x1 >= width || y1 >= height || x2 - x1 < 2 || y2 - y1 < 2) continue
      const { r, g, b } = annotateClassColor(box.className || 'object')
      const cx1 = Math.max(0, x1)
      const cy1 = Math.max(0, y1)
      const cx2 = Math.min(width - 1, x2)
      const cy2 = Math.min(height - 1, y2)
      for (let t = 0; t < thickness; t++) {
        for (let x = cx1; x <= cx2; x++) {
          setPixel(x, cy1 + t, r, g, b)
          setPixel(x, cy2 - t, r, g, b)
        }
        for (let y = cy1; y <= cy2; y++) {
          setPixel(cx1 + t, y, r, g, b)
          setPixel(cx2 - t, y, r, g, b)
        }
      }
      const labelTop = Math.max(0, cy1 - barH)
      for (let y = labelTop; y < cy1; y++) {
        for (let x = cx1; x <= cx2; x++) setPixel(x, y, r, g, b)
      }
      drew = true
    }
    if (!drew) return null
    const out = encode({ data, width, height }, EMBED_JPEG_QUALITY)
    return Buffer.from(out.data).toString('base64')
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Monitoring
// ---------------------------------------------------------------------------

interface ActiveMonitor {
  config: MonitorConfig
  state: MonitorState
}

const monitors = new Map<string, ActiveMonitor>()
const cameraTickers = new Map<string, ReturnType<typeof setInterval>>()
const motionGates = new Map<string, MotionGate>()
let lastOverlayMonitorId: string | null = null
let lastAlertData: any = null
const lastAlertDataByCamera = new Map<string, any>()

function saveMonitors(): Promise<void> {
  return bridge!.storage.set(
    'monitors',
    [...monitors.values()].map((m) => m.config)
  )
}

/** Fire-and-forget save with throttled error logging (never unhandled). */
function saveMonitorsSafe(): void {
  void saveMonitors().catch((err: unknown) => {
    logThrottled(
      'saveMonitors',
      `[vision] failed to save monitors: ${redactLogText(err instanceof Error ? err.message : String(err))}`
    )
  })
}

/** Avisa as UIs (página/overlay) que o conjunto de monitoramentos mudou. */
function notifyMonitorsChanged(): void {
  bridge?.sendEvent('vision_status', { changedAt: Date.now() })
}

function needsDetection(config: MonitorConfig): boolean {
  return config.triggers.some((t) => t.type === 'object' || t.type === 'presence' || t.type === 'absence')
}

function needsMotion(config: MonitorConfig): boolean {
  return config.triggers.some((t) => t.type === 'motion')
}

// ---------------------------------------------------------------------------
// On-demand YOLO lifecycle: detection is expensive (WASM + 38MB model,
// ~300-600ms per inference, 1 global slot), so the engine child only stays
// alive while some camera really needs it. Boxes are display-only and never
// imply detection by themselves.
// Demand(YOLO, camera) = active object/presence/absence monitor
//   OR (showBoxes enabled AND a live pump consumer was seen recently).
// Automation stays generic: both local monitors and synced automations are
// plain ActiveMonitor entries consumed through getActiveMonitorsForCamera.
// ---------------------------------------------------------------------------

/** Idle without demand before the engine child is shut down (anti-flapping). */
export const ENGINE_IDLE_SHUTDOWN_MS = 60000

/** How long a boxes pump counts as a live consumer after its last activity. */
export const BOXES_LIVE_TTL_MS = 15000

/** Pure demand core, unit-testable without module state. */
export function computeYoloDemand(
  hasDetectionMonitor: boolean,
  boxesVisible: boolean,
  lastPumpAt: number | undefined,
  now: number = Date.now()
): boolean {
  if (hasDetectionMonitor) return true
  if (!boxesVisible) return false
  if (!lastPumpAt) return false
  return now - lastPumpAt < BOXES_LIVE_TTL_MS
}

/** Last frame_pump activity per camera (live boxes consumer heartbeat). */
const lastPumpSeenAt = new Map<string, number>()

let engineIdleTimer: ReturnType<typeof setTimeout> | undefined

export function isBoxesVisible(cameraId: string): boolean {
  // Matches the page default: boxes draw unless explicitly disabled
  // (config.showBoxes?.[camera.id] !== false in page.tsx). On every worker
  // boot resetBoxesOnBoot() writes explicit false for all known cameras, so
  // opening MomAI never resumes with boxes (and YOLO) left on by accident.
  return _configCache?.showBoxes?.[cameraId] !== false
}

/**
 * Pure helper: explicit opt-out for every known camera. Page storage only
 * records explicit hides (`false` = hidden, missing = visible default), so
 * writing `false` for each camera is what turns the whole UI off.
 */
export function resetShowBoxesToHidden(
  current: Record<string, boolean> | undefined,
  cameraIds: string[]
): Record<string, boolean> {
  const next: Record<string, boolean> = { ...(current || {}) }
  for (const id of cameraIds) {
    if (!id) continue
    next[id] = false
  }
  return next
}

/**
 * Boot guard: boxes always start hidden, even when the user forgot them on.
 * Monitoring is untouched — object/presence/absence monitors still warm YOLO
 * through hasActiveDetectionMonitor; only the display (and its pump demand)
 * resets to opt-in. Runs once per worker lifetime inside restoreMonitors.
 */
async function resetBoxesOnBoot(): Promise<void> {
  const cfg = await loadConfig().catch(() => ({} as StoredConfig))
  const known = new Set<string>()
  for (const cam of listCameras()) known.add(cam.id)
  for (const id of cfg.selectedCameras || []) known.add(id)
  for (const id of Object.keys(cfg.showBoxes || {})) known.add(id)
  if (known.size === 0) return
  const current = cfg.showBoxes || {}
  const needsReset = [...known].some((id) => current[id] !== false)
  if (!needsReset) return
  const next = resetShowBoxesToHidden(current, [...known])
  await updateConfig((target) => {
    target.showBoxes = next
  })
  _configCache = { ...cfg, showBoxes: next }
  _configCacheAt = Date.now()
  logLifecycle(`[vision] boxes hidden on startup for ${known.size} camera(s) (opt-in per session, monitoring untouched)`)
}

export function hasActiveDetectionMonitor(cameraId: string): boolean {
  return getActiveMonitorsForCamera(cameraId).some((m) => needsDetection(m.config))
}

export function hasLiveBoxesDemand(cameraId: string, now: number = Date.now()): boolean {
  return computeYoloDemand(false, isBoxesVisible(cameraId), lastPumpSeenAt.get(cameraId), now)
}

export function needsYoloForCamera(cameraId: string, now: number = Date.now()): boolean {
  return computeYoloDemand(
    hasActiveDetectionMonitor(cameraId),
    isBoxesVisible(cameraId),
    lastPumpSeenAt.get(cameraId),
    now
  )
}

export function anyYoloDemand(now: number = Date.now()): boolean {
  const cameraIds = new Set<string>()
  for (const m of monitors.values()) {
    if (!m.config.paused) cameraIds.add(m.config.cameraId)
  }
  for (const m of autoMonitorsCache) {
    if (!m.config.paused) cameraIds.add(m.config.cameraId)
  }
  for (const id of Object.keys(_configCache?.showBoxes || {})) cameraIds.add(id)
  for (const id of lastPumpSeenAt.keys()) cameraIds.add(id)
  for (const id of cameraIds) {
    if (needsYoloForCamera(id, now)) return true
  }
  return false
}

export function recordPumpActivity(cameraId: string, now: number = Date.now()): void {
  lastPumpSeenAt.set(cameraId, now)
}

/** Clears the pending idle timer without claiming new detection demand. */
function clearEngineIdleTimer(): void {
  if (engineIdleTimer) {
    clearTimeout(engineIdleTimer)
    engineIdleTimer = undefined
  }
}

function cancelEngineIdleShutdown(): void {
  if (!engineIdleTimer) return
  clearEngineIdleTimer()
  logLifecycle('[vision] CV engine idle shutdown aborted (new YOLO demand)')
}

/** Shut the engine down after a grace period when nothing needs it anymore. */
export function scheduleEngineIdleShutdown(): void {
  if (anyYoloDemand()) {
    cancelEngineIdleShutdown()
    return
  }
  if (!engine) {
    clearEngineIdleTimer()
    return
  }
  if (engineIdleTimer) return
  logLifecycle(`[vision] CV engine idle: no YOLO demand, shutdown in ${Math.round(ENGINE_IDLE_SHUTDOWN_MS / 1000)}s...`)
  engineIdleTimer = setTimeout(() => {
    engineIdleTimer = undefined
    if (anyYoloDemand()) return
    logLifecycle('[vision] CV engine idle timeout reached, stopping...')
    stopEngine('idle-timeout')
  }, ENGINE_IDLE_SHUTDOWN_MS)
  // Do not keep the worker alive just for the idle timer.
  const t = engineIdleTimer as unknown as { unref?: () => void }
  if (typeof t.unref === 'function') t.unref()
}

function decodeJpeg(jpegBase64: string): { rgb: Uint8Array; width: number; height: number } {
  const jpeg = Buffer.from(jpegBase64, 'base64')
  const raw = decode(new Uint8Array(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength), {
    useTArray: true,
    maxMemoryUsageInMB: 128
  })
  return { rgb: new Uint8Array(raw.data), width: raw.width, height: raw.height }
}

const cameraTickInFlight = new Set<string>()

function ensureCameraTicker(cameraId: string): void {
  if (cameraTickers.has(cameraId)) return
  const timer = setInterval(() => {
    // Guarda de reentrância: se o tick anterior ainda está pendente (frame
    // carregando, YOLO ocupado, host lento), pula este ciclo — o próximo
    // tick não empilha um detect atrás do anterior (backlog de frames stale).
    if (cameraTickInFlight.has(cameraId)) return
    cameraTickInFlight.add(cameraId)
    void tickCamera(cameraId)
      .catch((err: unknown) => {
        logThrottled(
          `tick:${cameraId}`,
          `[vision] camera tick failed for ${redactCameraUrl(cameraId)}: ${redactLogText(err instanceof Error ? err.message : String(err))}`
        )
      })
      .finally(() => {
        cameraTickInFlight.delete(cameraId)
      })
  }, 1000)
  cameraTickers.set(cameraId, timer)
}

let autoMonitorsCache: ActiveMonitor[] = []
let lastAutomationSyncTs = 0
let lastAutomationSyncOkTs = 0

async function syncAutomationMonitors(): Promise<ActiveMonitor[]> {
  const now = Date.now()
  if (now - lastAutomationSyncTs < 3000) {
    return autoMonitorsCache
  }
  lastAutomationSyncTs = now

  try {
    const activeTriggers = await fetchHostActiveTriggers(true)
    if (!Array.isArray(activeTriggers)) {
      autoMonitorsCache = []
      lastAutomationSyncOkTs = now
      return []
    }

    const allCams = listCameras()
    const synced: ActiveMonitor[] = []

    for (const auto of activeTriggers) {
      if (!auto) continue
      const isPaused = auto.enabled === false
      const trig = auto.trigger || {}
      const camCond = (auto.global_conditions || []).find(
        (c: any) => c.field?.toLowerCase().includes('camera') || c.field?.toLowerCase().includes('câmera')
      )
      const rawTriggerCameraId = String(
        trig.trigger_config?.cameraId || trig.params?.cameraId || trig.config?.cameraId || trig.cameraId || ''
      ).trim()
      const rawCam = String(
        trig.trigger_config?.camera ||
        trig.trigger_config?.cameraName ||
        trig.trigger_config?.cameraId ||
        trig.params?.camera ||
        trig.params?.cameraName ||
        trig.params?.cameraId ||
        trig.config?.camera ||
        trig.config?.cameraName ||
        trig.config?.cameraId ||
        trig.camera ||
        trig.cameraName ||
        trig.cameraId ||
        camCond?.value ||
        ''
      ).trim()

      let cam = rawCam
        ? allCams.find(
          (c) =>
            c.id === rawCam ||
            c.name === rawCam ||
            (rawCam.length >= 3 &&
              (c.id.toLowerCase().includes(rawCam.toLowerCase()) ||
                c.name.toLowerCase().includes(rawCam.toLowerCase())))
        )
        : null

      // Se o usuário especificou uma câmera (rawCam), NUNCA faz fallback para outra câmera (ex: USB).
      // Apenas se rawCam for vazio usa a primeira selecionada ou disponível.
      if (!cam && !rawCam) {
        const config = await loadConfig()
        const selectedList = config.selectedCameras || []
        cam = allCams.find((c) => selectedList.includes(c.id)) || allCams[0]
      }

      const camId = cam ? cam.id : rawCam
      const camName = cam ? cam.name : (rawCam || 'Câmera')
      if (!camId) continue

      const objCond = (auto.global_conditions || []).find(
        (c: any) =>
          c.field?.toLowerCase().includes('objeto') ||
          c.field?.toLowerCase().includes('class') ||
          c.field?.toLowerCase().includes('pessoa') ||
          c.field?.toLowerCase().includes('carro')
      )
      let rawObj = String(
        trig.trigger_config?.className ||
        trig.params?.className ||
        trig.config?.className ||
        trig.className ||
        trig.object ||
        objCond?.value ||
        ''
      ).trim()

      const rawType = String(
        trig.trigger_config?.triggeredBy ||
        trig.params?.triggeredBy ||
        trig.config?.triggeredBy ||
        trig.triggeredBy ||
        trig.type ||
        trig.id ||
        ''
      ).toLowerCase()
      const isMotion = rawType.includes('motion') || rawType.includes('movimento')

      if (!isMotion && !rawObj) {
        rawObj = 'person'
      }

      const normType = isMotion
        ? 'motion'
        : rawType.includes('absence') || rawType.includes('ausencia') || rawType.includes('ausência')
          ? 'absence'
          : rawType.includes('presence') || rawType.includes('presenca') || rawType.includes('presença')
            ? 'presence'
            : 'object'

      const triggerObj: Trigger = isMotion
        ? { type: 'motion' }
        : normType === 'absence'
          ? { type: 'absence', className: normalizeClassName(rawObj), event: 'left' }
          : normType === 'presence'
            ? { type: 'presence', className: normalizeClassName(rawObj), event: 'entered' }
            : { type: 'object', className: normalizeClassName(rawObj) }

      const id = `auto-${auto.automationId}`
      // O tempo de negócio mora na automação: propaga policy/conditions para o
      // sensoriamento (evita snapshot/overlay/LLM desperdiçados). Sem policy,
      // mantém o comportamento padrão (cooldown 300s, sem janela).
      const timing = automationTimingToMonitor(auto.policy, auto.global_conditions)
      if (timing.expired || timing.never) continue
      const existing = autoMonitorsCache.find((m) => m.config.id === id)
      const state = existing?.state || createMonitorState()

      const config: MonitorConfig = {
        id,
        cameraId: camId,
        cameraName: camName,
        rawTriggerCameraId: rawTriggerCameraId || undefined,
        triggers: [triggerObj],
        label: `⚡ ${auto.automationName || 'Automação Hub'}`,
        createdAt: Date.now(),
        paused: isPaused,
        actions: auto.actions || []
      }
      if (timing.cooldownSec !== null && timing.cooldownSec !== undefined)
        config.cooldownSec = timing.cooldownSec
      if (timing.schedule) config.schedule = timing.schedule

      synced.push({ config, state })

      const camPaused = cam ? isCameraPausedById(cam.id) : isCameraPausedById(camId)
      if (cam && !isPaused && !camPaused) {
        if (cam.source === 'webcam') void ensureWebcamWatch(cam.id).catch(() => { })
        if (cam.source === 'ip') void startMjpeg(cam).catch(() => { })
        ensureCameraTicker(cam.id)
      } else if (cam && (isPaused || camPaused)) {
        stopCameraTickerIfIdle(cam.id)
      }
    }

    // Automação excluída direto no hub (sem passar pelas tools):
    // se o monitor sumiu do sync, fecha o overlay dele se estiver aberto —
    // senão a janela flutuante continua na tela com o último alerta.
    const removed = autoMonitorsCache.filter((m) => !synced.some((s) => s.config.id === m.config.id))
    for (const gone of removed) {
      if (lastOverlayMonitorId === gone.config.id) {
        bridge?.sendEvent('close_overlay', {})
        lastOverlayMonitorId = null
      }
    }

    autoMonitorsCache = synced
    lastAutomationSyncOkTs = now
    return synced
  } catch {
    // Backend inacessível: expira o cache 10s após o último sync bem-sucedido
    // para não deixar monitores de automação fantasma (ex.: automação pausada
    // no hub) disparando alertas/overlay com estado desatualizado.
    if (now - lastAutomationSyncOkTs > 10000) {
      autoMonitorsCache = []
    }
    return autoMonitorsCache
  }
}

function isCameraPausedById(cameraId: string): boolean {
  const pausedList = _configCache?.pausedCameras || []
  if (pausedList.includes(cameraId)) return true
  const cam = findCamera(cameraId)
  if (cam && pausedList.includes(cam.id)) return true
  return false
}

function getActiveMonitorsForCamera(cameraId: string): ActiveMonitor[] {
  if (isCameraPausedById(cameraId)) return []
  const localActive = [...monitors.values()].filter(
    (m) => m.config.cameraId === cameraId && !m.config.paused
  )
  const autoActive = autoMonitorsCache.filter(
    (m) => m.config.cameraId === cameraId && !m.config.paused
  )
  return [...localActive, ...autoActive]
}

function isCameraSelected(cameraId: string): boolean {
  const selectedList = _configCache?.selectedCameras || []
  if (selectedList.includes(cameraId)) return true
  const cam = findCamera(cameraId)
  if (cam && selectedList.includes(cam.id)) return true
  return false
}

function stopCameraTickerIfIdle(cameraId: string): void {
  const active = getActiveMonitorsForCamera(cameraId)
  if (active.length > 0) return
  const timer = cameraTickers.get(cameraId)
  if (timer) {
    clearInterval(timer)
    cameraTickers.delete(cameraId)
  }
  motionGates.delete(cameraId)
  scheduleEngineIdleShutdown()
  if (isCameraSelected(cameraId)) {
    return
  }
  const camera = findCamera(cameraId)
  if (camera && camera.source === 'ip') stopMjpeg(cameraId)
  if (camera && camera.source === 'webcam' && camera.deviceId) {
    webcamWatches.delete(cameraId)
    stopWebcamStream(cameraId)
    void timedHostFetch('/media/camera/stop-watch', {
      method: 'POST',
      body: JSON.stringify({ deviceId: camera.deviceId })
    }, 5000, 'stop-watch').catch(() => { })
  }
}

async function tickCamera(cameraId: string): Promise<void> {
  const tickStartedAt = Date.now()
  void syncAutomationMonitors().catch(() => { })
  const active = getActiveMonitorsForCamera(cameraId)
  if (active.length === 0) {
    scheduleEngineIdleShutdown()
    return
  }
  const camera = findCamera(cameraId)
  if (!camera) return

  const frame = await getCameraFrame(camera, { minTs: tickStartedAt })
  if (!frame) return
  const now = Date.now()
  metricFor(cameraId).captureAt = now
  metricFor(cameraId).framesIn++
  const anyMotion = active.some((m) => needsMotion(m.config))
  const anyDetect = active.some((m) => needsDetection(m.config))

  // Cheap gate first: motion only matters for monitors with motion triggers.
  let motionDetected = false
  if (anyMotion) {
    const gate = motionGates.get(cameraId) || new MotionGate()
    motionGates.set(cameraId, gate)
    const motionTrigger = active
      .flatMap((m) => m.config.triggers)
      .find((t) => t.type === 'motion') as { sensitivity?: 'low' | 'med' | 'high' } | undefined
    try {
      const { rgb, width, height } = decodeJpeg(frame.jpegBase64)
      motionDetected = gate.check(rgb, width, height, {
        sensitivity: motionTrigger?.sensitivity || 'med'
      })
    } catch {
      // Decode failure (corrupt frame): run expensive stages as a safe default.
      motionDetected = true
    }
  }

  let detections: Detection[] = []
  if (anyDetect) {
    cancelEngineIdleShutdown()
    try {
      const result = await engineDetectSerial(cameraId, frame.jpegBase64)
      const rawBoxes = result.boxes || []
      const zone = _configCache?.detectionZones?.[cameraId]
      detections = filterDetectionsInZone(rawBoxes, zone)
      if (result.error) bridge?.log(`[vision] detect error: ${result.error}`)
      metricFor(cameraId).renderAt = Date.now()
      bridge?.sendEvent('vision_detections', {
        cameraId,
        ts: now,
        detections: detections.map((d) => ({
          className: d.className,
          confidence: d.confidence,
          x1: d.x1,
          y1: d.y1,
          x2: d.x2,
          y2: d.y2
        }))
      })
    } catch (err) {
      bridge?.log(`[vision] detect failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  for (const activeMonitor of active) {
    const { config, state } = activeMonitor
    const { alerts } = evaluateMonitor(config, state, {
      motionDetected,
      detections,
      now
    })

    for (const alert of alerts) {
      await fireAlert(config, alert, frame.jpegBase64)
    }
  }
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1)
}

/**
 * Deterministic, model-free alert message built from trigger data — never
 * depends on a vision/multimodal model. Used for the alert text and TTS.
 */
function describeAlert(alert: import('./vision/triggers').AlertInfo): string {
  const cls = ptLabel(alert.className)
  const by = alert.triggeredBy || ''

  if (by === 'motion') return 'Movimento detectado'
  if (by.startsWith('object:')) {
    const absent = alert.description && alert.description.toLowerCase().includes('ausente')
    return absent
      ? `${cap(cls || 'objeto')} não está mais presente`
      : `Detectei ${cls || 'um objeto'}`
  }
  if (by.includes('presence') || by.includes('absence')) {
    const who = cap(cls || 'pessoa')
    if (by.endsWith(':entered')) return `${who} entrou`
    if (by.endsWith(':left')) return `${who} saiu`
    if (by.endsWith(':still_present')) return `${who} está parado(a) há um tempo`
  }
  return alert.description || 'Alerta de visão'
}

interface PersistedAlert {
  cameraId?: string
  cameraName?: string
  monitorId?: string
  monitorLabel?: string
  triggeredBy?: string
  className?: string
  confidence?: number
  boxes?: Detection[]
  snapshotId?: string
  ts: number
  description?: string
  imageDataUri?: string
  actions?: MonitorAction[]
}

async function loadAlertsHistory(): Promise<PersistedAlert[]> {
  return loadAlerts(bridge!, 200)
}

/**
 * Monta a entrada PERSISTIDA do histórico de alertas. NUNCA inclui
 * `imageDataUri`: embutir o base64 full-res no storage estourava a quota de
 * 1MB do bridge (`extension-host-worker.ts`) com 1-2 alertas — o .catch
 * engolia e o histórico sumia após restart. A imagem é servida sob demanda via
 * `snapshotId` (a página/panel montam a URL /storage/snapshots/<id>.jpg; o
 * live event carrega a versão redimensionada). Entradas antigas com
 * `imageDataUri` continuam sendo lidas normalmente (campo opcional).
 */
export function buildPersistedAlert(
  config: MonitorConfig,
  alert: import('./vision/triggers').AlertInfo,
  snapshotId: string | undefined,
  description: string,
  actions: MonitorAction[] | undefined
): PersistedAlert {
  return {
    cameraId: config.cameraId,
    cameraName: config.cameraName || config.cameraId,
    monitorId: config.id,
    monitorLabel: config.label,
    triggeredBy: alert.triggeredBy,
    confidence: alert.confidence,
    className: alert.className,
    boxes: alert.boxes || [],
    snapshotId,
    ts: alert.ts,
    description,
    actions
  }
}

function saveAlertToHistory(alert: PersistedAlert): Promise<void> {
  const task = recordAlert(bridge!, alert).then(() => {
    trimAlerts(bridge!, MAX_ALERTS, { maxAgeMs: ALERT_RETENTION_MS }).catch((err: unknown) => {
      logThrottled(
        'trimAlerts',
        `[vision] failed to prune old alerts: ${redactLogText(err instanceof Error ? err.message : String(err))}`
      )
    })
  })
  // Uma falha de gravação não pode envenenar a fila dos alertas seguintes.
  return task.catch((err: unknown) => {
    logThrottled(
      'saveAlertToHistory',
      `[vision] failed to record alert: ${redactLogText(err instanceof Error ? err.message : String(err))}`
    )
  })
}

async function fireAlert(config: MonitorConfig, alert: import('./vision/triggers').AlertInfo, jpegBase64: string): Promise<void> {
  let snapshot: SnapshotMeta | null = null
  try {
    snapshot = await saveSnapshot(jpegBase64, {
      cameraId: config.cameraId,
      trigger: alert.triggeredBy
    })
  } catch (err) {
    bridge?.log(`[vision] snapshot save failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  let description = describeAlert(alert)

  const sysConfig = await loadConfig().catch(() => ({} as StoredConfig))
  const mergedActions = (Array.isArray(config.actions) && config.actions.length > 0)
    ? config.actions
    : (Array.isArray(sysConfig.sendActions) && sysConfig.sendActions.length > 0)
      ? sysConfig.sendActions
      : undefined

  // Histórico persistido: SEM imageDataUri (quota do storage) — a UI monta a
  // imagem via snapshotId. Live event/overlay/chat: imagem EMBUTIDA, porém
  // redimensionada (máx 640px) para não inchar o IPC.
  const alertPayload = buildPersistedAlert(config, alert, snapshot?.id, description, mergedActions)

  // Variante anotada SOB DEMANDA e só em memória: o snapshot em disco segue
  // único e limpo; automações (Vision ou Hub) escolhem entre imageDataUri e
  // annotatedImageDataUri. Nunca quebra o alerta se a composição falhar.
  let annotatedImageDataUri: string | undefined
  try {
    if (Array.isArray(alert.boxes) && alert.boxes.length > 0) {
      // Annotate the already-downscaled frame when possible: box coordinates
      // are normalized, so this avoids decoding the full-res frame twice
      // (annotate + resize) on every alert.
      const annotateSource = resizeJpegBase64(jpegBase64) || jpegBase64
      const annotated = annotateJpegWithBoxes(annotateSource, alert.boxes)
      if (annotated) {
        annotatedImageDataUri = `data:image/jpeg;base64,${annotated}`
      }
    }
  } catch {
    annotatedImageDataUri = undefined
  }

  const imageDataUri = toEmbeddedDataUri(jpegBase64)

  const data = {
    type: 'vision_alert',
    data: {
      ...alertPayload,
      ...(imageDataUri ? { imageDataUri } : {}),
      ...(annotatedImageDataUri ? { annotatedImageDataUri } : {}),
      tts: description
    }
  }

  // Cache do alerta mais recente em memória para ser consumido pela ação show_overlay
  lastAlertData = data
  lastAlertDataByCamera.set(config.cameraId, data)
  if (config.cameraName) {
    lastAlertDataByCamera.set(config.cameraName, data)
  }
  lastOverlayMonitorId = config.id

  void saveAlertToHistory(alertPayload).catch((err) => {
    bridge?.log(`[vision] failed to save alert history: ${err instanceof Error ? err.message : String(err)}`)
  })

  // Automation Hub event payload: normalize triggeredBy to the manifest enum
  // ('object' | 'presence' | 'absence' | 'motion') while keeping triggeredByDetail
  // ('object:person', etc.) and include `camera` alias so strict trigger.params
  // filters match across all automation templates.
  const baseTriggerType = (alert.triggeredBy || '').split(':')[0] || alert.triggeredBy
  const eventCameraName = config.cameraName || config.cameraId
  const eventCameraId =
    config.rawTriggerCameraId && config.rawTriggerCameraId === config.cameraName
      ? config.cameraName
      : config.cameraId
  const eventPayload = {
    ...data.data,
    camera: eventCameraName,
    cameraId: eventCameraId,
    canonicalCameraId: config.cameraId,
    cameraName: eventCameraName,
    triggeredBy: baseTriggerType,
    triggeredByDetail: alert.triggeredBy
  }

  bridge?.sendEvent('vision_alert', eventPayload)
  bridge?.sendStructuredResponse(data)

  bridge?.log(`[vision] alert fired: ${alert.triggeredBy} on ${redactCameraUrl(config.cameraId)}`)
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const webcamWatches = new Set<string>()

// Freshness bookkeeping. A webcam is "online" only while it is actually
// delivering frames — not merely enumerated. `webcamLastReconnectTs`
// rate-limits re-acquisition attempts so a marginal/unplugged camera does not
// loop.
//
// IMPORTANTE (churn do Media Foundation): o stop+start do watch fecha e reabre
// o dispositivo de captura no Windows (getUserMedia → MF). Reabrir com o
// dispositivo recém-liberado/instável gera "Failed to reserve output capture
// buffer" e congela o preview durante a janela de reabertura. Por isso:
//   - WEB_FRAME_STALE_MS  (5s):  "online?" — checagem de frescura (stream/GET)
//   - WEB_RECONNECT_STALE_MS (15s): o watch só é considerado MORTO quando não
//     há frame nenhum há muito mais tempo que uma lentidão transitória do
//     pump da hidden window (toBlob atrasado com CPU ocupada pelo YOLO)
//   - WEB_RECONNECT_MIN_MS (60s): stop+start é destrutivo e deve ser raro
//   - o start-watch do HOST já é idempotente e re-acquire sozinho quando o
//     stream morreu — o worker NUNCA precisa do stop prévio
const WEB_FRAME_STALE_MS = 5000
const WEB_RECONNECT_STALE_MS = 15000
const WEB_RECONNECT_MIN_MS = 60000
// IP via FFmpeg/mjpeg tem latência maior (transcode + rede). 12s evita marcar
// como offline em transient stall de 2-3 frames, mas 18s já é "sem sinal" real.
const IP_FRAME_STALE_MS = 12000
const IP_RECONNECT_STALE_MS = 18000
// A checagem de stall roda com intervalo protetor para evitar bombardeio da câmera:
const IP_RECONNECT_MIN_MS = 25000
// Timeout do worker para o start-watch no host. O bridge da câmera tem 30s
// internos; para o fluxo de UI (list_cameras no modal de adicionar) esperar
// tudo isso é "Adicionando" eterno. 8s cobre o boot da hidden window + o
// getUserMedia de uma webcam saudável com folga, e o retry do sync (5s)
// recupera se o dispositivo demorar a "acordar".
const START_WATCH_TIMEOUT_MS = 8000
const webcamLastReconnectTs = new Map<string, number>() // deviceId -> ts
// Última vez que um frame REAL foi visto para o deviceId (via stream do worker
// ou GET /frame). Distingue "host entregando (só o worker perdeu o stream)" de
// "host realmente parou".
const webcamLastSeen = new Map<string, number>() // deviceId -> ts

async function stopWebcamWatch(camera: CameraEntry): Promise<void> {
  if (!camera || camera.source !== 'webcam' || !camera.deviceId) return
  webcamWatches.delete(camera.id)
  stopWebcamStream(camera.id)
  await timedHostFetch('/media/camera/stop-watch', {
    method: 'POST',
    body: JSON.stringify({ deviceId: camera.deviceId })
  }, 5000, 'stop-watch').catch(() => { })
}

// Stop a watch by its `webcam:<deviceId>` id. After a replug the deviceId can
// change, so the OLD id is no longer resolvable through findCamera — but the
// host may still hold a (frozen) stream for it that keeps the physical device
// busy. Stopping by id releases the device so the new id can be acquired.
async function stopWebcamWatchById(cameraId: string): Promise<void> {
  if (!cameraId.startsWith('webcam:')) return
  const deviceId = cameraId.slice('webcam:'.length)
  if (!deviceId) return
  webcamWatches.delete(cameraId)
  stopWebcamStream(cameraId)
  await timedHostFetch('/media/camera/stop-watch', {
    method: 'POST',
    body: JSON.stringify({ deviceId })
  }, 5000, 'stop-watch').catch(() => { })
}

async function isWebcamOnline(camera: CameraEntry): Promise<boolean> {
  if (!camera || camera.source !== 'webcam' || !camera.deviceId) return false
  try {
    // Checagem BARATA: GET binário (Accept: image/jpeg / format=binary) — o
    // node-core envia o JPEG direto, SEM re-encode base64 no thread único. O
    // timestamp vem no header X-Frame-Ts; o body (~100KB) é descartado via
    // cancel() porque só precisamos do status. Antes, cada poll baixava a
    // base64 de TODAS as webcams, saturando o node-core e atrasando até o
    // próprio POST de comando (timeout de 15s na página).
    const res = await timedHostFetch(
      `/media/camera/frame/${encodeURIComponent(camera.deviceId)}?format=binary`,
      { headers: { Accept: 'image/jpeg' } },
      2000,
      'webcam online check'
    )
    if (!res.ok) return false
    const ts = Number(res.headers.get('x-frame-ts'))
    // Cancela o body — não precisamos dos bytes, só do status/frescor.
    res.body?.cancel().catch(() => { })
    if (ts > 0) {
      return Date.now() - ts < WEB_FRAME_STALE_MS
    }
    // Host sem o header (versão antiga): a presença do frame (200) é aceita.
    return true
  } catch {
    return false
  }
}

// Frescura do frame da webcam SEM rede: o worker já assina o stream da câmera
// (startWebcamStream) e mantém o último frame em memória. Quando o stream está
// entregando, não há motivo para um GET /media/camera/frame no node-core (que
// re-encoda o JPEG em base64 no thread único do host) só para ler o timestamp.
function isWebcamStreamFresh(camera: CameraEntry): boolean {
  if (!camera || camera.source !== 'webcam' || !camera.deviceId) return false
  const sub = webcamStreams.get(camera.id)
  return !!sub && sub.latest !== null && sub.latestTs > 0 && Date.now() - sub.latestTs < WEB_FRAME_STALE_MS
}

function isIpStreamFresh(camera: CameraEntry): boolean {
  if (!camera || camera.source !== 'ip') return false
  const sub = mjpegStreams.get(camera.id)
  return !!sub && sub.latest !== null && sub.latestTs > 0 && Date.now() - sub.latestTs < IP_FRAME_STALE_MS
}

const ipLastReconnectTs = new Map<string, number>()
const ipLastOnlineCheck = new Map<string, number>()

async function associateCameraIdentity(camera: CameraEntry): Promise<void> {
  if (!camera.url) return
  const host = extractUrlHost(camera.url)
  if (!host) return
  try {
    const mac = await lookupArpMac(host)
    const discovered = await discoverOnvifCameras(1500)
    const matched = discovered.find((d) => d.ip === host)
    const urn = matched?.urn || camera.urn
    const finalMac = mac || camera.macAddress
    if (urn || finalMac) {
      camera.urn = urn
      camera.macAddress = finalMac
      await updateConfig((cfg) => {
        if (Array.isArray(cfg.ipCameras)) {
          cfg.ipCameras = cfg.ipCameras.map((c) => {
            if (c.id === camera.id || c.url === camera.url) {
              return { ...c, urn, macAddress: finalMac }
            }
            return c
          })
        }
      })
    }
  } catch { }
}

async function tryAutoRecoverCameraIp(camera: CameraEntry): Promise<boolean> {
  if (!camera.url) return false
  const currentHost = extractUrlHost(camera.url)
  if (!currentHost) return false

  try {
    const discovered = await discoverOnvifCameras(2000)
    let matched: DiscoveredIpCamera | undefined

    // 1. Match by URN
    if (camera.urn) {
      matched = discovered.find((d) => d.urn && d.urn === camera.urn)
    }

    // 2. Match by MAC
    if (!matched && camera.macAddress) {
      for (const d of discovered) {
        const mac = await lookupArpMac(d.ip)
        if (mac && mac.toLowerCase() === camera.macAddress.toLowerCase()) {
          matched = d
          break
        }
      }
    }

    // 3. Fallback: se há apenas 1 câmera ONVIF descoberta e o IP antigo está inacessível
    if (!matched && discovered.length === 1 && discovered[0].ip !== currentHost) {
      matched = discovered[0]
    }

    if (matched && matched.ip !== currentHost) {
      const nextUrl = replaceUrlHost(camera.url, matched.ip)
      const oldId = camera.id
      const nextCleanUrl = credentialKey(nextUrl)
      const nextId = `ip:${nextCleanUrl}`
      bridge?.log(`[vision] Câmera "${camera.name}" mudou de IP: ${currentHost} -> ${matched.ip}. Atualizando URL e identificadores automaticamente...`)

      const newUrn = matched.urn || camera.urn
      const newMac = (await lookupArpMac(matched.ip)) || camera.macAddress

      try {
        if (bridge) {
          const map = await credentialStore()
          const oldCleanKey = credentialKey(camera.url)
          const newCleanKey = credentialKey(nextUrl)
          if (oldCleanKey && newCleanKey && map[oldCleanKey] && !map[newCleanKey]) {
            const cred = await getCredential(bridge.storage, bridge.secureStorage, map, oldCleanKey)
            if (cred && cred.password) {
              await putCredential(bridge.storage, bridge.secureStorage, map, newCleanKey, cred.username, cred.password)
            }
          }
        }
      } catch { }

      await updateConfig((cfg) => {
        if (Array.isArray(cfg.ipCameras)) {
          cfg.ipCameras = cfg.ipCameras.map((c) => {
            if (c.id === oldId || c.url === camera.url) {
              return {
                ...c,
                id: nextId,
                url: nextUrl,
                urn: newUrn,
                macAddress: newMac
              }
            }
            return c
          })
        }
        cfg.selectedCameras = (cfg.selectedCameras || []).map((id) => (id === oldId ? nextId : id))
        cfg.pausedCameras = (cfg.pausedCameras || []).map((id) => (id === oldId ? nextId : id))
        if (cfg.detectionZones && cfg.detectionZones[oldId]) {
          cfg.detectionZones[nextId] = cfg.detectionZones[oldId]
          delete cfg.detectionZones[oldId]
        }
        if (cfg.showBoxes && oldId in cfg.showBoxes) {
          cfg.showBoxes[nextId] = cfg.showBoxes[oldId]
          delete cfg.showBoxes[oldId]
        }
        if (cfg.showZones && oldId in cfg.showZones) {
          cfg.showZones[nextId] = cfg.showZones[oldId]
          delete cfg.showZones[oldId]
        }
      })

      for (const m of monitors.values()) {
        if (m.config.cameraId === oldId) m.config.cameraId = nextId
      }
      saveMonitorsSafe()

      camera.id = nextId
      camera.url = nextUrl
      if (newUrn) camera.urn = newUrn
      if (newMac) camera.macAddress = newMac
      return true
    }
  } catch (err) {
    bridge?.log(`[vision] Falha na busca automática de IP para ${camera.name}: ${err}`)
  }
  return false
}

async function reconnectIpIfStale(camera: CameraEntry): Promise<void> {
  if (!camera || camera.source !== 'ip') return
  if (rtspConnectingCams.has(camera.id)) return
  const lastCheck = ipLastOnlineCheck.get(camera.id) || 0
  if (Date.now() - lastCheck < 5000) return
  ipLastOnlineCheck.set(camera.id, Date.now())
  if (isIpStreamFresh(camera)) {
    ipFrozenLightAttempts.delete(camera.id)
    return
  }
  const sub = mjpegStreams.get(camera.id)
  const rtsp = rtspSessions.get(camera.id)
  const connectState = ipConnectState.get(camera.id)
  const now = Date.now()

  // Se a câmera estiver com falhas consecutivas, tenta auto-recuperar o novo IP via rede
  if (connectState && connectState.failures >= 2) {
    const recovered = await tryAutoRecoverCameraIp(camera)
    if (recovered) {
      connectState.failures = 0
      connectState.lastError = ''
      stopMjpeg(camera.id)
      await new Promise((r) => setTimeout(r, 1000))
      void startMjpeg(camera).catch((e) => bridge?.log(`[vision] restart IP ${camera.name} apos IP recovery falhou: ${e}`))
      return
    }
  }

  // A fresh FFmpeg attempt needs room to finish its handshake/probe: never
  // kill a connection that started seconds ago, or the sweeper flaps a
  // camera that was about to deliver its first frame.
  if (
    connectState &&
    (sub || rtsp) &&
    ((connectState.firstFrameAt === 0 && connectState.startedAt > 0 && now - connectState.startedAt < RTSP_FRESH_ATTEMPT_GRACE_MS) ||
      (connectState.firstFrameAt > 0 && now - connectState.firstFrameAt < RTSP_FRESH_ATTEMPT_GRACE_MS))
  ) {
    return
  }
  const cooldown = await rtspCooldownFor(camera.id)
  if (cooldown > 0) {
    logRtspCooldownSkip(camera, cooldown)
    return
  }
  const lastSeen = Math.max(sub?.latestTs || 0, connectState?.firstFrameAt || 0)
  const elapsedSinceStart = connectState?.startedAt ? now - connectState.startedAt : 0

  // Se nunca entregou frame (lastSeen === 0), só considera retry se não há stream
  // ativo ou se já passou do tempo de carência inicial.
  let shouldRetry = false
  if (lastSeen > 0) {
    shouldRetry = now - lastSeen >= IP_RECONNECT_STALE_MS
  } else {
    shouldRetry = (!sub && !rtsp) || (elapsedSinceStart >= RTSP_FRESH_ATTEMPT_GRACE_MS)
  }
  if (!shouldRetry) return

  const lastTry = ipLastReconnectTs.get(camera.id) || 0
  if (now - lastTry < IP_RECONNECT_MIN_MS) return
  ipLastReconnectTs.set(camera.id, now)

  const lightAttempts = ipFrozenLightAttempts.get(camera.id) || 0
  const lastHardReset = ipLastHardResetTs.get(camera.id) || 0
  if (shouldHardResetFrozen({ lastFrameTs: lastSeen, lightAttempts, lastHardResetTs: lastHardReset })) {
    const redactedHard = camera.url ? camera.url.replace(/:\/\/[^@]+@/, '://***@') : camera.id
    bridge?.log(`[vision] IP ${camera.name} (${redactedHard}) frozen — hard reset (clear steps, same transport)...`)
    stopMjpeg(camera.id)
    ipConnectState.delete(camera.id)
    ipFrozenLightAttempts.delete(camera.id)
    ipLastHardResetTs.set(camera.id, Date.now())
    ipHardCooldownUntil.set(camera.id, Date.now() + FROZEN_HARD_COOLDOWN_MS)
    await killOrphanFfmpegForCamera(camera)
    setTimeout(() => {
      ipHardCooldownUntil.delete(camera.id)
      void startMjpeg(camera).catch((e) => bridge?.log(`[vision] hard reset IP ${camera.name} falhou: ${e}`))
    }, FROZEN_HARD_COOLDOWN_MS)
    return
  }
  ipFrozenLightAttempts.set(camera.id, lightAttempts + 1)
  const redacted = camera.url ? camera.url.replace(/:\/\/[^@]+@/, '://***@') : camera.id
  if (lastSeen > 0) {
    bridge?.log(`[vision] IP ${camera.name} (${redacted}) sem frame há ${Math.round((now - lastSeen) / 1000)}s — reconectando...`)
  } else {
    bridge?.log(`[vision] IP ${camera.name} (${redacted}) sem frame inicial após ${Math.round(elapsedSinceStart / 1000)}s — reconectando...`)
  }
  stopMjpeg(camera.id)
  await new Promise((r) => setTimeout(r, 1500))
  void startMjpeg(camera).catch((e) => bridge?.log(`[vision] reconnect IP ${camera.name} falhou: ${e}`))
}

// Re-acquire a selected webcam's host stream when it stopped delivering
// frames (e.g. after an unplug/replug), but at most once per
// WEB_RECONNECT_MIN_MS. A healthy camera that IS producing frames is never
// touched — this is what keeps it from blinking/toggling.
const webcamLastOnlineCheck = new Map<string, number>() // deviceId -> ts
async function reconnectWebcamIfStale(camera: CameraEntry): Promise<void> {
  if (!camera || camera.source !== 'webcam' || !camera.deviceId) return
  const deviceId = camera.deviceId
  // Rate-limit a checagem: no máximo 1x/5s por câmera (mesmo ritmo do
  // syncWebcamWatches). Antes era 3s — com o GET /frame de fallback (que
  // re-encoda o JPEG em base64 no thread único do node-core) rodando a cada
  // 3s para a webcam sem stream, o node-core sofria micro-pausas periódicas
  // que travavam os 3 vídeos juntos a cada ~3 segundos.
  const lastCheck = webcamLastOnlineCheck.get(deviceId) || 0
  if (Date.now() - lastCheck < 5000) return
  webcamLastOnlineCheck.set(deviceId, Date.now())

  // 1) Frescura via stream em memória (sem rede) — o caso saudável.
  if (isWebcamStreamFresh(camera)) {
    webcamLastSeen.set(deviceId, Date.now())
    return
  }

  // 2) Stream do worker morto/atrasado, mas o GET confirma que o HOST está
  //    entregando frames (a hidden window posta a ~24fps): o dispositivo está
  //    saudável — apenas re-assina o stream do worker. ZERO impacto no MF:
  //    não faz stop/start do watch (que fecharia e reabriria a captura).
  if (await isWebcamOnline(camera)) {
    webcamLastSeen.set(deviceId, Date.now())
    if (!webcamStreams.has(camera.id)) {
      void startWebcamStream(camera).catch(() => { })
    }
    return
  }

  // 3) Nenhum frame visto há muito tempo (staleness REAL, não lentidão
  //    transitória) + backoff longo. Re-acquire via start-watch idempotente do
  //    host — ele reabre sozinho se o stream morreu. NUNCA stop+start aqui:
  //    o stop forçaria fechar o MF e reabrir, que é o que gera
  //    "Failed to reserve output capture buffer" e o stutter do preview.
  const sub = webcamStreams.get(camera.id)
  const lastSeen = Math.max(sub?.latestTs || 0, webcamLastSeen.get(deviceId) || 0)
  if (Date.now() - lastSeen < WEB_RECONNECT_STALE_MS) return
  const lastTry = webcamLastReconnectTs.get(deviceId) || 0
  if (Date.now() - lastTry < WEB_RECONNECT_MIN_MS) return
  webcamLastReconnectTs.set(deviceId, Date.now())
  await ensureWebcamWatch(camera.id, 30, true)
}

async function ensureWebcamWatch(cameraId: string, fps = 30, force = false): Promise<void> {
  const camera = findCamera(cameraId)
  if (!camera || camera.source !== 'webcam' || !camera.deviceId) return
  // `force` lets syncWebcamWatches re-issue start-watch even when we already
  // asked the host before. The host start-watch is idempotent for a live
  // stream (just resets the pump timer) and re-acquires if the stream died
  // (e.g. device unplugged/replugged). Without this, a dead watch is never
  // restarted because the `webcamWatches` set still lists the camera.
  if (webcamWatches.has(cameraId) && !force) return
  try {
    // Bounded: o bridge da câmera no host tem timeout interno de 30s por
    // operação (getUserMedia pode travar no Windows/MF). Esperar isso aqui
    // bloqueia toolListCameras/get_status — e o modal "Adicionar" da página
    // fica preso em "Adicionando" por 30-60s. O start-watch é idempotente no
    // host e re-issued pelos retries do syncWebcamWatches (5s), então falhar
    // rápido aqui não perde nada: a câmera é recuperada no próximo ciclo.
    await timedHostFetch(
      '/media/camera/start-watch',
      {
        method: 'POST',
        body: JSON.stringify({ deviceId: camera.deviceId, fps })
      },
      START_WATCH_TIMEOUT_MS,
      'start-watch'
    )
    webcamWatches.add(cameraId)
  } catch {
    // device busy / bridge lento — retried by syncWebcamWatches
  }
  // Subscribe to the host stream so ticks read the latest frame from memory
  // instead of a per-tick GET + base64 re-encode in node-core.
  void startWebcamStream(camera).catch(() => { })
}

// A USB webcam replug can change its deviceId while keeping the same label.
// Remap a selected/monitored `webcam:<oldId>` to the new `webcam:<newId>` when
// exactly one selected webcam went missing and exactly one unselected webcam
// appeared — the "replugged the same camera" case. Ambiguous cases are skipped.
async function remapRepluggedWebcamIds(): Promise<void> {
  const config = await loadConfig()
  const selected = (config.selectedCameras || []).filter((id) => id.startsWith('webcam:'))
  const missing = selected.filter((id) => !webcamCache.some((c) => c.id === id))
  const unselectedNew = webcamCache.filter((c) => c.source === 'webcam' && !selected.includes(c.id))
  if (missing.length !== 1 || unselectedNew.length !== 1) return
  const newId = unselectedNew[0].id
  if (!missing[0] || newId === missing[0]) return
  const oldId = missing[0]
  // Escrita serializada + invalidação do cache: sem isto, o loadConfig de 2s
  // continuava devolvendo o config antigo (seleção remapeada não refletida).
  await updateConfig((cfg) => {
    cfg.selectedCameras = (cfg.selectedCameras || []).map((id) => (id === oldId ? newId : id))
  })
  for (const m of monitors.values()) {
    if (m.config.cameraId === oldId) m.config.cameraId = newId
  }
  saveMonitorsSafe()
}

/**
 * Reconcilia IDs órfãos de câmeras IP em selectedCameras. Quando o IP da câmera
 * muda por DHCP no roteador ou a câmera é recadastrada com nova URL, o ID antigo
 * em selectedCameras ficava apontando para o IP morto, impedindo o stream em
 * segundo plano (restoreMonitors/sweepMjpegStreams) e travando a interface.
 */
async function remapOrphanIpCameraIds(): Promise<void> {
  const config = await loadConfig()
  const selected = (config.selectedCameras || []).filter((id) => id.startsWith('ip:'))
  const missing = selected.filter((id) => !ipCameras.some((c) => c.id === id))
  if (missing.length === 0) return

  const unselectedNew = ipCameras.filter((c) => !selected.includes(c.id))

  const remapId = async (oldId: string, newId: string) => {
    bridge?.log(`[vision] Reconciliando câmera IP órfã em selectedCameras: ${oldId} -> ${newId}`)
    await updateConfig((cfg) => {
      cfg.selectedCameras = (cfg.selectedCameras || []).map((id) => (id === oldId ? newId : id))
      cfg.pausedCameras = (cfg.pausedCameras || []).map((id) => (id === oldId ? newId : id))
      if (cfg.detectionZones && cfg.detectionZones[oldId]) {
        cfg.detectionZones[newId] = cfg.detectionZones[oldId]
        delete cfg.detectionZones[oldId]
      }
      if (cfg.showBoxes && oldId in cfg.showBoxes) {
        cfg.showBoxes[newId] = cfg.showBoxes[oldId]
        delete cfg.showBoxes[oldId]
      }
      if (cfg.showZones && oldId in cfg.showZones) {
        cfg.showZones[newId] = cfg.showZones[oldId]
        delete cfg.showZones[oldId]
      }
    })
    for (const m of monitors.values()) {
      if (m.config.cameraId === oldId) m.config.cameraId = newId
    }
    saveMonitorsSafe()
  }

  // Caso 1: Exatamente 1 câmera IP selecionada sumiu e há exatamente 1 câmera IP cadastrada não-selecionada
  if (missing.length === 1 && unselectedNew.length === 1) {
    const oldId = missing[0]
    const newId = unselectedNew[0].id
    if (oldId && newId && oldId !== newId) {
      await remapId(oldId, newId)
    }
    return
  }

  // Caso 2: Se houver mais de uma, casa por URN ou MAC
  for (const oldId of missing) {
    const candidate = unselectedNew.find((c) => {
      if (c.urn && oldId.includes(c.urn)) return true
      if (c.macAddress && oldId.includes(c.macAddress)) return true
      return false
    })
    if (candidate) {
      await remapId(oldId, candidate.id)
    }
  }
}

export function shouldKeepWebcamWatch(
  cameraId: string,
  wanted: Set<string> | Iterable<string>,
  selectedCameras?: string[] | Set<string> | null,
  pausedCameras?: string[] | Set<string> | null
): boolean {
  const wantedSet = wanted instanceof Set ? wanted : new Set(wanted)
  if (wantedSet.has(cameraId)) return true
  const selected = selectedCameras instanceof Set ? selectedCameras : new Set(selectedCameras || [])
  if (!selected.has(cameraId)) return false
  const paused = pausedCameras instanceof Set ? pausedCameras : new Set(pausedCameras || [])
  return !paused.has(cameraId)
}

// Keep host watches alive for webcams that are being actively monitored,
// so background detection stays on even after the Vision page closes.
// A selected but unmonitored webcam is a live preview: its watch starts on
// demand (warm_webcam/get_frame) and must survive the periodic sync,
// otherwise the card freezes seconds after activation. Preview watches are
// never auto-started here, so boot stays dark until the user opens the page.
async function syncWebcamWatches(): Promise<void> {
  const wanted = new Set<string>()
  for (const m of monitors.values()) {
    // Paused monitors do not keep the webcam alive by themselves.
    if (!m.config.paused && m.config.cameraId.startsWith('webcam:')) wanted.add(m.config.cameraId)
  }
  for (const auto of autoMonitorsCache) {
    if (!auto.config.paused && auto.config.cameraId.startsWith('webcam:')) wanted.add(auto.config.cameraId)
  }

  let selectedCameras: string[] = []
  let pausedCameras: string[] = []
  try {
    const cfg = await loadConfig()
    selectedCameras = cfg.selectedCameras || []
    pausedCameras = cfg.pausedCameras || []
  } catch {
    // Config unreadable: fall back to monitor-only behavior.
  }

  // Se não há nenhum monitor ativo e nenhum watch aberto, não faz nada (evita ligar câmera no boot)
  if (wanted.size === 0 && webcamWatches.size === 0) {
    return
  }

  if (wanted.size > 0 && !webcamEnumeratedOnce) {
    await withTimeout(refreshWebcams(), 3000, 'watch sync refresh').catch(() => { })
  }
  await remapRepluggedWebcamIds().catch(() => { })

  if (webcamCache.length > 0 || wanted.size === 0) {
    for (const id of [...webcamWatches]) {
      if (shouldKeepWebcamWatch(id, wanted, selectedCameras, pausedCameras)) continue
      await stopWebcamWatchById(id)
    }
  }
  for (const id of wanted) {
    const cam = findCamera(id)
    if (!cam || cam.source !== 'webcam' || reloadingCameras.has(id)) continue
    if (!webcamWatches.has(id)) {
      await ensureWebcamWatch(id)
    }
    await reconnectWebcamIfStale(cam)
  }
}

async function toolListCameras(args?: { all?: boolean; includeDiscovered?: boolean }): Promise<unknown> {
  // Enumeração SEM bloquear o comando. Com cache existente (ou já enumerado no
  // boot, inclusive em PCs sem webcam USB), refresca em background e devolve o
  // cache atual; apenas na primeira chamada absoluta espera no máximo 3s.
  if (!webcamEnumeratedOnce) {
    await withTimeout(refreshWebcams(), 3000, 'camera list refresh').catch(() => { })
  } else {
    void refreshWebcams().catch(() => { })
  }
  await syncIpCameras().catch(() => { })
  await remapOrphanIpCameraIds().catch(() => { })
  // NÃO inicia stream de todas as câmeras IP aqui (vazava streams sem
  // consumidor): o stream sobe sob demanda (get_frame/capture_snapshot), para
  // câmeras com monitor ativo, ou para câmeras selecionadas — e o sweep de
  // TTL encerra streams ociosos. A página inicia o stream do card via get_frame.
  // Fire-and-forget de propósito: o start-watch da webcam no host pode
  // demorar (bridge 30s no pior caso) e NENHUM comando de status/lista deve
  // bloquear nisso — a página aguarda list_cameras dentro do fluxo de
  // "Adicionar câmera" (modal preso em "Adicionando") e no poll de 5s. O
  // watch é estabelecido em segundo plano e o sync (intervalo de 5s) +
  // reconnect re-tentam até a câmera subir; o status "Conectado" aparece no
  // próximo poll assim que o frame fluir.
  void syncWebcamWatches().catch(() => { })

  const configured = await getConfiguredCameras()
  const camerasToReturn = args?.all || args?.includeDiscovered
    ? [...webcamCache, ...ipCameras]
    : configured

  const statusStart = Date.now()
  const status = await getStatusData()
  const statusMs = Date.now() - statusStart
  if (statusMs > 1000) bridge?.log(`[vision] list_cameras: getStatusData took ${statusMs}ms (${camerasToReturn.length} cams)`)
  const config = await loadConfig()
  const selectedSet = new Set(config.selectedCameras || [])
  return {
    ok: true,
    cameras: camerasToReturn.map((c) => ({
      id: c.id,
      name: c.name,
      source: c.source,
      online: status[c.id]?.online ?? false,
      monitors: status[c.id]?.monitors ?? 0,
      connecting: status[c.id]?.connecting ?? false,
      lastError: redactLogText(status[c.id]?.lastError || ''),
      selected: selectedSet.has(c.id)
    })),
    availableWebcams: webcamCache.map((c) => ({
      id: c.id,
      name: c.name,
      source: c.source,
      deviceId: c.deviceId,
      selected: selectedSet.has(c.id)
    })),
    selectedCameras: config.selectedCameras || [],
    pausedCameras: config.pausedCameras || []
  }
}

async function toolCaptureSnapshot(args: { cameraId?: string; camera?: string; name?: string }): Promise<unknown> {
  const config = await loadConfig()
  const selectedList = config.selectedCameras || []

  let cameraId = args.cameraId || args.camera || args.name
  if (!cameraId) {
    if (selectedList.length === 1) {
      cameraId = selectedList[0]
    }
  }

  if (!cameraId) {
    if (selectedList.length === 0) {
      return {
        ok: false,
        error: 'Nenhuma câmera está selecionada/ativa no painel da MomAI Vision. Peça ao usuário para abrir o painel da visão e ativar a câmera desejada (botão +).'
      }
    }
    return { ok: false, error: 'no camera specified' }
  }

  await refreshWebcams()
  const camera = findCamera(cameraId)
  if (!camera) return { ok: false, error: `unknown camera: ${cameraId}` }

  if (!selectedList.includes(camera.id)) {
    return {
      ok: false,
      error: `A câmera "${camera.name}" (id: ${camera.id}) não foi selecionada pelo usuário no painel da MomAI Vision. Peça ao usuário para ativá-la no painel (botão +) antes de tirar um print.`
    }
  }

  if (camera.source === 'webcam' && camera.deviceId) {
    await ensureWebcamWatch(camera.id)
  }
  if (camera.source === 'ip') {
    await startMjpeg(camera)
  }
  // Give the source a moment to produce a frame. RTSP needs longer: even a
  // healthy camera takes seconds for spawn + handshake + probe + keyframe.
  const maxFrameTries = camera.source === 'ip' ? 20 : 10
  let frame: { jpegBase64: string } | null = null
  for (let i = 0; i < maxFrameTries; i++) {
    frame = await getCameraFrame(camera)
    if (frame) break
    await new Promise((r) => setTimeout(r, 300))
  }
  if (!frame) return { ok: false, error: 'no frame available' }
  const snapshot = await saveSnapshot(frame.jpegBase64, { cameraId: camera.id })
  // Capture only saves to the gallery. Showing the frame is a separate tool
  // (`show_snapshot`): a capture must not emit a card or end the turn, so the
  // model keeps its reply flowing after the photo is taken.
  return {
    ok: true,
    snapshotId: snapshot.id,
    cameraId: camera.id,
    cameraName: camera.name,
    ts: snapshot.ts,
    instruction: JSON.stringify({
      ok: true,
      snapshotId: snapshot.id,
      cameraId: camera.id,
      cameraName: camera.name,
      ts: snapshot.ts,
      next: 'Call show_snapshot with this snapshotId only if the user asked to see the capture.'
    })
  }
}

interface ShowSnapshotArgs {
  snapshotId?: string
  cameraId?: string
  description?: string
}

async function toolShowSnapshot(args: ShowSnapshotArgs): Promise<unknown> {
  const rawCamera = args.cameraId
  let cameraId = rawCamera
  if (rawCamera) {
    // cameraId accepts a name (same contract as the other camera tools). The
    // snapshot index stores the resolved id, never the display name.
    let camera = findCamera(rawCamera)
    if (!camera) {
      await refreshWebcams().catch(() => { })
      camera = findCamera(rawCamera)
    }
    if (camera) cameraId = camera.id
  }

  const index = await loadIndex()
  const target = resolveSnapshotForShow(index, { snapshotId: args.snapshotId, cameraId })
  if (!target) {
    return {
      ok: false,
      error: args.snapshotId
        ? `snapshot not found: ${args.snapshotId}`
        : rawCamera
          ? `no snapshots for camera: ${rawCamera}`
          : 'no snapshots available'
    }
  }

  const jpegBase64 = await readSnapshotFile(target.id)
  if (!jpegBase64) return { ok: false, error: `snapshot file not found: ${target.id}` }

  const cameraName = findCamera(target.cameraId)?.name || target.cameraId
  const description = (args.description || target.description || '').trim()
  const structuredResponse = buildSnapshotCard({
    snapshotId: target.id,
    cameraId: target.cameraId,
    cameraName,
    ts: target.ts,
    description,
    imageDataUri: toEmbeddedDataUri(jpegBase64)
  })

  return {
    ok: true,
    snapshotId: target.id,
    cameraId: target.cameraId,
    cameraName,
    ts: target.ts,
    // Keep the card payload out of the model context: the instruction is the
    // JSON result the model reads, while the card itself renders in the chat.
    instruction: JSON.stringify({
      ok: true,
      snapshotId: target.id,
      cameraId: target.cameraId,
      cameraName,
      ts: target.ts,
      displayed: true
    }),
    structuredResponse
  }
}

interface StartMonitoringArgs {
  cameraId?: string
  triggers: Trigger[]
  schedule?: { days?: number[]; start?: string; end?: string }
  cooldownSec?: number
  notify?: { native?: boolean; chat?: boolean }
  confirm?: boolean
  label?: string
  actions?: MonitorAction[]
}

interface UpdateMonitoringArgs {
  monitorId: string
  cameraId?: string
  triggers?: Trigger[]
  schedule?: { days?: number[]; start?: string; end?: string }
  cooldownSec?: number
  notify?: { native?: boolean; chat?: boolean }
  label?: string
  actions?: MonitorAction[]
}

async function toolStartMonitoring(
  args: StartMonitoringArgs & { camera?: string; name?: string; content?: string; query?: string; input?: string; prompt?: string }
): Promise<unknown> {
  const config = await loadConfig()
  const selectedList = config.selectedCameras || []

  await refreshWebcams()
  const configuredCameras = await getConfiguredCameras()
  const allCameras = configuredCameras.length > 0 ? configuredCameras : listCameras()
  const rawText = (args.content || args.query || args.input || args.prompt || '').trim()
  const rawArgs = args as unknown as Record<string, unknown>

  let targetId = args.cameraId?.trim() || args.camera?.trim() || args.name?.trim()

  if (!targetId && rawText) {
    for (const cam of allCameras) {
      if (selectedList.includes(cam.id)) {
        if (
          rawText.includes(cam.id) ||
          rawText.toLowerCase().includes(cam.name.toLowerCase()) ||
          (cam.source === 'webcam' && /usb2?\.?0?/i.test(rawText) && /usb2?\.?0?/i.test(cam.name))
        ) {
          targetId = cam.id
          break
        }
      }
    }
    if (!targetId) {
      for (const cam of allCameras) {
        if (
          rawText.includes(cam.id) ||
          rawText.toLowerCase().includes(cam.name.toLowerCase()) ||
          (cam.source === 'webcam' && /usb2?\.?0?/i.test(rawText) && /usb2?\.?0?/i.test(cam.name))
        ) {
          targetId = cam.id
          break
        }
      }
    }
  }

  if (!targetId) {
    if (selectedList.length === 0) {
      return {
        ok: false,
        error: 'Nenhuma câmera está selecionada no painel da MomAI Vision. Peça ao usuário para abrir a página da visão e selecionar a câmera desejada (botão +).'
      }
    }
    bridge?.log(
      `[vision] start_monitoring failed: no camera provided (args: ${JSON.stringify(args).slice(0, 300)})`
    )
    return { ok: false, error: 'Nenhuma câmera foi informada. Pergunte ao usuário em qual câmera ele deseja iniciar o monitoramento.' }
  }

  const camera = findCamera(targetId)
  if (!camera) {
    bridge?.log(`[vision] start_monitoring failed: unknown camera "${targetId}"`)
    const available = configuredCameras.map((c) => `"${c.name}" (id: ${c.id})`).join(', ')
    return { ok: false, error: `Câmera não encontrada: "${targetId}". Câmeras disponíveis: ${available || 'nenhuma'}` }
  }

  if (!selectedList.includes(camera.id)) {
    return {
      ok: false,
      error: `A câmera "${camera.name}" (id: ${camera.id}) não está selecionada pelo usuário no painel da MomAI Vision. Peça ao usuário para ativá-la no painel (botão +) antes de iniciar o monitoramento.`
    }
  }

  let triggers = args.triggers
  if ((!triggers || triggers.length === 0) && (rawArgs.detect || rawArgs.detection || rawArgs.trigger)) {
    const dt = String(rawArgs.detect || rawArgs.detection || rawArgs.trigger).toLowerCase()
    if (dt.includes('human') || dt.includes('pessoa') || dt.includes('presen')) {
      triggers = [{ type: 'presence', className: 'person', event: 'entered' }]
    } else if (dt.includes('moviment') || dt.includes('motion')) {
      triggers = [{ type: 'motion', sensitivity: 'med' }]
    } else {
      triggers = [{ type: 'object', className: normalizeClassName(dt) }]
    }
  }

  if (!Array.isArray(triggers) || triggers.length === 0) {
    if (rawText) {
      const textLower = rawText.toLowerCase()
      if (textLower.includes('humano') || textLower.includes('pessoa') || textLower.includes('presen')) {
        triggers = [{ type: 'presence', className: 'person', event: 'entered' }]
      } else if (textLower.includes('movimento')) {
        triggers = [{ type: 'motion', sensitivity: 'med' }]
      } else if (textLower.includes('ausên') || textLower.includes('ausen')) {
        triggers = [{ type: 'absence', className: 'person', event: 'entered' }]
      }
    }
    if (!Array.isArray(triggers) || triggers.length === 0) {
      bridge?.log(
        `[vision] start_monitoring: no triggers provided, defaulting to person-entered (args: ${JSON.stringify(args).slice(0, 300)})`
      )
      triggers = [{ type: 'presence', event: 'entered' }]
    }
  }
  const validTypes = ['motion', 'object', 'presence', 'absence']
  for (const trigger of triggers) {
    if (!validTypes.includes(trigger.type)) {
      bridge?.log(
        `[vision] start_monitoring invalid trigger type "${(trigger as { type: string }).type}" (args: ${JSON.stringify(args).slice(0, 300)})`
      )
      return { ok: false, error: `invalid trigger type: ${(trigger as { type: string }).type}` }
    }
    // Normalize PT synonyms to the English COCO label the detector emits.
    if (
      (trigger.type === 'object' || trigger.type === 'presence' || trigger.type === 'absence') &&
      trigger.className
    ) {
      trigger.className = normalizeClassName(trigger.className)
    }
  }

  const requestedCooldown =
    typeof args.cooldownSec === 'number'
      ? args.cooldownSec
      : typeof rawArgs.interval_seconds === 'number'
        ? Number(rawArgs.interval_seconds)
        : typeof rawArgs.cooldown_seconds === 'number'
          ? Number(rawArgs.cooldown_seconds)
          : typeof rawArgs.cooldown === 'number'
            ? Number(rawArgs.cooldown)
            : 300

  const plan = describePlan(camera, triggers) + await describeSendActionsSuffix(args.actions)
  // NOTE: no confirmation gate — the host has no requiresConfirmation flow,
  // so blocking here would silently fail to start monitoring. Monitoring
  // starts immediately; the plan is returned in the response text.

  const id = `mon-${Date.now()}`
  const monitorConfig: MonitorConfig = {
    id,
    cameraId: camera.id, // canonical id — args.cameraId may be a name/label
    cameraName: camera.name,
    triggers,
    schedule: args.schedule,
    cooldownSec: Math.min(Math.max(requestedCooldown, 10), 3600),
    label: args.label,
    actions: Array.isArray(args.actions) ? args.actions : undefined,
    createdAt: Date.now()
  }
  monitors.set(id, { config: monitorConfig, state: createMonitorState() })
  await saveMonitors()
  notifyMonitorsChanged()

  if (camera.source === 'webcam') await ensureWebcamWatch(camera.id)
  if (camera.source === 'ip') await startMjpeg(camera)
  ensureCameraTicker(camera.id)

  bridge?.log(`[vision] monitoring started: ${id} on ${redactCameraUrl(camera.id)}`)
  return { ok: true, monitorId: id, plan }
}

async function toolUpdateMonitoring(args: UpdateMonitoringArgs): Promise<unknown> {
  if (!args.monitorId) {
    return { ok: false, error: 'monitorId required' }
  }

  // Tratamento especial para automações do Hub (auto-*)
  if (args.monitorId.startsWith('auto-')) {
    const autoId = args.monitorId.replace('auto-', '')
    try {
      const res = await timedHostFetch('/automations', {}, 10000, 'automations list')
      if (!res.ok) {
        return { ok: false, error: `Falha ao buscar automações (HTTP ${res.status}).` }
      }
      const list = await res.json()
      if (!Array.isArray(list)) {
        return { ok: false, error: 'Lista de automações inválida.' }
      }
      const auto = list.find((a: any) => a && (a.id === autoId || a.automationId === autoId))
      if (!auto) {
        return { ok: false, error: `Automação ${autoId} não encontrada no Automation Hub.` }
      }

      // 1. Atualizar Câmera se fornecida
      if (args.cameraId && args.cameraId.trim()) {
        await syncIpCameras()
        const targetCamId = args.cameraId.trim()
        let cam = findCamera(targetCamId)
        if (!cam && !webcamEnumeratedOnce) {
          await withTimeout(refreshWebcams(), 3000, 'update monitoring refresh').catch(() => { })
          cam = findCamera(targetCamId)
        }
        const camName = cam ? cam.name : targetCamId

        if (cam) {
          const config = await loadConfig()
          const selectedList = config.selectedCameras || []
          if (!selectedList.includes(cam.id)) {
            await updateConfig((cfg) => {
              cfg.selectedCameras = [...(cfg.selectedCameras || []), cam.id]
            })
          }
        }

        if (!auto.trigger) auto.trigger = {}
        if (!auto.trigger.trigger_config) auto.trigger.trigger_config = {}
        if (!auto.trigger.params) auto.trigger.params = {}

        auto.trigger.camera = camName
        auto.trigger.trigger_config.camera = camName
        auto.trigger.trigger_config.cameraId = targetCamId
        auto.trigger.trigger_config.cameraName = camName
        auto.trigger.params.camera = camName
        auto.trigger.params.cameraId = targetCamId
        auto.trigger.params.cameraName = camName

        if (Array.isArray(auto.global_conditions)) {
          for (const cond of auto.global_conditions) {
            if (cond.field?.toLowerCase().includes('camera') || cond.field?.toLowerCase().includes('câmera')) {
              cond.value = camName
            }
          }
        }
      }

      // 2. Atualizar Label / Nome
      if (args.label !== undefined) {
        const cleanName = args.label.replace(/^⚡\s*/, '').trim()
        if (cleanName) {
          auto.name = cleanName
        }
      }

      // 2.1 Atualizar Cooldown / Policy
      if (args.cooldownSec !== undefined) {
        if (!auto.policy || typeof auto.policy !== 'object') {
          auto.policy = {}
        }
        delete auto.policy.cooldownMinutes
        auto.policy.cooldownSeconds = Math.max(1, Number(args.cooldownSec) || 60)
      }

      // 3. Atualizar Triggers (objeto / movimento / presença)
      if (Array.isArray(args.triggers) && args.triggers.length > 0) {
        const trig = args.triggers[0]
        if (!auto.trigger) auto.trigger = {}
        if (!auto.trigger.trigger_config) auto.trigger.trigger_config = {}
        if (!auto.trigger.params) auto.trigger.params = {}

        if (trig.type === 'motion') {
          auto.trigger.type = 'momai-vision.vision_alert'
          auto.trigger.trigger_config.triggeredBy = 'motion'
          auto.trigger.params.triggeredBy = 'motion'
        } else if ('className' in trig && trig.className) {
          const normClass = normalizeClassName(trig.className)
          auto.trigger.type = 'momai-vision.vision_alert'
          auto.trigger.trigger_config.className = normClass
          auto.trigger.params.className = normClass
          if (trig.type === 'presence' || trig.type === 'absence') {
            auto.trigger.trigger_config.triggeredBy = trig.type
            auto.trigger.params.triggeredBy = trig.type
          } else {
            auto.trigger.trigger_config.triggeredBy = 'object'
            auto.trigger.params.triggeredBy = 'object'
          }
        }
      }

      // 4. Salvar no Automation Hub
      const saveRes = await timedHostFetch('/automations', {
        method: 'POST',
        body: JSON.stringify(auto)
      }, 10000, 'automation save')
      if (!saveRes.ok) {
        const errData = await saveRes.json().catch(() => ({}))
        return { ok: false, error: errData.detail || `Falha ao salvar automação (HTTP ${saveRes.status}).` }
      }

      lastAutomationSyncTs = 0
      await syncAutomationMonitors().catch(() => [])
      notifyMonitorsChanged()
      bridge?.log(`[vision] updated automation monitoring: ${args.monitorId}`)
      return { ok: true, monitorId: args.monitorId }
    } catch (err) {
      bridge?.log(`[vision] update_monitoring error for automation ${args.monitorId}: ${err instanceof Error ? err.message : String(err)}`)
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  const entry = monitors.get(args.monitorId)
  if (!entry) {
    return { ok: false, error: `monitorId not found: ${args.monitorId}` }
  }

  const oldCameraId = entry.config.cameraId
  let camera = findCamera(oldCameraId)

  if (args.cameraId && args.cameraId.trim()) {
    await refreshWebcams()
    const newCamera = findCamera(args.cameraId.trim())
    if (!newCamera) {
      return { ok: false, error: `unknown camera: ${args.cameraId}` }
    }
    const config = await loadConfig()
    const selectedList = config.selectedCameras || []
    if (!selectedList.includes(newCamera.id)) {
      await updateConfig((cfg) => {
        cfg.selectedCameras = [...(cfg.selectedCameras || []), newCamera.id]
      })
    }
    camera = newCamera
    entry.config.cameraId = newCamera.id
    entry.config.cameraName = newCamera.name
  }

  if (Array.isArray(args.triggers) && args.triggers.length > 0) {
    const validTypes = ['motion', 'object', 'presence', 'absence']
    for (const trigger of args.triggers) {
      if (!validTypes.includes(trigger.type)) {
        return { ok: false, error: `invalid trigger type: ${(trigger as { type: string }).type}` }
      }
      if (
        (trigger.type === 'object' || trigger.type === 'presence' || trigger.type === 'absence') &&
        trigger.className
      ) {
        trigger.className = normalizeClassName(trigger.className)
      }
    }
    entry.config.triggers = args.triggers
  }

  if (args.schedule !== undefined) {
    entry.config.schedule = args.schedule
  }

  if (args.cooldownSec !== undefined) {
    entry.config.cooldownSec = Math.min(Math.max(args.cooldownSec, 10), 3600)
  }

  if (args.label !== undefined) {
    entry.config.label = args.label
  }

  if (Array.isArray(args.actions)) {
    entry.config.actions = args.actions
  }

  await saveMonitors()
  notifyMonitorsChanged()

  if (oldCameraId !== entry.config.cameraId) {
    stopCameraTickerIfIdle(oldCameraId)
  }
  // A paused monitor must not (re)activate camera resources when edited.
  if (camera && !entry.config.paused) {
    if (camera.source === 'webcam') await ensureWebcamWatch(camera.id)
    if (camera.source === 'ip') await startMjpeg(camera)
    ensureCameraTicker(camera.id)
  }

  const plan =
    (camera ? describePlan(camera, entry.config.triggers) : 'Monitor atualizado.') +
    (await describeSendActionsSuffix(entry.config.actions))
  bridge?.log(`[vision] monitoring updated: ${args.monitorId}`)

  return { ok: true, monitorId: args.monitorId, plan, config: entry.config }
}

/**
 * Pausa monitoramento(s) sem excluir: interrompe a execução, mas mantém os
 * dados/configurações salvos para gerenciar depois (retomar ou excluir).
 */
async function toolPauseMonitoring(args: { monitorId?: string; all?: boolean }): Promise<unknown> {
  if (args.monitorId?.startsWith('auto-')) {
    const autoId = args.monitorId.replace('auto-', '')
    const targetAuto = autoMonitorsCache.find((m) => m.config.id === args.monitorId)
    const camId = targetAuto?.config.cameraId
    try {
      const res = await timedHostFetch(`/automations/${autoId}/toggle`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: false })
      }, 10000, 'pause automation')
      if (!res.ok) {
        bridge?.log(`[vision] pause_monitoring: toggle failed for automation ${autoId} (HTTP ${res.status})`)
        return { ok: false, error: `Falha ao pausar a automação (HTTP ${res.status}).` }
      }
    } catch (err) {
      bridge?.log(`[vision] pause_monitoring: toggle error for automation ${autoId}: ${err instanceof Error ? err.message : String(err)}`)
      return { ok: false, error: 'Falha ao pausar a automação. Backend inacessível.' }
    }
    // Marca como pausado no cache imediatamente: a UI exibe o card na seção de pausados
    if (targetAuto) {
      targetAuto.config.paused = true
    }
    if (camId) {
      stopCameraTickerIfIdle(camId)
    }
    if (lastOverlayMonitorId === args.monitorId) {
      bridge?.sendEvent('close_overlay', {})
      lastOverlayMonitorId = null
    }
    notifyMonitorsChanged()
    return { ok: true }
  }
  const ids = args.all ? [...monitors.keys()] : args.monitorId ? [args.monitorId] : []
  if (ids.length === 0) return { ok: false, error: 'monitorId required (or all: true)' }
  for (const id of ids) {
    const entry = monitors.get(id)
    if (!entry) continue
    entry.config.paused = true
    stopCameraTickerIfIdle(entry.config.cameraId)
    if (lastOverlayMonitorId === id) {
      bridge?.sendEvent('close_overlay', {})
      lastOverlayMonitorId = null
    }
  }
  await saveMonitors()
  notifyMonitorsChanged()
  return { ok: true, paused: ids }
}

/**
 * Retoma monitoramento(s) pausado(s), reativando a execução e os recursos
 * de câmera necessários.
 */
async function toolResumeMonitoring(args: { monitorId?: string; all?: boolean }): Promise<unknown> {
  if (args.monitorId?.startsWith('auto-')) {
    const autoId = args.monitorId.replace('auto-', '')
    const targetAuto = autoMonitorsCache.find((m) => m.config.id === args.monitorId)
    const camId = targetAuto?.config.cameraId
    try {
      const res = await timedHostFetch(`/automations/${autoId}/toggle`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: true })
      }, 10000, 'resume automation')
      if (!res.ok) {
        bridge?.log(`[vision] resume_monitoring: toggle failed for automation ${autoId} (HTTP ${res.status})`)
        return { ok: false, error: `Falha ao retomar a automação (HTTP ${res.status}).` }
      }
    } catch (err) {
      bridge?.log(`[vision] resume_monitoring: toggle error for automation ${autoId}: ${err instanceof Error ? err.message : String(err)}`)
      return { ok: false, error: 'Falha ao retomar a automação. Backend inacessível.' }
    }
    if (targetAuto) {
      targetAuto.config.paused = false
      if (camId) {
        const cam = findCamera(camId)
        if (cam) {
          if (cam.source === 'webcam') await ensureWebcamWatch(cam.id)
          if (cam.source === 'ip') await startMjpeg(cam)
          ensureCameraTicker(cam.id)
        }
      }
    }
    // Força o próximo sync a rodar já no próximo tick, reativando o monitor o
    // quanto antes (o rate-limit do cache é de 3s).
    lastAutomationSyncTs = 0
    notifyMonitorsChanged()
    return { ok: true }
  }
  const ids = args.all ? [...monitors.keys()] : args.monitorId ? [args.monitorId] : []
  if (ids.length === 0) return { ok: false, error: 'monitorId required (or all: true)' }
  for (const id of ids) {
    const entry = monitors.get(id)
    if (!entry) continue
    entry.config.paused = false
    const camera = findCamera(entry.config.cameraId)
    if (camera) {
      if (camera.source === 'webcam') await ensureWebcamWatch(camera.id)
      if (camera.source === 'ip') await startMjpeg(camera)
      ensureCameraTicker(camera.id)
    }
  }
  await saveMonitors()
  notifyMonitorsChanged()
  return { ok: true, resumed: ids }
}

/** Exclui monitoramento(s) definitivamente, removendo dados e configurações. */
async function toolStopMonitoring(args: { monitorId?: string; all?: boolean }): Promise<unknown> {
  if (args.monitorId?.startsWith('auto-')) {
    const autoId = args.monitorId.replace('auto-', '')
    const targetAuto = autoMonitorsCache.find((m) => m.config.id === args.monitorId)
    const camId = targetAuto?.config.cameraId
    try {
      const res = await timedHostFetch(`/automations/${autoId}`, { method: 'DELETE' }, 10000, 'delete automation')
      if (!res.ok) {
        bridge?.log(`[vision] stop_monitoring: delete failed for automation ${autoId} (HTTP ${res.status})`)
        return { ok: false, error: `Falha ao excluir a automação (HTTP ${res.status}).` }
      }
    } catch (err) {
      bridge?.log(`[vision] stop_monitoring: delete error for automation ${autoId}: ${err instanceof Error ? err.message : String(err)}`)
      return { ok: false, error: 'Falha ao excluir a automação. Backend inacessível.' }
    }
    autoMonitorsCache = autoMonitorsCache.filter((m) => m.config.id !== args.monitorId)
    if (camId) {
      stopCameraTickerIfIdle(camId)
    }
    if (lastOverlayMonitorId === args.monitorId) {
      bridge?.sendEvent('close_overlay', {})
      lastOverlayMonitorId = null
    }
    notifyMonitorsChanged()
    return { ok: true }
  }
  if (args.all) {
    const autoEntries = [...autoMonitorsCache]
    for (const autoEntry of autoEntries) {
      const autoId = autoEntry.config.id.replace('auto-', '')
      try {
        await timedHostFetch(`/automations/${autoId}`, { method: 'DELETE' }, 10000, 'delete automation')
      } catch { }
      if (lastOverlayMonitorId === autoEntry.config.id) {
        bridge?.sendEvent('close_overlay', {})
        lastOverlayMonitorId = null
      }
    }
    autoMonitorsCache = []
  }
  const ids = args.all ? [...monitors.keys()] : args.monitorId ? [args.monitorId] : []
  if (ids.length === 0 && !args.all) return { ok: false, error: 'monitorId required (or all: true)' }
  for (const id of ids) {
    const entry = monitors.get(id)
    if (!entry) continue
    monitors.delete(id)
    stopCameraTickerIfIdle(entry.config.cameraId)
    if (lastOverlayMonitorId === id) {
      bridge?.sendEvent('close_overlay', {})
      lastOverlayMonitorId = null
    }
  }
  if (args.all) {
    for (const cam of listCameras()) {
      stopCameraTickerIfIdle(cam.id)
    }
  }
  await saveMonitors()
  notifyMonitorsChanged()
  return { ok: true, stopped: ids }
}

async function getStatusData(): Promise<
  Record<string, { online: boolean; monitors: number; since?: number; connecting?: boolean; lastError?: string; metrics?: Record<string, number> }>
> {
  const status: Record<string, { online: boolean; monitors: number; since?: number; connecting?: boolean; lastError?: string; metrics?: Record<string, number> }> = {}
  const byCamera = new Map<string, ActiveMonitor[]>()
  for (const m of monitors.values()) {
    if (m.config.paused) continue
    const list = byCamera.get(m.config.cameraId) || []
    list.push(m)
    byCamera.set(m.config.cameraId, list)
  }
  const configured = await getConfiguredCameras()
  await Promise.all(
    configured.map(async (camera) => {
      const active = byCamera.get(camera.id) || []
      const online =
        camera.source === 'webcam'
          ? reloadingCameras.has(camera.id) || isWebcamStreamFresh(camera) || await isWebcamOnline(camera)
          : isIpStreamFresh(camera)
      // IP extras: while offline but FFmpeg is running the camera is still
      // connecting (not dead); lastError tells why it never connected
      // ('auth' = wrong user/password, ffmpeg stderr hint, '' = trying).
      const connecting =
        camera.source === 'ip' && !online && (mjpegStreams.has(camera.id) || rtspSessions.has(camera.id))
      const lastError =
        camera.source === 'ip' ? redactLogText(ipConnectState.get(camera.id)?.lastError || '') : ''
      status[camera.id] = {
        online,
        monitors: active.length,
        since: active[0]?.config.createdAt,
        connecting,
        lastError,
        metrics: summaryMetrics(camera.id)
      }
    })
  )
  return status
}

async function fetchHostActiveTriggers(includeDisabled = true): Promise<any[]> {
  // Usa o mesmo padrão de hostFetch do worker: base MOMAI_API_URL + token
  // MOMAI_SESSION_TOKEN + header x-extension-id. Antes era um fetch puro sem
  // Authorization (o node-core rejeitava sem sessão) e, sem env, varria
  // portas fixas 8050/8100/8000/8200 — o fallback agora é 8050 (node-core).
  try {
    const res = await timedHostFetch(
      `/automations/active-triggers?provider=${encodeURIComponent(SKILL_ID)}${includeDisabled ? '&include_disabled=true' : ''}`,
      {},
      2500,
      'active-triggers'
    )
    if (res.ok) {
      const data = await res.json()
      if (Array.isArray(data)) return data
    }
  } catch {
    // Backend inacessível / timeout: lista vazia (sem monitores de automação).
  }
  return []
}

async function toolGetStatus(): Promise<unknown> {
  const status = await getStatusData()
  let autoMonitors: any[] = []
  try {
    const activeTriggers = await fetchHostActiveTriggers()
    if (Array.isArray(activeTriggers)) {
      autoMonitors = activeTriggers.map((auto) => {
        const trig = auto.trigger || {}
        const camCond = (auto.global_conditions || []).find((c: any) => c.field?.toLowerCase().includes('camera'))
        const rawCam = trig.trigger_config?.camera || trig.trigger_config?.cameraName || trig.trigger_config?.cameraId || trig.params?.camera || trig.params?.cameraName || trig.params?.cameraId || trig.camera || trig.cameraName || trig.cameraId || camCond?.value || ''
        const allCams = [...webcamCache, ...ipCameras]
        const cam = rawCam
          ? allCams.find(
            (c) =>
              c.id === rawCam ||
              c.name === rawCam ||
              (rawCam.length >= 3 &&
                (c.id.toLowerCase().includes(rawCam.toLowerCase()) ||
                  c.name.toLowerCase().includes(rawCam.toLowerCase())))
          )
          : null
        const camId = cam ? cam.id : (rawCam || allCams[0]?.id || 'webcam:0')
        const camName = cam ? cam.name : (rawCam || camId)
        const labelName = auto.automationName || 'Automação Hub'

        // Ativa o ticker/watch da câmera se a câmera estiver disponível e não pausada
        if (cam && auto.enabled && !isCameraPausedById(cam.id)) {
          if (cam.source === 'webcam') void ensureWebcamWatch(cam.id).catch(() => { })
          if (cam.source === 'ip') void startMjpeg(cam).catch(() => { })
          ensureCameraTicker(cam.id)
        }

        const timing = automationTimingToMonitor(auto.policy, auto.global_conditions)

        return {
          id: `auto-${auto.automationId}`,
          cameraId: camId,
          cameraName: camName,
          triggers: [{ type: trig.id || trig.type || 'vision:detection' }],
          cooldownSec: timing.cooldownSec ?? 300,
          label: `⚡ ${labelName}`,
          createdAt: Date.now(),
          paused: !auto.enabled,
          isAutomation: true,
          actions: auto.actions || []
        }
      })
    }
  } catch (err) {
    bridge?.log(`[vision] failed to fetch active automation triggers: ${err}`)
  }

  const localMonitors = [...monitors.values()].map((m) => m.config)
  const combined = [...localMonitors]
  const existingIds = new Set(localMonitors.map((m) => m.id))
  for (const am of autoMonitors) {
    if (!existingIds.has(am.id)) {
      combined.push(am)
    }
  }

  const cfg = await loadConfig()
  return {
    ok: true,
    monitors: combined,
    cameras: status,
    pausedCameras: cfg.pausedCameras || [],
    detectionZones: cfg.detectionZones || {},
    showBoxes: cfg.showBoxes || {},
    showZones: cfg.showZones || {}
  }
}

async function toolListSnapshots(args: { limit?: number }): Promise<unknown> {
  const index = await loadIndex()
  const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 200)
  // Sem imageDataUri embutido (full-res base64 de N snapshots = payload
  // gigante no IPC): a página monta a URL /storage/snapshots/<id>.jpg a partir
  // do snapshotId (mesma convenção do histórico de alertas — C1/M3).
  const items = index.slice(0, limit).map((s) => ({
    id: s.id,
    cameraId: s.cameraId,
    ts: s.ts,
    trigger: s.trigger,
    description: s.description
  }))
  return {
    ok: true,
    snapshots: items
  }
}

async function toolDeleteSnapshot(args: { snapshotId?: string; id?: string }): Promise<unknown> {
  const id = args.snapshotId || args.id
  if (!id) return { ok: false, error: 'snapshotId required' }
  const found = await deleteSnapshotRecord(bridge!, id)
  if (found) await deleteSnapshotFiles([id])
  return { ok: true, snapshotId: id }
}

async function toolClearSnapshots(): Promise<unknown> {
  const { removed, ids } = await clearSnapshots(bridge!)
  if (ids.length > 0) {
    await deleteSnapshotFiles(ids)
  }
  return { ok: true, deletedCount: removed }
}

async function toolListAlerts(args: { limit?: number }): Promise<unknown> {
  const history = await loadAlertsHistory()
  const limit = Math.min(Math.max(Number(args?.limit) || 100, 1), 200)
  return {
    ok: true,
    alerts: history.slice(0, limit)
  }
}

async function toolClearAlerts(): Promise<unknown> {
  await clearAlerts(bridge!)
  return { ok: true }
}

async function toolDeleteAlert(args: { alertId?: string; ts?: number; cameraId?: string }): Promise<unknown> {
  await deleteAlertsWhere(bridge!, (a) => {
    const key = `${a.cameraId}_${a.ts}_${a.className || 'obj'}_${a.snapshotId || ''}`
    if (args.alertId && key === args.alertId) return true
    if (args.ts && a.ts === args.ts && (!args.cameraId || a.cameraId === args.cameraId)) return true
    return false
  })
  return { ok: true }
}

// GET /extensions/momai-vision/command get_frame — fetch latest decoded frame
// from an IP camera or camera source (avoids renderer CSP img-src violations).
async function toolGetFrame(args: { cameraId?: string }): Promise<unknown> {
  if (!args.cameraId) return { ok: false, error: 'cameraId required' }
  const camera = findCamera(args.cameraId)
  if (!camera) return { ok: false, error: `unknown camera: ${args.cameraId}` }
  const config = await loadConfig()
  const selectedList = config.selectedCameras || []
  if (!selectedList.includes(camera.id)) {
    return { ok: false, error: `A câmera "${camera.name}" não está selecionada no painel.` }
  }
  const pausedList = config.pausedCameras || []
  if (pausedList.includes(camera.id)) {
    return { ok: false, error: 'camera paused', paused: true }
  }
  if (camera.source === 'ip') {
    await startMjpeg(camera)
  } else if (camera.source === 'webcam') {
    if (!reloadingCameras.has(camera.id)) {
      await ensureWebcamWatch(camera.id)
      // A visible card polls get_frame frequently — reconnect fast (but
      // rate-limited) when the stream stopped, so replug recovery is near
      // immediate without a steady re-acquire loop.
      await reconnectWebcamIfStale(camera)
    }
  }
  let frame = await getCameraFrame(camera)
  if (!frame) {
    const startWait = Date.now()
    while (Date.now() - startWait < 2500) {
      await new Promise((r) => setTimeout(r, 150))
      frame = await getCameraFrame(camera)
      if (frame) break
    }
  }
  if (frame?.jpegBase64) {
    return { ok: true, jpegBase64: frame.jpegBase64 }
  }
  return { ok: false, error: 'no frame available' }
}

// POST /extensions/momai-vision/command reload_camera — tear down and rebuild
// the camera source (webcam host watch or IP/MJPEG/RTSP stream) so a stuck
// camera comes back, then block until a fresh frame is available.
const reloadingCameras = new Set<string>()

// findCamera after a replug: the device may take a moment to show up in
// enumerateDevices, and a replugged USB webcam can change its deviceId while
// keeping the same label. Retry the enumeration briefly and fall back to a
// label match so the card's stale id still resolves.
async function findCameraForReload(desiredId: string, name?: string): Promise<CameraEntry | undefined> {
  for (let i = 0; i < 10; i++) {
    await refreshWebcams()
    const cam = findCamera(desiredId)
    if (cam) return cam
    if (name) {
      const norm = name.trim().toLowerCase()
      const byName = listCameras().find(
        (c) => c.name.trim().toLowerCase() === norm || c.name.trim().toLowerCase().includes(norm)
      )
      if (byName) return byName
    }
    await new Promise((r) => setTimeout(r, 300))
  }
  return undefined
}

async function toolReloadCamera(args: { cameraId?: string; cameraName?: string }): Promise<unknown> {
  if (!args.cameraId) return { ok: false, error: 'cameraId required' }
  const camera = await findCameraForReload(args.cameraId, args.cameraName)
  if (!camera) {
    return { ok: false, error: 'Câmera não encontrada. Verifique se ela está conectada.', cameraId: args.cameraId }
  }
  const config = await loadConfig()
  const selectedList = config.selectedCameras || []
  if (!selectedList.includes(camera.id) && !selectedList.includes(args.cameraId)) {
    return { ok: false, error: `A câmera "${camera.name}" não está selecionada no painel.` }
  }
  // Replugged USB webcam with a new deviceId but the same label: adopt the
  // resolved id so get_frame stops failing and the card reconnects now.
  if (camera.source === 'webcam' && !selectedList.includes(camera.id)) {
    await updateConfig((cfg) => {
      cfg.selectedCameras = (cfg.selectedCameras || []).map((id) =>
        id === args.cameraId ? camera.id : id
      )
    })
    for (const m of monitors.values()) {
      if (m.config.cameraId === args.cameraId) m.config.cameraId = camera.id
    }
    saveMonitorsSafe()
  }
  reloadingCameras.add(camera.id)
  try {
    if (camera.source === 'ip') {
      stopMjpeg(camera.id)
      // Garante que o FFmpeg anterior terminou (SIGTERM/SIGKILL + exit)
      // antes de abrir uma nova sessão RTSP na mesma câmera.
      await waitForRtspExit(camera.id)
      // A manual reload is an explicit user retry: never let the stale
      // sweeper's rate limit delay it.
      ipLastReconnectTs.delete(camera.id)
      ipLastOnlineCheck.delete(camera.id)
      await startMjpeg(camera)
    } else if (camera.source === 'webcam') {
      // If the card held a stale id (replug changed the deviceId), the host
      // may still hold a frozen stream under the OLD id that keeps the device
      // busy — release it so the new id can actually be acquired.
      if (camera.id !== args.cameraId && args.cameraId.startsWith('webcam:')) {
        await stopWebcamWatchById(args.cameraId)
      }
      await stopWebcamWatch(camera)
      await new Promise((r) => setTimeout(r, 600))
      // Reset rate limit timestamp on explicit reload command so reconnection is immediate
      if (camera.deviceId) webcamLastReconnectTs.delete(camera.deviceId)
      await ensureWebcamWatch(camera.id, 24, true)
    } else {
      return { ok: false, error: 'unsupported camera source' }
    }
    // RTSP needs longer: spawn + handshake + probe + keyframe take seconds
    // even when healthy.
    const maxReloadTries = camera.source === 'ip' ? 20 : 10
    let frame: { jpegBase64: string } | null = null
    for (let i = 0; i < maxReloadTries; i++) {
      frame = await getCameraFrame(camera)
      if (frame) break
      await new Promise((r) => setTimeout(r, 300))
    }
    if (!frame) {
      return { ok: false, error: 'no frame available after reload', cameraId: camera.id }
    }
    return { ok: true, jpegBase64: frame.jpegBase64, cameraId: camera.id }
  } finally {
    reloadingCameras.delete(camera.id)
  }
}

async function toolClearCameraCache(args: {
  cameraId?: string
  cameraName?: string
  url?: string
  resetAll?: boolean
}): Promise<unknown> {
  // Accepts legacy URLs with credentials, but only the clean URL is used.
  const cleanUrl = args.url ? credentialKey(args.url) : ''
  const targetCamId = args.cameraId || (cleanUrl ? `ip:${cleanUrl}` : undefined)
  const cleanedIds: string[] = []

  // Shared cooldown FIRST: every worker pauses its retry timers before the
  // kill below, so the camera gets a quiet window to drop its stuck sessions.
  const cooldownScope = targetCamId && !args.resetAll ? [targetCamId] : null
  let cooldownUntil = 0
  if (bridge?.storage) {
    try {
      cooldownUntil = await markRtspClearCooldown(bridge.storage, cooldownScope)
    } catch {
      // A failed cooldown write must never abort the clear itself.
    }
  }

  if (targetCamId && !args.resetAll) {
    stopMjpeg(targetCamId)
    ipConnectState.delete(targetCamId)
    ipLastReconnectTs.delete(targetCamId)
    ipLastOnlineCheck.delete(targetCamId)
    ipFrozenLightAttempts.delete(targetCamId)
    ipHardCooldownUntil.delete(targetCamId)
    cleanedIds.push(targetCamId)
  } else {
    for (const id of [...rtspSessions.keys()]) {
      stopMjpeg(id)
      ipConnectState.delete(id)
      ipLastReconnectTs.delete(id)
      ipLastOnlineCheck.delete(id)
      ipFrozenLightAttempts.delete(id)
      ipHardCooldownUntil.delete(id)
      cleanedIds.push(id)
    }
    for (const id of [...mjpegStreams.keys()]) {
      stopMjpeg(id)
    }
  }

  // Force-kill orphan FFmpeg processes on Windows to free RTSP sockets safely
  try {
    if (process.platform === 'win32') {
      let targetHost = ''
      const hostSource = cleanUrl || (targetCamId?.startsWith('ip:') ? targetCamId.slice(3) : '')
      if (hostSource) {
        targetHost = extractRtspHost(hostSource)
      }
      const script = buildOrphanFfmpegKillScript(escapePowerShellLikePattern(targetHost))
      await runEncodedPowerShell(script)
    }
  } catch { }

  const cooldownSec = Math.max(0, Math.round((cooldownUntil - Date.now()) / 1000))
  bridge?.log(
    `[vision] clear_camera_cache: cleaned ${cleanedIds.length} camera(s), released RTSP/FFmpeg sessions, cooldown ${cooldownSec}s`
  )
  return { ok: true, cleanedCount: cleanedIds.length, target: targetCamId || 'all', cooldownSec }
}

// Último resultado de detecção por câmera (frame_pump). O pump do card NUNCA
// pode esperar a detecção: com o mutex GLOBAL do engine (acquireEngine)
// disputado por tickers de monitor, pumps de outras câmeras e o poll (uma
// câmera RTSP/FFmpeg pode segurar o child WASM por muito tempo), um frame_pump
// que espera o engine estoura o Promise.race de 8s da página e o card fica sem
// boxes até trocar de aba. Por isso todo frame_pump responde IMEDIATAMENTE com
// o último resultado conhecido (cache) e a detecção nova roda em background,
// atualizando o cache + SSE (vision_detections) quando terminar — o próximo
// frame_pump já devolve boxes frescos.
const lastPumpBoxes = new Map<string, Detection[]>()

// Grace do PRIMEIRO frame_pump de uma câmera (sem cache): aguarda a detecção em
// voo por até este valor para o primeiro frame já abrir com boxes. 1000ms cobre
// uma inferência aquecida (warmup roda no boot); 2.5s deixava o primeiro frame
// sem boxes por tempo demais. Bem abaixo do timeout de 4s do pump — nenhum
// ciclo de pump espera mais que isto. Com YOLO11s (~300-600ms inferência),
// 1000ms garante que o primeiro frame já tenha boxes.
const FRAME_PUMP_FIRST_GRACE_MS = 1000
const FRAME_PUMP_BUSY_GRACE_MS = 250

// POST /extensions/momai-vision/frame — the dashboard page pumps webcam & IP camera
// frames for live bounding boxes.
/**
 * Pure gate for a single frame_pump call. A pump only counts as a live
 * detection consumer when it actually has a frame to infer: frameless pumps
 * happen at boot while the stream is still starting, and their heartbeat used
 * to fabricate YOLO demand — the engine warmed up (~0.7s) and idled out 60s
 * later without running a single detection.
 */
export type FramePumpDemand =
  | { action: 'idle' }
  | { action: 'no-frame' }
  | { action: 'active'; jpegBase64: string }

export function resolveFramePumpDemand(input: {
  jpegBase64?: string
  boxesRequested: boolean
  hasDetectionMonitor: boolean
}): FramePumpDemand {
  if (!input.boxesRequested && !input.hasDetectionMonitor) return { action: 'idle' }
  if (!input.jpegBase64) return { action: 'no-frame' }
  return { action: 'active', jpegBase64: input.jpegBase64 }
}

async function toolFramePump(args: { jpegBase64?: string; cameraId?: string }): Promise<unknown> {
  const cameraId = args.cameraId || 'page'
  if (_configCache?.pausedCameras?.includes(cameraId)) {
    return { ok: false, error: 'camera paused', paused: true }
  }
  // Without boxes enabled this pump is a plain video request: answer from the
  // stream without waking the YOLO engine. Boxes imply demand only together
  // with a live consumer, tracked through the pump heartbeat below.
  const boxesRequested = isBoxesVisible(cameraId)
  // Cameras streamed by this worker already hold the newest frame in memory:
  // the page can request detection without shipping the JPEG back through
  // renderer → node-core → worker (~150KB base64 per second per visible card).
  const demand = resolveFramePumpDemand({
    jpegBase64: args.jpegBase64 || mjpegStreams.get(cameraId)?.latest?.toString('base64'),
    boxesRequested,
    hasDetectionMonitor: hasActiveDetectionMonitor(cameraId)
  })
  if (demand.action === 'idle') {
    scheduleEngineIdleShutdown()
    return { ok: true, detections: [], idle: true }
  }
  if (demand.action === 'no-frame') {
    // A frameless pump is not a live consumer: do not register the heartbeat.
    // It counts again as soon as a frame exists to infer (next cycle).
    scheduleEngineIdleShutdown()
    return { ok: false, error: 'no frame available' }
  }
  const jpegBase64 = demand.jpegBase64
  recordPumpActivity(cameraId)
  if (!needsYoloForCamera(cameraId)) {
    scheduleEngineIdleShutdown()
    return { ok: true, detections: lastPumpBoxes.get(cameraId) || [], idle: true }
  }
  cancelEngineIdleShutdown()
  void startWarmupIfNeeded()
  const cached = lastPumpBoxes.get(cameraId)

  const publish = (result: EngineResult): void => {
    if (result.error) {
      bridge?.log(`[vision] frame_pump detect error: ${result.error}`)
      // Publica detecção vazia via SSE para que a UI saiba limpar os boxes
      // (hold expira após 1.5s e limpa). Sem isso, erros silenciosos
      // congelam os boxes no último estado válido indefinidamente.
      bridge?.sendEvent('vision_detections', {
        cameraId,
        ts: Date.now(),
        detections: []
      })
      return
    }
    const rawDetections = result.boxes || []
    const zone = _configCache?.detectionZones?.[cameraId]
    const detections = filterDetectionsInZone(rawDetections, zone)
    lastPumpBoxes.set(cameraId, detections)
    metricFor(cameraId).renderAt = Date.now()
    metricFor(cameraId).framesIn++
    bridge?.sendEvent('vision_detections', {
      cameraId,
      ts: Date.now(),
      detections: detections.map((d) => ({
        className: d.className,
        confidence: d.confidence,
        x1: d.x1,
        y1: d.y1,
        x2: d.x2,
        y2: d.y2
      }))
    })
  }

  // A detecção nova SEMPRE roda em background (latest-wins por câmera: cada
  // frame_pump substitui o frame pendente e resolve quando a próxima inferência
  // completar). O caller NUNCA espera o engine — o pump não pode ficar preso
  // atrás do mutex global.
  //
  // Se o mutex global estiver ocupado por outra câmera ou inferência em voo,
  // concedemos um grace curto (250ms) caso a inferência esteja prestes a concluir,
  // evitando responder cache stale sistematicamente em polling de ~1s.
  const engineBusy = engineInferenceCount > 0

  const pending = engineDetectSerial(cameraId, jpegBase64)
    .then(publish)
    .catch((err: unknown) => {
      bridge?.log(`[vision] frame_pump background detect failed: ${err instanceof Error ? err.message : String(err)}`)
    })

  if (engineBusy) {
    if (cached !== undefined) {
      const quick = await Promise.race([
        pending.then(() => lastPumpBoxes.get(cameraId)),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), FRAME_PUMP_BUSY_GRACE_MS))
      ])
      if (quick !== null && quick !== undefined) {
        return { ok: true, detections: quick, stale: false }
      }
    }
    if (process.env.MOMAI_VISION_DIAG === '1') {
      bridge?.log('[vision-diag] frame_pump engine busy, returning cache')
    }
    return { ok: true, detections: cached || [], engineBusy: true, stale: true }
  }

  if (cached !== undefined) {
    // Engine NÃO está busy: aguarda a detecção em voo — com o engine livre,
    // a inferência típica 640x640 é ~300ms, abaixo do grace de 1s. Isso garante
    // que a UI receba boxes FRESCOS em vez de cache stale, eliminando o
    // "congelamento" de boxes. Só retorna cache se o engine realmente não
    // respondeu dentro do grace (máquina sobrecarregada).
    const fresh = await Promise.race([
      pending.then(() => lastPumpBoxes.get(cameraId)),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), FRAME_PUMP_FIRST_GRACE_MS))
    ])
    return { ok: true, detections: fresh ?? cached, stale: fresh === null }
  }

  // Primeiro frame (sem cache): aguarda a detecção em voo por um curto grace.
  // Se o engine estiver frio/ocupado além disso, responde [] (o primeiro frame
  // desenha o vídeo sem boxes; o próximo ciclo já tem cache). Nunca mais que o
  // grace — o timeout de 8s do pump nunca é atingido.
  const first = await Promise.race([
    pending.then(() => lastPumpBoxes.get(cameraId)),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), FRAME_PUMP_FIRST_GRACE_MS))
  ])
  return { ok: true, detections: first || [] }
}

/** UI-only helper: exposes only the non-secret credential metadata for prefilling the modals. */
async function toolGetCameraCredentials(args: { url?: string }): Promise<unknown> {
  if (!bridge) return { ok: false, error: 'not ready' }
  const rawUrl = typeof args?.url === 'string' ? args.url.trim() : ''
  if (!rawUrl) return { ok: false, error: 'url is required' }
  const map = await credentialStore()
  const key = credentialKey(rawUrl)
  if (!key || !hasCredential(map, key)) return { ok: false, error: 'no credentials stored' }
  const entry = map[key]
  return {
    ok: true,
    url: key,
    username: entry.username || '',
    hasPassword: Boolean(entry.payload),
    hasCredential: true
  }
}

// POST /extensions/momai-vision/configure — settings from the dashboard page.
async function toolConfigure(args: {
  retentionDays?: number
  maxSnapshots?: number
  ipCameras?: Array<{
    id: string
    name: string
    url: string
    username?: string
    password?: string
    transport?: RtspTransport
    previewWidth?: number
    codec?: RtspCodec
    economyMode?: boolean
  }>
  selectedCameras?: string[]
  pausedCameras?: string[]
  sendActions?: MonitorAction[]
  detectionZones?: Record<string, Point[]>
  showBoxes?: Record<string, boolean>
  showZones?: Record<string, boolean>
}): Promise<unknown> {
  // SSRF: valida cada URL de câmera IP ANTES de persistir (esquema http/https/
  // rtsp, bloqueia loopback/link-local/metadata + resolução de hostname). Uma
  // URL inválida rejeita o configure inteiro — a página mostra o erro no banner.
  const credentialWrites: Array<{ cleanUrl: string; username: string; password: string }> = []
  if (Array.isArray(args.ipCameras)) {
    for (const cam of args.ipCameras) {
      if (!cam || typeof cam.url !== 'string') {
        return { ok: false, error: 'URL de câmera IP inválida' }
      }
      // Legacy callers may still send `user:pass@` inside the URL; extract it
      // here so only the clean URL is validated and persisted.
      const parsed = parseCameraAuth(cam.url)
      const cleanUrl = parsed.cleanUrl
      const username = String(cam.username ?? parsed.username ?? '').trim()
      const password = String(cam.password ?? parsed.password ?? '')
      // Only tcp/udp are valid RTSP transports; anything else falls back
      // to the automatic TCP-first failover instead of failing the save.
      if (cam.transport !== undefined && cam.transport !== 'tcp' && cam.transport !== 'udp') {
        delete cam.transport
      }
      // Preview width only accepts the curated set; junk falls back to 640.
      if (cam.previewWidth !== undefined) {
        cam.previewWidth = resolvePreviewWidth(cam.previewWidth)
      }
      if (cam.codec !== undefined) {
        cam.codec = resolveRtspCodec(cam.codec)
      }
      if (cam.economyMode !== undefined) {
        cam.economyMode = resolveEconomyMode(cam.economyMode)
      }
      const validation = await assertCameraUrlSafe(cleanUrl)
      if (!validation.ok) {
        return { ok: false, error: `URL de câmera IP bloqueada (${cam.name || cleanUrl}): ${validation.error}` }
      }
      cam.url = cleanUrl
      delete cam.username
      delete cam.password
      credentialWrites.push({ cleanUrl, username, password })
    }
  }

  const oldConfig = await loadConfig()
  const previousSelected = new Set(oldConfig.selectedCameras || [])

  // Read-modify-write serializado (M8): duas gravações concorrentes do config
  // (configure do modal + poll) não podem perder campos uma da outra.
  const config = await updateConfig((cfg) => {
    if (args.retentionDays !== undefined) cfg.retentionDays = args.retentionDays
    if (args.maxSnapshots !== undefined) cfg.maxSnapshots = args.maxSnapshots
    if (args.ipCameras !== undefined) cfg.ipCameras = args.ipCameras
    if (args.selectedCameras !== undefined) cfg.selectedCameras = args.selectedCameras
    if (args.pausedCameras !== undefined) cfg.pausedCameras = args.pausedCameras
    if (args.sendActions !== undefined) cfg.sendActions = args.sendActions
    if (args.detectionZones !== undefined) cfg.detectionZones = args.detectionZones
    if (args.showBoxes !== undefined) cfg.showBoxes = args.showBoxes
    if (args.showZones !== undefined) cfg.showZones = args.showZones
  })
  _configCache = config
  _configCacheAt = Date.now()

  // Credentials are stored encrypted (OS vault when available), never inside
  // config or persisted URLs. Removed cameras drop their stored credential.
  if (Array.isArray(args.ipCameras) && bridge) {
    const map = await credentialStore()
    for (const write of credentialWrites) {
      if (write.password) {
        await putCredential(bridge.storage, bridge.secureStorage, map, write.cleanUrl, write.username, write.password)
      } else if (write.username) {
        const entry = map[credentialKey(write.cleanUrl)]
        if (entry) {
          entry.username = write.username
          await saveCredentialMap(bridge.storage, map)
        }
      }
    }
    const nextKeys = new Set(args.ipCameras.map((cam) => credentialKey(cam.url)))
    for (const key of Object.keys(map)) {
      if (!nextKeys.has(key)) {
        await removeCredential(bridge.storage, map, key)
      }
    }
  }

  // Feedback direto do clique "mostrar/esconder boxes" + consequência no YOLO.
  // Sem isto o usuário não via nada até o próximo ciclo do pump/engine.
  if (args.showBoxes !== undefined) {
    const before = oldConfig.showBoxes || {}
    const after = args.showBoxes || {}
    const changed = new Set([...Object.keys(before), ...Object.keys(after)])
    for (const cameraId of changed) {
      const wasVisible = before[cameraId] !== false
      const nowVisible = after[cameraId] !== false
      if (wasVisible === nowVisible) continue
      logLifecycle(
        nowVisible
          ? `[vision] boxes shown for ${redactCameraUrl(cameraId)} (YOLO demand enabled)`
          : `[vision] boxes hidden for ${redactCameraUrl(cameraId)} (YOLO demand removed)`
      )
    }
  }

  // Se câmeras foram desselecionadas/removidas, pausa automaticamente os monitoramentos associados
  if (args.selectedCameras !== undefined) {
    const nextSelected = new Set(args.selectedCameras)
    let anyPaused = false
    for (const removedId of previousSelected) {
      if (!nextSelected.has(removedId)) {
        const cam = findCamera(removedId)
        const camName = cam?.name || removedId
        // Pausa monitores locais
        for (const [id, entry] of monitors.entries()) {
          if (
            !entry.config.paused &&
            (entry.config.cameraId === removedId ||
              entry.config.cameraName === camName ||
              entry.config.cameraId === camName)
          ) {
            entry.config.paused = true
            stopCameraTickerIfIdle(entry.config.cameraId)
            anyPaused = true
          }
        }
        // Pausa automações ativas no hub
        for (const auto of autoMonitorsCache) {
          if (
            !auto.config.paused &&
            (auto.config.cameraId === removedId ||
              auto.config.cameraName === camName ||
              auto.config.cameraId === camName)
          ) {
            void toolPauseMonitoring({ monitorId: auto.config.id }).catch(() => { })
          }
        }
      }
    }
    if (anyPaused) {
      await saveMonitors()
      notifyMonitorsChanged()
    }
  }
  if (args.ipCameras !== undefined) {
    const previousIpIds = new Set(ipCameras.map((c) => c.id))
    const previousTransports = new Map(ipCameras.map((c) => [c.id, c.transport]))
    await syncIpCameras()
    // Stop MJPEG/RTSP streams for IP cameras that were removed from the
    // registry, so they stop consuming the camera once unregistered.
    for (const removedId of previousIpIds) {
      if (!ipCameras.some((c) => c.id === removedId)) stopMjpeg(removedId)
    }
    // Restart streams whose transport choice changed, so the new mode
    // takes effect immediately instead of lingering on the old one.
    for (const cam of ipCameras) {
      if (previousIpIds.has(cam.id) && previousTransports.get(cam.id) !== cam.transport) {
        stopMjpeg(cam.id)
      }
    }
    // Start MJPEG streams for IP cameras that have active monitors and are not paused.
    for (const cam of ipCameras) {
      const hasMonitor = [...monitors.values()].some((m) => m.config.cameraId === cam.id && !m.config.paused)
      if (hasMonitor && !isCameraPausedById(cam.id)) await startMjpeg(cam)
    }
  }
  if (args.selectedCameras !== undefined || args.ipCameras !== undefined) {
    void syncWebcamWatches().catch(() => { })
  }
  if (args.pausedCameras !== undefined) {
    for (const pausedId of args.pausedCameras) {
      stopMjpeg(pausedId)
      stopWebcamStream(pausedId)
      stopCameraTickerIfIdle(pausedId)
    }
  }
  return { ok: true, config }
}

function describePlan(camera: CameraEntry, triggers: Trigger[]): string {
  const parts = triggers.map((t) => {
    switch (t.type) {
      case 'motion':
        return `movimento (sensibilidade ${t.sensitivity || 'med'})`
      case 'object':
        return `${t.present === false ? 'ausência de' : 'detecção de'} ${t.className}`
      case 'presence':
        return `presença de ${t.className || 'pessoa'} (${t.event}${t.windowSec ? `, ${t.windowSec}s` : ''})`
      case 'absence':
        return `ausência de ${t.className || 'pessoa'} (${t.event})`
      default:
        return (t as { type: string }).type
    }
  })
  return `Vou monitorar "${camera.name}" para: ${parts.join('; ')}. Alertas com snapshot.`
}

/**
 * Human label for an automation target without hardcoding extension ids. The
 * host owns target discovery; the extension only renders what the user picked.
 */
function describeTargetName(target?: string): string {
  const raw = String(target || '').trim()
  if (!raw) return 'o canal configurado'
  const clean = raw.replace(/^momai-/, '').replace(/[-_]+/g, ' ').trim()
  if (!clean) return 'o canal configurado'
  return clean.charAt(0).toUpperCase() + clean.slice(1)
}

function describeSendAction(a: MonitorAction): string {
  const args = (a.args || {}) as Record<string, unknown>
  const targetName = describeTargetName(a.target)
  const contact = typeof args.contact === 'string' && args.contact.trim() ? args.contact.trim() : null
  const device = typeof args.device_name === 'string' && args.device_name.trim() ? args.device_name.trim() : null
  const action = typeof args.action === 'string' ? args.action : null
  switch (a.tool) {
    case 'send_message':
      return contact
        ? `enviarei uma mensagem para ${contact} no ${targetName}`
        : `enviarei uma mensagem no ${targetName}`
    case 'control_device': {
      const verb =
        action === 'on' ? 'ligarei' : action === 'off' ? 'desligarei' : action === 'toggle' ? 'alternarei' : 'acionarei'
      return device ? `${verb} ${device}` : `${verb} o dispositivo`
    }
    case 'set_light_color':
      return device ? `ajustarei a cor de ${device}` : `ajustarei a cor da luz`
    case 'capture_snapshot':
      return `tirarei um print de registro`
    default:
      return `executarei a ação ${a.tool} em ${targetName}`
  }
}

/**
 * Descreve os envios configurados (actions) em linguagem natural para o LLM
 * anunciar ao criar/editar um monitoramento.
 */
function describeSendActions(actions: MonitorAction[] | undefined): string {
  if (!actions || actions.length === 0) return ''
  const phrases = actions.map(describeSendAction)
  return `\nQuando o alerta disparar, ${phrases.join(' e ')}.`
}

async function describeSendActionsSuffix(actions: MonitorAction[] | undefined): Promise<string> {
  const config = await loadConfig().catch(() => ({}) as StoredConfig)
  const merged = ([] as MonitorAction[]).concat(actions || [], config.sendActions || []).filter(Boolean)
  return describeSendActions(merged)
}

// ---------------------------------------------------------------------------
// Restore & lifecycle
// ---------------------------------------------------------------------------

// Poda de retenção na inicialização: remove snapshots vencidos/fora do limite
// e alertas com mais de 90 dias (ou acima de 200), sem depender de um novo
// alerta/snapshot para acontecer.
async function pruneHistoryOnBoot(): Promise<void> {
  if (!bridge?.collections) return
  const cfg = await loadConfig().catch(() => ({} as StoredConfig))
  const maxSnapshots = Math.min(Math.max(Number(cfg.maxSnapshots) || MAX_SNAPSHOTS, 20), 1000)
  const removedSnapshotIds = await pruneSnapshots(bridge, {
    maxCount: maxSnapshots,
    maxAgeMs: resolveSnapshotRetentionMs(cfg.retentionDays)
  })
  if (removedSnapshotIds.length > 0) {
    await deleteSnapshotFiles(removedSnapshotIds)
  }
  await trimAlerts(bridge, MAX_ALERTS, { maxAgeMs: ALERT_RETENTION_MS })
}

async function restoreMonitors(): Promise<void> {
  await syncIpCameras().catch(() => { })
  await remapOrphanIpCameraIds().catch(() => { })
  await pruneHistoryOnBoot().catch((err: unknown) => {
    logThrottled(
      'pruneHistoryOnBoot',
      `[vision] history prune on startup failed: ${redactLogText(err instanceof Error ? err.message : String(err))}`
    )
  })
  const cfg = await loadConfig().catch(() => ({} as StoredConfig))
  // Opening MomAI never resumes with boxes left on: force explicit opt-out
  // before anything can pump for detections. Monitoring still restores below.
  await resetBoxesOnBoot().catch((err: unknown) => {
    bridge?.log(`[vision] boxes reset on startup failed: ${err instanceof Error ? err.message : String(err)}`)
  })
  const pausedSet = new Set(cfg.pausedCameras || [])
  const selectedIds = (cfg.selectedCameras || []).filter((id) => !pausedSet.has(id))

  // Pre-warm selected IP cameras immediately at boot (t=0) so the 4s H.265 GOP
  // wait completes in the background before the user opens the Vision tab.
  for (const cameraId of selectedIds) {
    const cam = findCamera(cameraId)
    if (cam && cam.source === 'ip') {
      void startMjpeg(cam).catch(() => { })
    }
  }

  const saved = (await bridge!.storage.get('monitors')) as MonitorConfig[] | null
  if (!Array.isArray(saved) || saved.length === 0) return

  const activeSaved = saved.filter((m) => m && m.id && m.cameraId && !m.paused)
  if (activeSaved.length === 0) {
    for (const config of saved) {
      if (!config.id || !config.cameraId) continue
      monitors.set(config.id, { config, state: createMonitorState() })
    }
    return
  }

  // Limitado: o restore roda no boot do worker (via ensureInitialized) e não
  // pode segurar os primeiros comandos enquanto o bridge da câmera está lento.
  await withTimeout(refreshWebcams(), 3000, 'restore refresh').catch(() => { })
  for (const config of saved) {
    if (!config.id || !config.cameraId) continue
    // Migrate monitors stored with a raw name/label to the canonical id, so
    // the ticker/status lookups match.
    const cam = findCamera(config.cameraId)
    if (cam) config.cameraId = cam.id
    monitors.set(config.id, { config, state: createMonitorState() })
  }
  const cameras = new Set(
    [...monitors.values()]
      .filter((m) => !m.config.paused)
      .map((m) => m.config.cameraId)
  )
  await syncWebcamWatches().catch(() => { })
  for (const cameraId of cameras) {
    if (pausedSet.has(cameraId) || isCameraPausedById(cameraId)) continue
    const camera = findCamera(cameraId)
    if (!camera) continue
    if (camera.source === 'webcam') await ensureWebcamWatch(cameraId)
    if (camera.source === 'ip') await startMjpeg(camera)
    ensureCameraTicker(cameraId)
  }
  if (monitors.size > 0) {
    bridge?.log(`[vision] restored ${monitors.size} monitor(s)`)
  }
}

// Pré-aquece uma webcam selecionada no modal "Adicionar câmera": inicia o
// start-watch do host (getUserMedia) ANTES do usuário confirmar, para a
// câmera já estar entregando frames na hora de "Adicionar" — próximo do
// comportamento de um navegador que inicializa a câmera sob demanda.
async function toolWarmWebcam(args: { cameraId?: string }): Promise<unknown> {
  const id = args?.cameraId
  if (!id) return { ok: false, error: 'missing cameraId' }
  const camera = findCamera(id)
  if (!camera || camera.source !== 'webcam') return { ok: false, error: 'not a webcam' }
  void ensureWebcamWatch(id).catch(() => { })
  return { ok: true }
}

// Overlay notifications send the clean snapshot by default. Detection boxes
// are only attached when the caller explicitly opts in via includeBoxes or
// showBoxes, or passes an explicit non-empty boxes array.
export function resolveOverlayBoxes(
  argsBoxes: unknown,
  fallbackBoxes: unknown,
  opts?: { includeBoxes?: unknown; showBoxes?: unknown }
): Array<{ className: string; confidence: number; x1: number; y1: number; x2: number; y2: number }> {
  if (Array.isArray(argsBoxes) && argsBoxes.length > 0) return argsBoxes as Array<{ className: string; confidence: number; x1: number; y1: number; x2: number; y2: number }>
  if (opts?.includeBoxes === true || opts?.showBoxes === true) {
    return Array.isArray(fallbackBoxes) ? (fallbackBoxes as Array<{ className: string; confidence: number; x1: number; y1: number; x2: number; y2: number }>) : []
  }
  return []
}

// Exibe o overlay flutuante da câmera (acionado pelo Automation Hub ou sob demanda)
async function toolShowOverlay(args: {
  cameraId?: string
  cameraName?: string
  description?: string
  imageDataUri?: string
  boxes?: any[]
  tts?: string
  [key: string]: unknown
}): Promise<{ ok: boolean; overlayId?: string; error?: string }> {
  const isTemplate = (val: unknown): boolean =>
    typeof val === 'string' && (val.includes('{{') || val.includes('}}'))

  const cleanString = (val: unknown, fallback: string): string =>
    typeof val === 'string' && !isTemplate(val) && val.trim() ? val.trim() : fallback

  const isValidImage = (val: unknown): boolean => {
    if (typeof val !== 'string' || !val || isTemplate(val)) return false
    const trimmed = val.trim()
    return (
      trimmed.startsWith('data:image/') ||
      trimmed.startsWith('http://') ||
      trimmed.startsWith('https://') ||
      trimmed.startsWith('/')
    )
  }

  const rawCamId = args?.cameraId ? String(args.cameraId) : ''
  const reqCamId = !isTemplate(rawCamId) ? rawCamId.trim() : ''
  const matchedCam = reqCamId ? findCamera(reqCamId) : undefined
  const canonicalCamId = matchedCam?.id || reqCamId
  const targetData =
    (canonicalCamId ? lastAlertDataByCamera.get(canonicalCamId) : null) ||
    (reqCamId ? lastAlertDataByCamera.get(reqCamId) : null) ||
    lastAlertData

  const resolvedCamId = matchedCam?.id || cleanString(targetData?.data?.cameraId, cleanString(reqCamId, 'default'))
  const resolvedCameraName =
    matchedCam?.name ||
    cleanString(args?.cameraName, targetData?.data?.cameraName || resolvedCamId)
  const resolvedDescription = cleanString(args?.description, targetData?.data?.description || 'Alerta de detecção')

  let resolvedImage = isValidImage(args?.imageDataUri) ? String(args.imageDataUri) : ''
  if (
    !resolvedImage &&
    targetData?.data?.annotatedImageDataUri &&
    isValidImage(targetData.data.annotatedImageDataUri)
  ) {
    resolvedImage = targetData.data.annotatedImageDataUri
  }
  if (!resolvedImage && targetData?.data?.imageDataUri && isValidImage(targetData.data.imageDataUri)) {
    resolvedImage = targetData.data.imageDataUri
  }
  if (!resolvedImage && targetData?.data?.snapshotId) {
    resolvedImage = `/media/camera/snapshot/${targetData.data.snapshotId}`
  }

  const resolvedBoxes = resolveOverlayBoxes(
    !isTemplate(args?.boxes) ? args?.boxes : undefined,
    targetData?.data?.boxes,
    { includeBoxes: args?.includeBoxes, showBoxes: (args as { showBoxes?: unknown })?.showBoxes }
  )

  const resolvedTts = cleanString(
    args?.tts,
    cleanString(args?.description, targetData?.data?.tts || resolvedDescription)
  )

  const alertData = {
    ...(targetData?.data || {}),
    cameraId: resolvedCamId,
    cameraName: resolvedCameraName,
    description: resolvedDescription,
    imageDataUri: resolvedImage,
    boxes: resolvedBoxes,
    tts: resolvedTts
  }

  const structuredData = {
    type: 'vision_alert',
    data: alertData
  }

  const overlayId = `vision-cam-${resolvedCamId}`
  lastOverlayMonitorId = alertData.monitorId || lastAlertData?.data?.monitorId || null

  bridge?.sendEvent('open_overlay', {
    skillId: SKILL_ID,
    panel: 'dist/panel.js',
    panelType: 'extension-panel',
    overlayId,
    overlay_id: overlayId,
    structuredResponse: structuredData,
    overlaySize: { width: 480, height: 560 },
    strategy: 'stack'
  })

  bridge?.log(`[vision] open_overlay displayed via automation action for camera: ${resolvedCamId}`)
  return { ok: true, overlayId }
}

async function toolDiscoverCameras(args?: { timeoutMs?: number }): Promise<unknown> {
  try {
    const timeout = typeof args?.timeoutMs === 'number' && args.timeoutMs > 0 ? Math.min(args.timeoutMs, 5000) : 2500
    const cameras = await discoverOnvifCameras(timeout)
    return { ok: true, cameras }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), cameras: [] }
  }
}

async function resolveCameraForPtz(cameraIdOrName?: string): Promise<{
  host: string
  username?: string
  password?: string
  cameraName?: string
  camera: CameraEntry
} | null> {
  if (!cameraIdOrName) return null
  const config = await loadConfig()
  const cams = Array.isArray(config.ipCameras) ? config.ipCameras : []
  const cleanTarget = cameraIdOrName.replace(/^ip:/, '')
  const cam = cams.find(
    (c) =>
      c.id === cameraIdOrName ||
      c.id === cleanTarget ||
      c.id === `ip:${cleanTarget}` ||
      c.name === cameraIdOrName ||
      c.name === cleanTarget ||
      c.url === cameraIdOrName ||
      c.url === cleanTarget ||
      c.url === `ip:${cleanTarget}` ||
      (c.url && parseCameraAuth(c.url).cleanUrl === parseCameraAuth(cleanTarget).cleanUrl)
  )
  if (!cam) return null

  const host = extractRtspHost(cam.url || cam.id)
  if (!host) return null

  const auth = parseCameraAuth(cam.url)
  let username = auth.username || (cam as any).username || ''
  let password = auth.password || (cam as any).password || ''

  if (!password && bridge) {
    try {
      const map = await credentialStore()
      const key = credentialKey(cam.url)
      if (hasCredential(map, key)) {
        const cred = await getCredential(bridge.storage, bridge.secureStorage, map, key)
        if (cred) {
          username = username || cred.username
          password = cred.password
        }
      }
    } catch { }
  }

  return {
    host,
    username,
    password,
    cameraName: cam.name,
    camera: {
      id: cam.id,
      name: cam.name,
      source: 'ip',
      url: cam.url,
      username,
      password,
      transport: cam.transport,
      previewWidth: cam.previewWidth,
      codec: cam.codec
    }
  }
}

const PTZ_FRAME_SETTLE_MS = 250
const PTZ_FRAME_WAIT_TRIES = 20
const PTZ_FRAME_WAIT_INTERVAL_MS = 250

/**
 * Grabs a transient frame after a PTZ step. It is returned to the host as a
 * model-only frame: never saved to the gallery and never rendered in the chat.
 * An already-running stream is read directly; a selected camera with no stream
 * is started for the frame and stopped again afterwards.
 */
async function capturePtzFrame(camera: CameraEntry): Promise<{ jpegBase64: string } | null> {
  // Step já terminou quando esta função é chamada: só aceita frame novo,
  // entregue depois do fim do movimento, nunca o frame anterior ao comando.
  const stepEndedAt = Date.now()
  const alreadyStreaming =
    mjpegStreams.has(camera.id) ||
    rtspSessions.has(camera.id) ||
    rtspConnectingCams.has(camera.id)
  let started = false
  if (!alreadyStreaming) {
    const config = await loadConfig().catch(() => ({} as StoredConfig))
    if (!(config.selectedCameras || []).includes(camera.id)) return null
    await startMjpeg(camera).catch(() => { })
    started = true
  }
  try {
    await new Promise((resolve) => setTimeout(resolve, PTZ_FRAME_SETTLE_MS))
    for (let i = 0; i < PTZ_FRAME_WAIT_TRIES; i++) {
      const frame = await getCameraFrame(camera, { minTs: stepEndedAt })
      if (frame) return frame
      await new Promise((resolve) => setTimeout(resolve, PTZ_FRAME_WAIT_INTERVAL_MS))
    }
    return null
  } finally {
    if (started) stopMjpeg(camera.id)
  }
}

async function toolControlPtz(args: {
  cameraId?: string
  camera?: string
  name?: string
  action?: 'move' | 'step' | 'stop' | 'home' | 'preset' | 'status' | 'warmup'
  direction?: PtzDirection
  speed?: number
  durationMs?: number
  presetToken?: string
}): Promise<unknown> {
  const targetId = args.cameraId || args.camera || args.name
  const resolved = await resolveCameraForPtz(targetId)
  if (!resolved) {
    return { ok: false, error: `Câmera IP não encontrada ou não suporta PTZ: ${targetId || 'desconhecida'}` }
  }

  const action = args.action || 'step'
  const preferHttps = /^https:\/\//i.test(String(resolved.camera?.url || ''))
  const result = await dispatchPtzCommand({
    host: resolved.host,
    action,
    direction: args.direction || 'up',
    speed: typeof args.speed === 'number' ? args.speed : 0.5,
    durationMs: typeof args.durationMs === 'number' ? args.durationMs : undefined,
    presetToken: args.presetToken,
    username: resolved.username,
    password: resolved.password,
    preferHttps
  })

  // Persiste endpoint descoberto para acessos futuros instantâneos (sempre revalidado)
  if (result.ok && result.serviceUrl && bridge) {
    const safeEndpoint = sanitizeCachedEndpoint(resolved.host, {
      serviceUrl: result.serviceUrl,
      profileToken: result.profileToken || 'IPCProfilesToken0'
    })
    if (safeEndpoint) {
      void (async () => {
        try {
          const stored = ((await bridge.storage.get('ptz_endpoints')) || {}) as Record<string, CachedEndpoint>
          const current = sanitizeCachedEndpoint(resolved.host, stored[resolved.host])
          if (
            !current ||
            current.serviceUrl !== safeEndpoint.serviceUrl ||
            current.profileToken !== safeEndpoint.profileToken
          ) {
            stored[resolved.host] = safeEndpoint
            await bridge.storage.set('ptz_endpoints', stored)
          }
        } catch { }
      })()
    }
  }

  // A bounded step is the one movement where visual feedback helps: hand the
  // host one transient frame so a vision-capable model can decide whether to
  // continue. No snapshot is saved and nothing is shown in the chat.
  if (result.ok && action === 'step') {
    const frame = await capturePtzFrame(resolved.camera).catch(() => null)
    const dataUrl = frame ? toEmbeddedDataUri(frame.jpegBase64) : null
    if (dataUrl) {
      return {
        ...result,
        frames: [
          {
            dataUrl,
            caption: `Camera frame after moving ${args.direction || 'up'} for ${result.durationMs ?? 0} ms.`
          }
        ]
      }
    }
  }

  return result
}

async function toolGetPtzPresets(args: { cameraId?: string; camera?: string; name?: string }): Promise<unknown> {
  const targetId = args.cameraId || args.camera || args.name
  const resolved = await resolveCameraForPtz(targetId)
  if (!resolved) {
    return { ok: false, error: `Câmera IP não encontrada: ${targetId || 'desconhecida'}`, presets: [] }
  }

  const preferHttps = /^https:\/\//i.test(String(resolved.camera?.url || ''))
  return fetchPtzPresets(resolved.host, resolved.username, resolved.password, { preferHttps })
}

const tools: Record<string, (args: any) => Promise<unknown>> = {
  list_cameras: toolListCameras,
  discover_cameras: toolDiscoverCameras,
  capture_snapshot: toolCaptureSnapshot,
  show_snapshot: toolShowSnapshot,
  delete_snapshot: toolDeleteSnapshot,
  clear_snapshots: toolClearSnapshots,
  start_monitoring: toolStartMonitoring,
  update_monitoring: toolUpdateMonitoring,
  pause_monitoring: toolPauseMonitoring,
  resume_monitoring: toolResumeMonitoring,
  stop_monitoring: toolStopMonitoring,
  get_status: toolGetStatus,
  list_snapshots: toolListSnapshots,
  list_alerts: toolListAlerts,
  clear_alerts: toolClearAlerts,
  delete_alert: toolDeleteAlert,
  get_frame: toolGetFrame,
  reload_camera: toolReloadCamera,
  clear_camera_cache: toolClearCameraCache,
  get_camera_credentials: toolGetCameraCredentials,
  frame_pump: toolFramePump,
  configure: toolConfigure,
  warm_webcam: toolWarmWebcam,
  show_overlay: toolShowOverlay,
  control_ptz: toolControlPtz,
  get_ptz_presets: toolGetPtzPresets
}

let initPromise: Promise<void> | null = null

// Orçamento total do restore: os PRIMEIROS comandos (ex.: configure do modal
// "Adicionar câmera") não podem esperar o restore inteiro — ele roda em
// background e o status/monitores convergem nos polls seguintes. Antes, um
// bridge de câmera lento no boot segurava todo comando por 4+ minutos.
const INIT_BUDGET_MS = 6000

function ensureInitialized(): Promise<void> {
  if (!initPromise) {
    // Recovery net começa IMEDIATAMENTE (não espera o restore): os watches de
    // webcam e os monitores de automação são mantidos mesmo com um restore
    // lento em background.
    void syncAutomationMonitors().catch(() => { })
    void (async () => {
      try {
        if (bridge) {
          const stored = ((await bridge.storage.get('ptz_endpoints')) || {}) as Record<string, CachedEndpoint>
          for (const [h, ep] of Object.entries(stored)) {
            const safeEndpoint = sanitizeCachedEndpoint(h, ep)
            if (safeEndpoint) setPtzCachedEndpoint(h, safeEndpoint)
          }
        }
      } catch { }
    })()
    setInterval(() => {
      void syncWebcamWatches().catch(() => { })
      void syncAutomationMonitors().catch(() => { })
      for (const camId of mjpegStreams.keys()) {
        evaluateRtspProfile(camId)
      }
    }, 5000)
    // TTL dos streams MJPEG/RTSP: derruba streams de câmeras IP sem consumidor
    // ativo (item A2) — não deixa ffmpeg/fetch contínuo vazando para sempre.
    // Roda a cada 10s para perceber stalls silenciosos de UDP rápido (o
    // reconnect interno limita re-tentativas; checagens baratas de memória).
    setInterval(() => {
      void sweepMjpegStreams().catch(() => { })
    }, 10000)
    initPromise = withTimeout(
      restoreMonitors().catch((err) => {
        bridge?.log(`[vision] restore failed: ${err instanceof Error ? err.message : String(err)}`)
      }),
      INIT_BUDGET_MS,
      'restoreMonitors'
    ).catch(() => { })
  }
  return initPromise
}

// Warmup do engine YOLO sob demanda. O carregamento no child bloqueia o
// event loop por ~10-60s na primeira vez, por isso o warmup nunca roda no
// boot: só quando alguma câmera tem monitor com detecção ou boxes ao vivo.
let warmupDone: Promise<void> | null = null

function startWarmup(): Promise<void> {
  if (!warmupDone) {
    logLifecycle('[vision] CV engine warmup started (loading YOLO model)...')
    let attempt: Promise<void>
    attempt = warmupEngine().then(
      () => {
        logLifecycle('[vision] CV engine warmup complete (YOLO ready)')
      },
      (err: unknown) => {
        logLifecycleError(`[vision] engine warmup failed: ${err instanceof Error ? err.message : String(err)}`)
        // Falha não pode cachear a promise resolvida para sempre: libera a
        // próxima tentativa (o next tick/pump volta a chamar startWarmup).
        if (warmupDone === attempt) warmupDone = null
      }
    )
    warmupDone = attempt
  }
  return warmupDone
}

/** Warm the engine only when there is real demand; otherwise stay idle. */
function startWarmupIfNeeded(): Promise<void> {
  if (!anyYoloDemand()) {
    scheduleEngineIdleShutdown()
    return Promise.resolve()
  }
  cancelEngineIdleShutdown()
  return startWarmup()
}

/**
 * Lifecycle logging: `bridge.log` is forwarded by the host at INFO level
 * (extension-host `case 'log'`), so regular milestones no longer need a
 * stderr mirror — stderr is mapped to ERROR by the host.
 */
function logLifecycle(message: string): void {
  bridge?.log(message)
}

/**
 * For genuine failures only: keeps the normal log channel and mirrors to
 * stderr, which the host surfaces at ERROR level in main.log and the app
 * log viewer. Never use it for routine milestones.
 */
function logLifecycleError(message: string): void {
  bridge?.log(message)
  if (typeof process.send === 'function') {
    try {
      console.error(message)
    } catch { }
  }
}

/**
 * Startup init — called by the worker process right after `ready`, so restored
 * monitors and webcam watches resume even if no page/chat tool call ever comes.
 */
export async function init(momai: MomaiBridge): Promise<void> {
  bridge = momai
  // Restore runs in background and never warms the YOLO engine by itself.
  // The engine spawns lazily on the first detection or live-boxes demand.
  void ensureInitialized().then(() => {
    void startWarmupIfNeeded()
  })
}

// Ferramentas de UI/stream que NUNCA dependem do modelo YOLO estar carregado.
// Não aguardar `startWarmup()` aqui elimina o gargalo de 10-60s ao abrir a aba
// MomAI Vision logo após o boot.
const NO_YOLO_WARMUP_TOOLS = new Set([
  'frame_pump',
  'get_frame',
  'capture_snapshot',
  'show_snapshot',
  'list_cameras',
  'get_status',
  'list_snapshots',
  'list_alerts',
  'configure',
  'warm_webcam',
  'reload_camera',
  'clear_camera_cache',
  'get_camera_credentials',
  'discover_cameras',
  'control_ptz',
  'get_ptz_presets'
])

export default {
  async execute(payload: { toolName?: string; args?: Record<string, unknown>; momai?: MomaiBridge }): Promise<unknown> {
    bridge = payload.momai || bridge
    const toolName = payload.toolName || ''
    const fn = tools[toolName]
    if (!fn) {
      return { ok: false, error: `unknown tool: ${toolName}` }
    }
    try {
      if (toolName === 'frame_pump') {
        // O frame_pump já possui grace curto + publicação SSE em background.
        // Bloqueá-lo no restore/warmup faz o timeout de 8 s da página vencer
        // antes de toolFramePump conseguir iniciar a inferência.
        void ensureInitialized()
        void startWarmupIfNeeded()
      } else if (NO_YOLO_WARMUP_TOOLS.has(toolName)) {
        await ensureInitialized()
        void startWarmupIfNeeded()
      } else {
        await ensureInitialized()
        await startWarmupIfNeeded()
      }
      const result = await fn((payload.args || {}) as any)
      // Tools may have created or removed demand (start/pause/stop/configure):
      // warm lazily when needed, or schedule the idle shutdown otherwise.
      if (toolName !== 'frame_pump') {
        void startWarmupIfNeeded()
      } else {
        scheduleEngineIdleShutdown()
      }
      return result
    } catch (err) {
      bridge?.log(`[vision] tool ${toolName} error: ${err instanceof Error ? err.message : String(err)}`)
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }
}

// Worker teardown: stop engine + RTSP/MJPEG streams when the process exits.
process.on('exit', () => {
  stopEngine('worker-exit')
  for (const camId of rtspSessions.keys()) {
    stopRtsp(camId)
  }
})

process.on('disconnect', () => {
  stopEngine('worker-disconnect')
  for (const camId of rtspSessions.keys()) {
    stopRtsp(camId)
  }
})
