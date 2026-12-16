import crypto from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import { normalizeUrlHost, validateCameraUrl, type UrlValidationResult } from './camera-url'
import { redactCameraUrl } from './rtsp-auth'

export type PtzDirection = 'up' | 'down' | 'left' | 'right' | 'zoom_in' | 'zoom_out'

export interface PtzVelocity {
  x: number
  y: number
  zoom?: number
}

export interface PtzPreset {
  token: string
  name: string
}

/**
 * Absolute PTZ coordinates reported by ONVIF `GetStatus`. Values are in the
 * camera's position space (usually normalized -1..1 for pan/tilt and zoom),
 * not degrees: mapping to degrees requires knowing the model's field of view.
 */
export interface PtzPosition {
  pan: number
  tilt: number
  zoom: number | null
  space?: string
}

export interface PtzMoveStatus {
  panTilt?: string
  zoom?: string
}

/** Bounded single-step movement. Short enough to be safe on any PTZ motor. */
export const PTZ_STEP_MIN_MS = 100
export const PTZ_STEP_MAX_MS = 5000
export const PTZ_STEP_DEFAULT_MS = 500

/** Clamps a requested step duration; the tool always auto-stops after it. */
export function clampStepDurationMs(value?: number): number {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return PTZ_STEP_DEFAULT_MS
  return Math.min(PTZ_STEP_MAX_MS, Math.max(PTZ_STEP_MIN_MS, Math.round(n)))
}

/** Teto de corpo das respostas SOAP ONVIF (10MB) — evita OOM por câmera hostil. */
export const ONVIF_MAX_RESPONSE_BYTES = 10 * 1024 * 1024

/** Orçamento total de um probe ONVIF (primário + todos os candidatos). */
export const PTZ_PROBE_TOTAL_BUDGET_MS = 6000
export const PTZ_PROBE_PRIMARY_TIMEOUT_MS = 2000
export const PTZ_PROBE_CANDIDATE_TIMEOUT_MS = 1500
const PTZ_STOP_CONFIRM_ATTEMPTS = 2
const PTZ_STOP_ATTEMPT_TIMEOUT_MS = 2500

// A camera without GetStatus would otherwise pay a SOAP timeout on every step.
// Cache the negative capability for a while; successes always clear it.
const PTZ_STATUS_UNSUPPORTED_TTL_MS = 10 * 60 * 1000
const ptzStatusUnsupportedUntil = new Map<string, number>()

/** Normaliza o host recebido (URL, host:porta ou IPv6) para comparação estável. */
export function normalizeOnvifHost(rawHost: string): string {
  const trimmed = String(rawHost || '').trim()
  if (!trimmed) return ''
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed)
      return normalizeUrlHost(u.hostname)
    } catch {
      return ''
    }
  }
  let candidate = trimmed
  if (candidate.startsWith('[')) {
    const close = candidate.indexOf(']')
    if (close > 0) return normalizeUrlHost(candidate.slice(1, close))
  }
  // Só remove :porta quando há um único ':' (IPv4/hostname:porta); IPv6 nu
  // tem múltiplos ':' e precisa permanecer intacto.
  if ((candidate.match(/:/g) || []).length === 1) {
    candidate = candidate.replace(/:\d+$/, '')
  }
  return normalizeUrlHost(candidate)
}

function formatHostForUrl(host: string): string {
  const clean = normalizeUrlHost(host)
  return clean.includes(':') ? `[${clean}]` : clean
}

/**
 * Valida um XAddr/serviceUrl ONVIF: esquema http/https, mesmo host da câmera
 * configurada e aprovação no validador de URL de câmera (SSRF).
 */
export function validateOnvifServiceUrl(
  rawUrl: string,
  expectedHost: string
): UrlValidationResult {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return { ok: false, error: 'URL ONVIF vazia' }
  }
  const trimmed = rawUrl.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, error: 'URL ONVIF inválida' }
  }
  const scheme = parsed.protocol.replace(/:$/, '').toLowerCase()
  if (scheme !== 'http' && scheme !== 'https') {
    return { ok: false, error: `esquema ONVIF não suportado: ${scheme}` }
  }
  const expected = normalizeOnvifHost(expectedHost)
  const actual = normalizeUrlHost(parsed.hostname)
  if (!expected || actual !== expected) {
    return { ok: false, error: `host ONVIF não permitido: ${actual || 'desconhecido'}` }
  }
  return validateCameraUrl(trimmed)
}

/**
 * Valida/normaliza um endpoint ONVIF antes de cachear ou persistir.
 * Retorna null quando serviceUrl (ou mediaUrl, se presente) é inválido.
 */
export function sanitizeCachedEndpoint(host: string, endpoint: unknown): CachedEndpoint | null {
  if (!endpoint || typeof endpoint !== 'object') return null
  const ep = endpoint as Partial<CachedEndpoint>
  if (typeof ep.serviceUrl !== 'string' || !validateOnvifServiceUrl(ep.serviceUrl, host).ok) {
    return null
  }
  let mediaUrl: string | undefined
  if (typeof ep.mediaUrl === 'string' && ep.mediaUrl.trim()) {
    const trimmedMedia = ep.mediaUrl.trim()
    if (validateOnvifServiceUrl(trimmedMedia, host).ok) mediaUrl = trimmedMedia
  }
  const profileToken =
    typeof ep.profileToken === 'string' && ep.profileToken.trim()
      ? ep.profileToken.trim()
      : 'IPCProfilesToken0'
  return {
    serviceUrl: ep.serviceUrl.trim(),
    profileToken,
    ...(mediaUrl ? { mediaUrl } : {})
  }
}

/**
 * Trunca e redige mensagens/trechos de resposta ONVIF antes de devolvê-los ao
 * chamador/modelo — evita prompt injection e vazamento de credenciais em URL.
 */
export function sanitizeOnvifErrorText(raw: unknown, maxLength = 120): string {
  if (raw === undefined || raw === null) return ''
  let text = String(raw)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/<[^>]*>/g, ' ')
  text = redactCameraUrl(text)
  text = text.replace(/\s+/g, ' ').trim()
  const limit = Math.max(8, maxLength)
  if (text.length > limit) return `${text.slice(0, limit - 1)}…`
  return text
}

/**
 * Converte uma direção nominal e velocidade (0.1 a 1.0) para vetores X/Y/Zoom padrão ONVIF.
 * ONVIF:
 * - X: -1.0 (esquerda) a +1.0 (direita)
 * - Y: -1.0 (baixo) a +1.0 (cima)
 * - Zoom: -1.0 (reduzir) a +1.0 (aproximar)
 */
export function directionToVelocity(direction: PtzDirection, speed = 0.5): PtzVelocity {
  const clamped = Math.max(0.1, Math.min(1.0, speed))
  switch (direction) {
    case 'up':
      return { x: 0, y: clamped }
    case 'down':
      return { x: 0, y: -clamped }
    case 'left':
      return { x: -clamped, y: 0 }
    case 'right':
      return { x: clamped, y: 0 }
    case 'zoom_in':
      return { x: 0, y: 0, zoom: clamped }
    case 'zoom_out':
      return { x: 0, y: 0, zoom: -clamped }
    default:
      return { x: 0, y: 0 }
  }
}

/**
 * Cria o cabeçalho WS-Security UsernameToken padrão ONVIF.
 * Formula: Digest = Base64(SHA1(Nonce + Created + Password))
 */
export function createWsSecurityHeader(
  username?: string,
  password?: string,
  now?: Date,
  customNonce?: Buffer
): string {
  if (!username) return ''

  const nonce = customNonce || crypto.randomBytes(16)
  const nonceBase64 = nonce.toString('base64')
  const created = (now || new Date()).toISOString()
  const pass = password || ''

  const hasher = crypto.createHash('sha1')
  hasher.update(nonce)
  hasher.update(Buffer.from(created, 'utf8'))
  hasher.update(Buffer.from(pass, 'utf8'))
  const digestBase64 = hasher.digest('base64')

  return `
    <wsse:Security xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd" xmlns:wsu="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">
      <wsse:UsernameToken>
        <wsse:Username>${escapeXml(username)}</wsse:Username>
        <wsse:Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">${digestBase64}</wsse:Password>
        <wsse:Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">${nonceBase64}</wsse:Nonce>
        <wsu:Created>${created}</wsu:Created>
      </wsse:UsernameToken>
    </wsse:Security>`
}

export function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/**
 * Envelope SOAP 1.2 padrão compatível com dispositivos ONVIF.
 */
export function wrapSoapEnvelope(bodyXml: string, securityHeaderXml = ''): string {
  const headerContent = securityHeaderXml.trim()
  const headerBlock = headerContent ? `<s:Header>${headerContent}</s:Header>` : '<s:Header/>'

  return `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl" xmlns:tt="http://www.onvif.org/ver10/schema" xmlns:trt="http://www.onvif.org/ver10/media/wsdl" xmlns:tds="http://www.onvif.org/ver10/device/wsdl">
  ${headerBlock}
  <s:Body>
    ${bodyXml}
  </s:Body>
</s:Envelope>`
}

/**
 * Monta requisição GetCapabilities para descobrir os endpoints de PTZ e Media.
 */
export function buildGetCapabilitiesEnvelope(username?: string, password?: string): string {
  const header = createWsSecurityHeader(username, password)
  const body = `<tds:GetCapabilities/>`
  return wrapSoapEnvelope(body, header)
}

/**
 * Monta requisição GetProfiles para obter os tokens dos perfis de mídia.
 */
export function buildGetProfilesEnvelope(username?: string, password?: string): string {
  const header = createWsSecurityHeader(username, password)
  const body = `<trt:GetProfiles/>`
  return wrapSoapEnvelope(body, header)
}

/**
 * Monta a requisição ContinuousMove para iniciar o movimento da câmera.
 */
export function buildContinuousMoveEnvelope(params: {
  profileToken: string
  velocity: PtzVelocity
  timeout?: number
  username?: string
  password?: string
}): string {
  const { profileToken, velocity, timeout, username, password } = params
  const header = createWsSecurityHeader(username, password)
  const zoomPart = velocity.zoom !== undefined ? `<tt:Zoom x="${velocity.zoom}"/>` : ''
  const timeoutPart = timeout && timeout > 0 ? `<tptz:Timeout>PT${timeout}S</tptz:Timeout>` : ''

  const body = `
    <tptz:ContinuousMove>
      <tptz:ProfileToken>${escapeXml(profileToken)}</tptz:ProfileToken>
      <tptz:Velocity>
        <tt:PanTilt x="${velocity.x}" y="${velocity.y}"/>
        ${zoomPart}
      </tptz:Velocity>
      ${timeoutPart}
    </tptz:ContinuousMove>`

  return wrapSoapEnvelope(body, header)
}

/**
 * Monta a requisição Stop para parar o movimento da câmera.
 */
export function buildStopEnvelope(params: {
  profileToken: string
  panTilt?: boolean
  zoom?: boolean
  username?: string
  password?: string
}): string {
  const { profileToken, panTilt = true, zoom = true, username, password } = params
  const header = createWsSecurityHeader(username, password)

  const body = `
    <tptz:Stop>
      <tptz:ProfileToken>${escapeXml(profileToken)}</tptz:ProfileToken>
      <tptz:PanTilt>${panTilt ? 'true' : 'false'}</tptz:PanTilt>
      <tptz:Zoom>${zoom ? 'true' : 'false'}</tptz:Zoom>
    </tptz:Stop>`

  return wrapSoapEnvelope(body, header)
}

/**
 * Monta a requisição GotoHomePosition (Reposição do PTZ).
 */
export function buildGotoHomeEnvelope(params: {
  profileToken: string
  username?: string
  password?: string
}): string {
  const { profileToken, username, password } = params
  const header = createWsSecurityHeader(username, password)

  const body = `
    <tptz:GotoHomePosition>
      <tptz:ProfileToken>${escapeXml(profileToken)}</tptz:ProfileToken>
    </tptz:GotoHomePosition>`

  return wrapSoapEnvelope(body, header)
}

/**
 * Monta a requisição GetPresets (Locais / Posições salvas).
 */
export function buildGetPresetsEnvelope(params: {
  profileToken: string
  username?: string
  password?: string
}): string {
  const { profileToken, username, password } = params
  const header = createWsSecurityHeader(username, password)

  const body = `
    <tptz:GetPresets>
      <tptz:ProfileToken>${escapeXml(profileToken)}</tptz:ProfileToken>
    </tptz:GetPresets>`

  return wrapSoapEnvelope(body, header)
}

/**
 * Monta a requisição GetStatus para ler a posição absoluta (pan/tilt/zoom).
 */
export function buildGetStatusEnvelope(params: {
  profileToken: string
  username?: string
  password?: string
}): string {
  const { profileToken, username, password } = params
  const header = createWsSecurityHeader(username, password)
  const body = `
    <tptz:GetStatus>
      <tptz:ProfileToken>${escapeXml(profileToken)}</tptz:ProfileToken>
    </tptz:GetStatus>`
  return wrapSoapEnvelope(body, header)
}

/**
 * Monta a requisição GotoPreset para mover para um local salvo.
 */
export function buildGotoPresetEnvelope(params: {
  profileToken: string
  presetToken: string
  username?: string
  password?: string
}): string {
  const { profileToken, presetToken, username, password } = params
  const header = createWsSecurityHeader(username, password)

  const body = `
    <tptz:GotoPreset>
      <tptz:ProfileToken>${escapeXml(profileToken)}</tptz:ProfileToken>
      <tptz:PresetToken>${escapeXml(presetToken)}</tptz:PresetToken>
    </tptz:GotoPreset>`

  return wrapSoapEnvelope(body, header)
}

/**
 * Extrai tokens de perfis de mídia ONVIF (ex: Profile_1, IPCProfilesToken0, etc.)
 */
export function parseOnvifProfiles(xml: string): string[] {
  if (!xml) return []
  const tokens: string[] = []
  const matches = xml.matchAll(/<[^>]*:?Profiles\b[^>]*\btoken="([^"]+)"/gi)
  for (const m of matches) {
    if (m[1] && !tokens.includes(m[1])) {
      tokens.push(m[1])
    }
  }
  return tokens
}

/**
 * Extrai a lista de Presets de uma resposta ONVIF GetPresetsResponse.
 */
export function parseOnvifPresets(xml: string): PtzPreset[] {
  if (!xml) return []
  const presets: PtzPreset[] = []

  const presetBlocks = xml.match(/<(?:\w+:)?Preset\b[^>]*>[\s\S]*?<\/(?:\w+:)?Preset>/gi) || []
  for (const block of presetBlocks) {
    const tokenMatch = block.match(/\btoken="([^"]+)"/i)
    const nameMatch = block.match(/<(?:\w+:)?Name[^>]*>([^<]+)<\/(?:\w+:)?Name>/i)
    if (tokenMatch) {
      const token = tokenMatch[1]
      const name = nameMatch ? nameMatch[1].trim() : `Posição ${token}`
      presets.push({ token, name })
    }
  }

  return presets
}

function readXmlAttr(attrs: string, name: string): string | undefined {
  const match = attrs.match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`, 'i'))
  return match ? match[1] : undefined
}

function roundPosition(value: number): number {
  return Math.round(value * 10000) / 10000
}

/**
 * Parses an ONVIF GetStatusResponse into absolute pan/tilt/zoom coordinates.
 * Returns null when the camera did not report a Position block.
 */
export function parsePtzStatus(
  xml: string
): { position: PtzPosition; moveStatus?: PtzMoveStatus } | null {
  if (!xml) return null
  const positionBlock = xml.match(
    /<(?:\w+:)?Position\b[^>]*>([\s\S]*?)<\/(?:\w+:)?Position>/i
  )?.[1]
  if (!positionBlock) return null

  const panTiltAttrs =
    positionBlock.match(/<(?:\w+:)?PanTilt\b([^>]*)\/?>/i)?.[1] || ''
  const pan = Number(readXmlAttr(panTiltAttrs, 'x'))
  const tilt = Number(readXmlAttr(panTiltAttrs, 'y'))
  if (!Number.isFinite(pan) || !Number.isFinite(tilt)) return null

  const zoomAttrs = positionBlock.match(/<(?:\w+:)?Zoom\b([^>]*)\/?>/i)?.[1] || ''
  const zoomRaw = readXmlAttr(zoomAttrs, 'x')
  const zoom = zoomRaw !== undefined ? Number(zoomRaw) : NaN
  const space = readXmlAttr(panTiltAttrs, 'space')

  const moveStatusBlock =
    xml.match(/<(?:\w+:)?MoveStatus\b[^>]*>([\s\S]*?)<\/(?:\w+:)?MoveStatus>/i)?.[1] || ''
  const panTiltStatus = moveStatusBlock
    .match(/<(?:\w+:)?PanTilt\b[^>]*>([^<]*)<\/(?:\w+:)?PanTilt>/i)?.[1]
    ?.trim()
  const zoomStatus = moveStatusBlock
    .match(/<(?:\w+:)?Zoom\b[^>]*>([^<]*)<\/(?:\w+:)?Zoom>/i)?.[1]
    ?.trim()
  const moveStatus: PtzMoveStatus | undefined =
    panTiltStatus || zoomStatus
      ? {
          ...(panTiltStatus ? { panTilt: panTiltStatus } : {}),
          ...(zoomStatus ? { zoom: zoomStatus } : {})
        }
      : undefined

  return {
    position: {
      pan: roundPosition(pan),
      tilt: roundPosition(tilt),
      zoom: Number.isFinite(zoom) ? roundPosition(zoom) : null,
      ...(space ? { space } : {})
    },
    ...(moveStatus ? { moveStatus } : {})
  }
}

/**
 * Lê a posição absoluta atual da câmera via ONVIF GetStatus.
 */
export async function fetchPtzStatus(
  endpoint: { serviceUrl: string; profileToken: string },
  username?: string,
  password?: string
): Promise<{
  ok: boolean
  position?: PtzPosition
  moveStatus?: PtzMoveStatus
  unsupported?: boolean
  error?: string
}> {
  if (!endpoint?.serviceUrl) return { ok: false, error: 'Serviço ONVIF PTZ não encontrado' }
  let statusScheme = ''
  try {
    statusScheme = new URL(endpoint.serviceUrl).protocol.replace(/:$/, '').toLowerCase()
  } catch {}
  const urlValidation = validateCameraUrl(endpoint.serviceUrl)
  if (!urlValidation.ok || (statusScheme !== 'http' && statusScheme !== 'https')) {
    return {
      ok: false,
      error: `Endpoint ONVIF bloqueado: ${urlValidation.ok ? `esquema não suportado: ${statusScheme}` : urlValidation.error}`
    }
  }
  const cachedUntil = ptzStatusUnsupportedUntil.get(endpoint.serviceUrl) || 0
  if (Date.now() < cachedUntil) {
    return { ok: false, unsupported: true, error: 'Câmera não expõe posição PTZ (GetStatus)' }
  }
  const envelope = buildGetStatusEnvelope({
    profileToken: endpoint.profileToken,
    username,
    password
  })
  const res = await sendOnvifSoap(endpoint.serviceUrl, envelope, 2500)
  if (!res.ok && !res.body.includes('GetStatusResponse')) {
    if (/NotSupported|ActionNotSupported|<(?:\w+:)?Fault\b/i.test(res.body)) {
      ptzStatusUnsupportedUntil.set(
        endpoint.serviceUrl,
        Date.now() + PTZ_STATUS_UNSUPPORTED_TTL_MS
      )
    }
    const detail = sanitizeOnvifErrorText(res.body) || (res.status ? `status ${res.status}` : res.error || 'sem resposta')
    return { ok: false, error: `Falha ao ler posição PTZ: ${detail}` }
  }
  const parsed = parsePtzStatus(res.body)
  if (!parsed) {
    ptzStatusUnsupportedUntil.set(
      endpoint.serviceUrl,
      Date.now() + PTZ_STATUS_UNSUPPORTED_TTL_MS
    )
    return { ok: false, unsupported: true, error: 'Câmera não expõe posição PTZ (GetStatus)' }
  }
  ptzStatusUnsupportedUntil.delete(endpoint.serviceUrl)
  return { ok: true, ...parsed }
}

/**
 * Extrai a URL do serviço PTZ e Media a partir da resposta do GetCapabilities.
 */
export function parseCapabilitiesEndpoints(
  xml: string,
  allowedHost?: string
): { ptzUrl?: string; mediaUrl?: string } {
  if (!xml) return {}
  let ptzUrl: string | undefined
  let mediaUrl: string | undefined

  // Extrai <tt:PTZ><tt:XAddr>...</tt:XAddr></tt:PTZ>
  const ptzMatch = xml.match(/<[^>]*:?PTZ[^>]*>[\s\S]*?<[^>]*:?XAddr[^>]*>([^<]+)<\/[^>]*:?XAddr>/i)
  if (ptzMatch) {
    ptzUrl = ptzMatch[1].trim()
  }

  // Extrai <tt:Media><tt:XAddr>...</tt:XAddr></tt:Media>
  const mediaMatch = xml.match(/<[^>]*:?Media[^>]*>[\s\S]*?<[^>]*:?XAddr[^>]*>([^<]+)<\/[^>]*:?XAddr>/i)
  if (mediaMatch) {
    mediaUrl = mediaMatch[1].trim()
  }

  if (allowedHost !== undefined) {
    if (ptzUrl && !validateOnvifServiceUrl(ptzUrl, allowedHost).ok) ptzUrl = undefined
    if (mediaUrl && !validateOnvifServiceUrl(mediaUrl, allowedHost).ok) mediaUrl = undefined
  }

  return { ptzUrl, mediaUrl }
}

/**
 * Gera lista de URLs candidatas para o endpoint ONVIF de uma câmera na rede local.
 * Prioriza porta 5000 (câmeras Yoosee/comuns), depois 8000, 80, 8080, 8899, 2020.
 * Com `preferHttps`, todos os candidatos HTTPS vêm antes dos HTTP (câmera/XAddr HTTPS).
 */
export function resolvePtzCandidateUrls(
  host: string,
  port?: number,
  preferHttps = false
): string[] {
  const cleanHost = normalizeOnvifHost(host)
  if (!cleanHost) return []
  const urlHost = formatHostForUrl(cleanHost)
  const useHttps = preferHttps || /^https:\/\//i.test(String(host).trim())

  const preferredPorts = [5000, 8000, 80, 8080, 8899, 2020]
  if (port && !preferredPorts.includes(port)) {
    preferredPorts.unshift(port)
  }

  const paths = ['/onvif/device_service', '/onvif/deviceio_service', '/onvif/ptz_service']
  const schemes = useHttps ? ['https', 'http'] : ['http']
  const urls: string[] = []
  for (const scheme of schemes) {
    for (const p of preferredPorts) {
      for (const path of paths) {
        urls.push(`${scheme}://${urlHost}:${p}${path}`)
      }
    }
  }

  return urls
}

export interface OnvifSoapResponse {
  ok: boolean
  status: number
  body: string
  /** Requisição chegou a ser entregue ao socket/câmera. */
  sent?: boolean
  /** Resposta HTTP/SOAP 2xx efetivamente recebida (não fast-ack). */
  confirmed?: boolean
  error?: string
}

/**
 * Envia uma requisição SOAP usando node:http com agent: false e Connection: close.
 * Não reutiliza sockets, evitando quebras de conexão em microcontroladores de câmeras IP.
 *
 * Tem deadline total (AbortController + timer), teto de corpo com cancelamento,
 * handler para erro/aborto da resposta e separa "enviado" (fast-ack no finish)
 * de "confirmado" (resposta 2xx realmente lida).
 */
export function sendOnvifSoap(
  urlStr: string,
  xml: string,
  timeoutMs = 4000,
  fastAcknowledge = false
): Promise<OnvifSoapResponse> {
  return new Promise((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let activeReq: http.ClientRequest | undefined
    let activeRes: http.IncomingMessage | undefined
    let requestFlushed = false

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
    }
    const safeResolve = (val: OnvifSoapResponse) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(val)
    }
    const destroyActive = () => {
      try { activeRes?.destroy?.() } catch {}
      try { activeReq?.destroy?.() } catch {}
    }

    try {
      const u = new URL(urlStr)
      const isHttps = u.protocol === 'https:'
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        safeResolve({
          ok: false,
          status: 0,
          body: `Esquema ONVIF não suportado: ${u.protocol.replace(/:$/, '')}`,
          error: 'unsupported_scheme',
          sent: false,
          confirmed: false
        })
        return
      }
      const client = isHttps ? https : http
      const port = u.port ? parseInt(u.port, 10) : isHttps ? 443 : 80
      const abortController = new AbortController()
      const hostname = u.hostname.replace(/^\[|\]$/g, '')

      const req = client.request(
        {
          hostname,
          port,
          path: `${u.pathname}${u.search}`,
          method: 'POST',
          agent: false, // Sem socket pooling: conexão nova a cada chamada
          signal: abortController.signal,
          headers: {
            'Content-Type': 'application/soap+xml; charset=utf-8',
            'Content-Length': Buffer.byteLength(xml),
            Connection: 'close',
            'User-Agent': 'MomAI-Vision-PTZ/1.0'
          }
        },
        (res) => {
          activeRes = res
          const status = res.statusCode || 0
          res.on('error', (err: any) => {
            safeResolve({
              ok: false,
              status,
              body: sanitizeOnvifErrorText(err?.message || 'Erro na resposta ONVIF', 200),
              error: 'response_error',
              sent: true,
              confirmed: false
            })
          })
          res.on('aborted', () => {
            safeResolve({
              ok: false,
              status,
              body: 'Resposta ONVIF abortada pela câmera',
              error: 'response_aborted',
              sent: true,
              confirmed: false
            })
          })
          if (fastAcknowledge) {
            try {
              if (typeof res.resume === 'function') res.resume()
            } catch {}
            const ok = status >= 200 && status < 300
            safeResolve({
              ok,
              status: status || (ok ? 200 : 0),
              body: ok
                ? '<SOAP-ENV:Response acknowledged="fast"/>'
                : '<SOAP-ENV:Response acknowledged="rejected"/>',
              sent: true,
              confirmed: ok,
              ...(ok ? {} : { error: 'http_status' })
            })
            return
          }

          const contentLength = Number(res.headers?.['content-length'] ?? '')
          if (Number.isFinite(contentLength) && contentLength > ONVIF_MAX_RESPONSE_BYTES) {
            safeResolve({
              ok: false,
              status,
              body: 'Resposta ONVIF excedeu o limite de tamanho',
              error: 'body_too_large',
              sent: true,
              confirmed: false
            })
            destroyActive()
            return
          }

          const chunks: Buffer[] = []
          let totalBytes = 0
          let ended = false
          res.on('data', (chunk: Buffer | string) => {
            if (settled || ended) return
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
            totalBytes += buf.byteLength
            if (totalBytes > ONVIF_MAX_RESPONSE_BYTES) {
              safeResolve({
                ok: false,
                status,
                body: 'Resposta ONVIF excedeu o limite de tamanho',
                error: 'body_too_large',
                sent: true,
                confirmed: false
              })
              destroyActive()
              return
            }
            chunks.push(buf)
          })
          res.on('end', () => {
            ended = true
            if (settled) return
            const body = Buffer.concat(chunks).toString('utf8')
            const ok = status >= 200 && status < 300
            safeResolve({
              ok,
              status,
              body,
              sent: true,
              confirmed: ok,
              ...(ok ? {} : { error: 'http_status' })
            })
          })
          res.on('close', () => {
            if (!ended && !settled) {
              safeResolve({
                ok: false,
                status,
                body: 'Resposta ONVIF encerrada antes do fim',
                error: 'response_closed',
                sent: true,
                confirmed: false
              })
            }
          })
        }
      )
      activeReq = req

      req.on('finish', () => {
        requestFlushed = true
        if (fastAcknowledge) {
          // TCP flush: comandamos o envio, mas ainda não há confirmação da câmera.
          safeResolve({
            ok: true,
            status: 200,
            body: '<SOAP-ENV:Response acknowledged="sent"/>',
            sent: true,
            confirmed: false
          })
        }
      })

      req.on('error', (err: any) => {
        const code = String(err?.code || '')
        const message = String(err?.message || err || 'Erro ONVIF')
        if (code === 'ECONNRESET' || message.includes('socket hang up')) {
          safeResolve({
            ok: false,
            status: 0,
            body: 'Conexão encerrada pela câmera',
            error: 'reset',
            sent: true,
            confirmed: false
          })
        } else if (!settled) {
          safeResolve({
            ok: false,
            status: 0,
            body: sanitizeOnvifErrorText(message, 200),
            error: code === 'ABORT_ERR' ? 'timeout' : 'network',
            sent: requestFlushed,
            confirmed: false
          })
        }
      })

      timer = setTimeout(() => {
        safeResolve({
          ok: false,
          status: 0,
          body: 'Timeout na requisição ONVIF',
          error: 'timeout',
          sent: false,
          confirmed: false
        })
        destroyActive()
        try { abortController.abort() } catch {}
      }, Math.max(1, timeoutMs))

      req.write(xml)
      req.end()
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      cleanup()
      resolve({
        ok: false,
        status: 0,
        body: sanitizeOnvifErrorText(message, 200),
        error: 'network',
        sent: false,
        confirmed: false
      })
    }
  })
}

export interface PtzCommandOptions {
  host: string
  action: 'move' | 'step' | 'stop' | 'home' | 'preset' | 'status' | 'warmup'
  direction?: PtzDirection
  speed?: number
  /** Bounded move duration for `step`; clamped to PTZ_STEP_MIN/MAX_MS. */
  durationMs?: number
  presetToken?: string
  username?: string
  password?: string
  customServiceUrl?: string
  customProfileToken?: string
  /** Preserva HTTPS quando a câmera configurada usa https://. */
  preferHttps?: boolean
}

export interface PtzDispatchedResult {
  ok: boolean
  action: string
  error?: string
  serviceUrl?: string
  profileToken?: string
  durationMs?: number
  stopped?: boolean
  /** Comando foi efetivamente entregue (fast-ack/envio), mesmo sem resposta SOAP. */
  sent?: boolean
  /** Resposta 2xx/SOAP confirmada pela câmera. */
  confirmed?: boolean
  position?: PtzPosition | null
  positionSupported?: boolean
  moveStatus?: PtzMoveStatus
}

export interface CachedEndpoint {
  serviceUrl: string
  profileToken: string
  mediaUrl?: string
}

const ptzEndpointCache = new Map<string, CachedEndpoint>()
const ptzProbeInFlight = new Map<string, Promise<CachedEndpoint | null>>()

export function setPtzCachedEndpoint(host: string, endpoint: CachedEndpoint): void {
  if (!host) return
  const clean = sanitizeCachedEndpoint(host, endpoint)
  if (clean) ptzEndpointCache.set(host, clean)
}

export function getAllPtzCachedEndpoints(): Record<string, CachedEndpoint> {
  const result: Record<string, CachedEndpoint> = {}
  for (const [k, v] of ptzEndpointCache.entries()) {
    result[k] = v
  }
  return result
}

export function clearPtzCache(host?: string): void {
  if (host) {
    const endpoint = ptzEndpointCache.get(host)
    if (endpoint) ptzStatusUnsupportedUntil.delete(endpoint.serviceUrl)
    ptzEndpointCache.delete(host)
  } else {
    ptzEndpointCache.clear()
    ptzStatusUnsupportedUntil.clear()
    ptzProbeInFlight.clear()
  }
}

async function probePtzEndpoint(
  host: string,
  username: string | undefined,
  password: string | undefined,
  preferHttps: boolean
): Promise<CachedEndpoint | null> {
  const cleanHost = normalizeOnvifHost(host)
  if (!cleanHost) return null
  const urlHost = formatHostForUrl(cleanHost)
  const deadline = Date.now() + PTZ_PROBE_TOTAL_BUDGET_MS
  const remaining = () => deadline - Date.now()
  const capEnvelope = buildGetCapabilitiesEnvelope(username, password)

  const handleCapabilities = (body: string, probedUrl: string): CachedEndpoint => {
    const endpoints = parseCapabilitiesEndpoints(body, cleanHost)
    let serviceUrl =
      endpoints.ptzUrl && validateOnvifServiceUrl(endpoints.ptzUrl, cleanHost).ok
        ? endpoints.ptzUrl
        : probedUrl
    let mediaUrl =
      endpoints.mediaUrl && validateOnvifServiceUrl(endpoints.mediaUrl, cleanHost).ok
        ? endpoints.mediaUrl
        : undefined
    // Câmera configurada em HTTPS não deve ser rebaixada para HTTP só porque
    // o XAddr veio em claro; preserva o esquema seguro no mesmo host/porta.
    if (preferHttps && serviceUrl.startsWith('http://')) {
      const upgraded = `https://${serviceUrl.slice('http://'.length)}`
      if (validateOnvifServiceUrl(upgraded, cleanHost).ok) serviceUrl = upgraded
    }
    if (preferHttps && mediaUrl?.startsWith('http://')) {
      const upgraded = `https://${mediaUrl.slice('http://'.length)}`
      if (validateOnvifServiceUrl(upgraded, cleanHost).ok) mediaUrl = upgraded
    }
    const entry: CachedEndpoint = {
      serviceUrl,
      profileToken: 'IPCProfilesToken0',
      ...(mediaUrl ? { mediaUrl } : {})
    }
    const cleanEntry = sanitizeCachedEndpoint(host, entry) ?? entry
    ptzEndpointCache.set(host, cleanEntry)

    if (mediaUrl) {
      void (async () => {
        try {
          const profEnvelope = buildGetProfilesEnvelope(username, password)
          const profRes = await sendOnvifSoap(mediaUrl, profEnvelope, 1500)
          if (profRes.ok) {
            const foundTokens = parseOnvifProfiles(profRes.body)
            if (foundTokens.length > 0 && foundTokens[0] !== cleanEntry.profileToken) {
              cleanEntry.profileToken = foundTokens[0]
            }
          }
        } catch {}
      })()
    }
    return cleanEntry
  }

  const schemes = preferHttps ? ['https', 'http'] : ['http']
  const primaryUrl = `${schemes[0]}://${urlHost}:5000/onvif/device_service`

  // 1. Testa primeiramente o endpoint mais comum (porta 5000) sem sobrecarregar a câmera
  const primaryTimeout = Math.min(PTZ_PROBE_PRIMARY_TIMEOUT_MS, Math.max(0, remaining()))
  if (primaryTimeout > 0) {
    const primaryRes = await sendOnvifSoap(primaryUrl, capEnvelope, primaryTimeout)
    if (primaryRes.ok && primaryRes.body.includes('Capabilities')) {
      return handleCapabilities(primaryRes.body, primaryUrl)
    }
  }

  // 2. Candidatos em série, respeitando o orçamento total do probe
  const candidates = resolvePtzCandidateUrls(cleanHost, undefined, preferHttps).filter(
    (url) => url !== primaryUrl
  )
  for (const url of candidates) {
    const left = remaining()
    if (left <= 0) break
    const timeout = Math.min(PTZ_PROBE_CANDIDATE_TIMEOUT_MS, left)
    const res = await sendOnvifSoap(url, capEnvelope, timeout)
    if (res.ok && res.body.includes('Capabilities')) {
      return handleCapabilities(res.body, url)
    }
  }

  // Fallback rápido na porta 5000 — NÃO é cacheado: sem confirmação da câmera,
  // uma falha transitória deixaria o PTZ quebrado até reiniciar o worker.
  const fallback: CachedEndpoint = {
    serviceUrl: `${preferHttps ? 'https' : 'http'}://${urlHost}:5000/onvif/deviceio_service`,
    profileToken: 'IPCProfilesToken0'
  }
  return validateOnvifServiceUrl(fallback.serviceUrl, cleanHost).ok ? fallback : null
}

/**
 * Descobre o endpoint ONVIF PTZ de alta performance para o host fornecido via GetCapabilities.
 * Retorna imediatamente com token default IPCProfilesToken0 sem bloquear em GetProfiles.
 * Probes concorrentes do mesmo host compartilham a mesma promise e o resultado
 * de fallback não confirmado não fica cacheado.
 */
export async function resolveOrProbePtzEndpoint(
  host: string,
  username?: string,
  password?: string,
  options?: { preferHttps?: boolean }
): Promise<CachedEndpoint | null> {
  const preferHttps =
    Boolean(options?.preferHttps) || /^https:\/\//i.test(String(host).trim())
  const cached = ptzEndpointCache.get(host)
  if (cached) {
    // Cache HTTP criado por um probe sem preferência (ex.: prewarm) não pode
    // rebaixar uma câmera configurada em HTTPS: ignora e reproba em HTTPS.
    if (!preferHttps || cached.serviceUrl.startsWith('https://')) return cached
  }

  const cleanHost = normalizeOnvifHost(host)
  if (!cleanHost) return null
  const key = `${cleanHost}|${preferHttps ? 'https' : 'default'}`
  const inFlight = ptzProbeInFlight.get(key)
  if (inFlight) return inFlight

  let promise: Promise<CachedEndpoint | null>
  promise = probePtzEndpoint(host, username, password, preferHttps).finally(() => {
    if (ptzProbeInFlight.get(key) === promise) ptzProbeInFlight.delete(key)
  })
  ptzProbeInFlight.set(key, promise)
  return promise
}

interface StopMovementResult {
  stopped: boolean
  status: Awaited<ReturnType<typeof fetchPtzStatus>> | null
  error?: string
}

/**
 * Para o movimento repetindo o ContinuousMove zero-velocity e só considera
 * parado quando a câmera confirma (2xx sem SOAP Fault) ou quando GetStatus
 * reporta MoveStatus IDLE. Câmeras que só respondem/encerram o socket após o
 * comando continuam cobertas pela repetição + verificação de status.
 */
async function stopPtzMovement(
  serviceUrl: string,
  profileToken: string,
  username?: string,
  password?: string
): Promise<StopMovementResult> {
  const stopEnvelope = buildContinuousMoveEnvelope({
    profileToken,
    velocity: { x: 0, y: 0 },
    username,
    password
  })
  let lastErrorBody = ''
  for (let attempt = 0; attempt < PTZ_STOP_CONFIRM_ATTEMPTS; attempt++) {
    const stopRes = await sendOnvifSoap(serviceUrl, stopEnvelope, PTZ_STOP_ATTEMPT_TIMEOUT_MS)
    const hasSoapFault = /<(?:[\w-]+:)?Fault\b/i.test(stopRes.body)
    if (
      stopRes.ok &&
      !hasSoapFault &&
      (stopRes.confirmed !== false ||
        stopRes.body.includes('ContinuousMoveResponse') ||
        stopRes.body.includes('StopResponse'))
    ) {
      return { stopped: true, status: null }
    }
    lastErrorBody = stopRes.body
  }

  const status = await fetchPtzStatus({ serviceUrl, profileToken }, username, password).catch(
    () => null
  )
  if (status?.ok && status.moveStatus) {
    const states = [status.moveStatus.panTilt, status.moveStatus.zoom].filter(
      (value): value is string => typeof value === 'string' && value.length > 0
    )
    if (states.length > 0 && states.every((state) => state.toUpperCase() === 'IDLE')) {
      return { stopped: true, status }
    }
  }
  const detail = sanitizeOnvifErrorText(lastErrorBody)
  return {
    stopped: false,
    status,
    error: `Falha ao confirmar parada do movimento PTZ${detail ? `: ${detail}` : ''}`
  }
}

const ptzHostCommandQueues = new Map<string, Promise<unknown>>()

/** Serializa comandos PTZ por host/câmera para não entrelaçar move/stop. */
function serializePtzHost<T>(host: string, task: () => Promise<T>): Promise<T> {
  const key = normalizeOnvifHost(host) || host.trim() || 'default'
  const previous = ptzHostCommandQueues.get(key) ?? Promise.resolve()
  const run = previous.then(task, task)
  const settled = run.then(
    () => undefined,
    () => undefined
  )
  ptzHostCommandQueues.set(key, settled)
  void settled.finally(() => {
    if (ptzHostCommandQueues.get(key) === settled) ptzHostCommandQueues.delete(key)
  })
  return run
}

/**
 * Despacha um comando PTZ completo para a câmera IP (serializado por host).
 */
export function dispatchPtzCommand(options: PtzCommandOptions): Promise<PtzDispatchedResult> {
  const action = (options?.action || 'move') as PtzCommandOptions['action']
  if (!options?.host) {
    return Promise.resolve({ ok: false, action, error: 'Host da câmera não fornecido' })
  }
  return serializePtzHost(options.host, () => dispatchPtzCommandUnlocked(options))
}

async function dispatchPtzCommandUnlocked(
  options: PtzCommandOptions
): Promise<PtzDispatchedResult> {
  const { host, action, direction = 'up', speed = 0.5, presetToken, username, password } = options

  let endpoint: CachedEndpoint | null
  if (options.customServiceUrl) {
    const validation = validateOnvifServiceUrl(options.customServiceUrl, host)
    if (!validation.ok) {
      return { ok: false, action, error: `Endpoint ONVIF bloqueado: ${validation.error}` }
    }
    endpoint = {
      serviceUrl: options.customServiceUrl.trim(),
      profileToken: options.customProfileToken || 'IPCProfilesToken0'
    }
  } else {
    endpoint = await resolveOrProbePtzEndpoint(host, username, password, {
      preferHttps: options.preferHttps
    })
  }

  if (!endpoint) {
    return { ok: false, action, error: 'Serviço ONVIF PTZ não encontrado' }
  }
  const serviceValidation = validateOnvifServiceUrl(endpoint.serviceUrl, host)
  if (!serviceValidation.ok) {
    return { ok: false, action, error: `Endpoint ONVIF bloqueado: ${serviceValidation.error}` }
  }

  if (action === 'warmup') {
    return { ok: true, action: 'warmup', serviceUrl: endpoint.serviceUrl, profileToken: endpoint.profileToken }
  }

  const { serviceUrl, profileToken } = endpoint

  if (action === 'status') {
    const status = await fetchPtzStatus({ serviceUrl, profileToken }, username, password)
    if (!status.ok) {
      return {
        ok: false,
        action,
        error: status.error || 'Posição PTZ indisponível',
        serviceUrl,
        profileToken
      }
    }
    return {
      ok: true,
      action,
      serviceUrl,
      profileToken,
      position: status.position ?? null,
      positionSupported: true,
      ...(status.moveStatus ? { moveStatus: status.moveStatus } : {})
    }
  }

  if (action === 'stop') {
    const stop = await stopPtzMovement(serviceUrl, profileToken, username, password)
    if (!stop.stopped) {
      return {
        ok: false,
        action,
        error: stop.error || 'Falha ao confirmar parada do movimento PTZ',
        serviceUrl,
        profileToken,
        stopped: false,
        sent: true,
        confirmed: false
      }
    }
    return { ok: true, action, serviceUrl, profileToken, stopped: true, sent: true, confirmed: true }
  }

  if (action === 'step') {
    // Bounded single step: start moving, wait the requested duration and always
    // stop. Relying only on the camera's ContinuousMove Timeout is unsafe — many
    // firmwares ignore it and the motor would keep running indefinitely.
    const durationMs = clampStepDurationMs(options.durationMs)
    const moveEnvelope = buildContinuousMoveEnvelope({
      profileToken,
      velocity: directionToVelocity(direction, speed),
      username,
      password
    })
    const moveRes = await sendOnvifSoap(serviceUrl, moveEnvelope, 4000)
    // Câmeras que fecham o socket (ECONNRESET) após receber o move são aceitas
    // como "enviado"; o que importa é confirmar a parada em seguida.
    if (!moveRes.ok && !(moveRes.sent && moveRes.error === 'reset')) {
      const detail = sanitizeOnvifErrorText(moveRes.body) || moveRes.error || 'sem resposta'
      return {
        ok: false,
        action,
        error: `Falha na câmera${moveRes.status ? ` (status ${moveRes.status})` : ''}: ${detail}`,
        serviceUrl,
        profileToken,
        sent: moveRes.sent === true,
        confirmed: false
      }
    }

    await new Promise((resolve) => setTimeout(resolve, durationMs))

    const stop = await stopPtzMovement(serviceUrl, profileToken, username, password)
    const status =
      stop.status ??
      (await fetchPtzStatus({ serviceUrl, profileToken }, username, password).catch(() => null))

    if (!stop.stopped) {
      return {
        ok: false,
        action,
        error: stop.error || 'Falha ao confirmar parada do movimento PTZ',
        serviceUrl,
        profileToken,
        durationMs,
        stopped: false,
        sent: true,
        confirmed: false,
        position: status?.ok ? status.position ?? null : null,
        positionSupported: Boolean(status?.ok),
        ...(status?.ok && status.moveStatus ? { moveStatus: status.moveStatus } : {})
      }
    }

    return {
      ok: true,
      action,
      serviceUrl,
      profileToken,
      durationMs,
      stopped: true,
      sent: true,
      confirmed: true,
      position: status?.ok ? status.position ?? null : null,
      positionSupported: Boolean(status?.ok),
      ...(status?.ok && status.moveStatus ? { moveStatus: status.moveStatus } : {})
    }
  }

  let envelope = ''

  switch (action) {
    case 'move':
      envelope = buildContinuousMoveEnvelope({
        profileToken,
        velocity: directionToVelocity(direction, speed),
        username,
        password
      })
      break
    case 'home':
      envelope = buildGotoHomeEnvelope({ profileToken, username, password })
      break
    case 'preset':
      if (!presetToken) {
        return { ok: false, action, error: 'presetToken é obrigatório para a ação preset' }
      }
      envelope = buildGotoPresetEnvelope({ profileToken, presetToken, username, password })
      break
    default:
      return { ok: false, action, error: `Ação PTZ desconhecida: ${String(action)}` }
  }

  const fast = action === 'move'
  const res = await sendOnvifSoap(serviceUrl, envelope, 4000, fast)
  if (res.ok) {
    return {
      ok: true,
      action,
      serviceUrl,
      profileToken,
      sent: res.sent !== false,
      confirmed: res.confirmed === true
    }
  }

  const detail = sanitizeOnvifErrorText(res.body) || res.error || 'sem resposta'
  return {
    ok: false,
    action,
    error: `Falha na câmera${res.status ? ` (status ${res.status})` : ''}: ${detail}`,
    serviceUrl,
    profileToken,
    sent: res.sent === true,
    confirmed: false
  }
}

/**
 * Busca a lista de posições salvas (Presets) da câmera.
 */
export async function fetchPtzPresets(
  host: string,
  username?: string,
  password?: string,
  options?: { preferHttps?: boolean }
): Promise<{ ok: boolean; presets: PtzPreset[]; error?: string }> {
  const endpoint = await resolveOrProbePtzEndpoint(host, username, password, options)
  if (!endpoint) {
    return { ok: false, presets: [], error: 'Serviço ONVIF PTZ não encontrado' }
  }
  const serviceValidation = validateOnvifServiceUrl(endpoint.serviceUrl, host)
  if (!serviceValidation.ok) {
    return { ok: false, presets: [], error: `Endpoint ONVIF bloqueado: ${serviceValidation.error}` }
  }

  const envelope = buildGetPresetsEnvelope({ profileToken: endpoint.profileToken, username, password })
  const res = await sendOnvifSoap(endpoint.serviceUrl, envelope, 2000)

  if (res.ok && res.body.includes('GetPresetsResponse')) {
    const presets = parseOnvifPresets(res.body)
    return { ok: true, presets }
  }

  return {
    ok: false,
    presets: [],
    error: 'Esta câmera não suporta lista de locais pré-gravados via ONVIF'
  }
}
