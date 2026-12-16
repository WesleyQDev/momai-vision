/**
 * URL de câmera IP — validação de SSRF (pura e testável).
 *
 * Decisão de segurança:
 *   - Esquemas permitidos: `http`, `https` e `rtsp` (RTSP é um esquema
 *     legítimo de câmera desta extensão). Tudo o mais (file:, ftp:, data:,
 *     gopher:, etc.) é rejeitado.
 *   - IPs BLOQUEADOS: loopback (127.0.0.0/8, ::1), link-local/metadata
 *     (169.254.0.0/16 — inclui o metadata service 169.254.169.254, fe80::/10),
 *     IPv4 mapeado em IPv6 (::ffff:0:0/96), unique-local (fc00::/7 — inclui
 *     fd00:ec2::254), multicast/reservados. Hostnames `localhost`, `localhost.`
 *     e `*.localhost` são rejeitados por nome.
 *   - IPs privados LOCAIS (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16) são
 *     PERMITIDOS: câmeras IP de vigilância residencial vivem na LAN — bloquear
 *     a faixa privada tornaria a extensão inútil. O risco real é o metadata
 *     service de clouds (169.254.169.254), não a LAN do usuário.
 *   - Hostnames (ex.: `cam.garagem.local`) são resolvidos via DNS na validação
 *     assíncrona: se resolverem para um IP bloqueado, a URL é rejeitada. Falha
 *     de resolução é tolerada (a conexão simplesmente falha, sem risco SSRF).
 */

import { lookup } from 'node:dns/promises'

export type UrlValidationResult = { ok: true } | { ok: false; error: string }

/** Resolvedor DNS injetável (o teste passa um fake; produção usa node:dns). */
export type LookupFn = (
  hostname: string,
  options: { all: true }
) => Promise<Array<{ address: string; family: number }>>

const defaultLookup: LookupFn = lookup

function parseIpv4(host: string): number | null {
  const parts = host.split('.')
  if (parts.length !== 4) return null
  const nums = parts.map((p) => (p === '' ? NaN : Number(p)))
  if (!nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return null
  return ((nums[0] << 24) | (nums[1] << 16) | (nums[2] << 8) | nums[3]) >>> 0
}

/** Faixas IPv4 bloqueadas (por byte alto). */
const BLOCKED_IPV4 = [
  { name: '0.0.0.0/8', test: (o: number) => o >>> 24 === 0 },
  { name: 'loopback 127.0.0.0/8', test: (o: number) => (o >>> 24) === 127 },
  { name: 'link-local/metadata 169.254.0.0/16', test: (o: number) => (o >>> 24) === 169 && ((o >>> 16) & 0xff) === 254 },
  { name: 'multicast 224.0.0.0/4', test: (o: number) => (o >>> 24) >= 224 && (o >>> 24) <= 239 },
  { name: 'reservado 240.0.0.0/4', test: (o: number) => (o >>> 24) >= 240 }
]

function isBlockedIpv4(ip: number): boolean {
  return BLOCKED_IPV4.some((r) => r.test(ip))
}

/** Faz o parse real de um literal IPv6 em 8 hextets (com compressão `::` e cauda IPv4). */
function parseIpv6(host: string): number[] | null {
  let h = host.trim().toLowerCase()
  if (!h || !h.includes(':')) return null
  // Zona de interface (ex.: fe80::1%eth0) não altera a classificação da faixa.
  h = h.split('%')[0]

  const parseGroups = (part: string, allowIpv4Tail: boolean): number[] | null => {
    if (part === '') return []
    const pieces = part.split(':')
    const out: number[] = []
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i]
      if (piece === '') return null
      if (allowIpv4Tail && i === pieces.length - 1 && piece.includes('.')) {
        const v4 = parseIpv4(piece)
        if (v4 === null) return null
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff)
        continue
      }
      if (!/^[0-9a-f]{1,4}$/.test(piece)) return null
      out.push(parseInt(piece, 16))
    }
    return out
  }

  const doubleColonParts = h.split('::')
  if (doubleColonParts.length > 2) return null
  if (doubleColonParts.length === 2) {
    const left = parseGroups(doubleColonParts[0], false)
    const right = parseGroups(doubleColonParts[1], true)
    if (!left || !right) return null
    const missing = 8 - (left.length + right.length)
    if (missing < 1) return null
    return [...left, ...Array<number>(missing).fill(0), ...right]
  }
  const groups = parseGroups(h, true)
  if (!groups || groups.length !== 8) return null
  return groups
}

function isBlockedIpv6(host: string): boolean {
  const g = parseIpv6(host)
  // Literal IPv6 inválido/malformado não deve passar.
  if (!g) return true
  // :: (unspecified), ::1 (loopback) e prefixo IPv4-compatível ::/96.
  if (g.slice(0, 6).every((v) => v === 0)) return true
  // ::ffff:0:0/96 — IPv4 mapeado em IPv6 (cobre ::ffff:127.0.0.1 e ::ffff:a9fe:a9fe).
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return true
  }
  // fe80::/10 — link-local IPv6 (fe80 até febf).
  if ((g[0] & 0xffc0) === 0xfe80) return true
  // fc00::/7 — unique local (inclui fd00:ec2::254 / AWS IMDSv2).
  if ((g[0] & 0xfe00) === 0xfc00) return true
  // ff00::/8 — multicast IPv6.
  if ((g[0] & 0xff00) === 0xff00) return true
  return false
}

/** Normaliza um hostname/host para comparação (minúsculo, sem ponto final/brackets). */
export function normalizeUrlHost(rawHost: string): string {
  return String(rawHost || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
}

function isLocalhostName(host: string): boolean {
  const normalized = normalizeUrlHost(host)
  return (
    normalized === 'localhost' ||
    normalized === 'localhost.localdomain' ||
    normalized.endsWith('.localhost')
  )
}

function normalizeHostname(rawUrl: string): { host: string; ok: boolean; error?: string } {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return { host: '', ok: false, error: 'URL inválida' }
  }
  const scheme = parsed.protocol.replace(/:$/, '').toLowerCase()
  if (scheme !== 'http' && scheme !== 'https' && scheme !== 'rtsp') {
    return { host: '', ok: false, error: `esquema não suportado: ${scheme}` }
  }
  const host = normalizeUrlHost(parsed.hostname)
  return { host, ok: true }
}

/**
 * Validação síncrona (esquema + literal IP/hostname conhecido). Não resolve
 * DNS; para proteção completa de hostnames use `assertCameraUrlSafe`.
 */
export function validateCameraUrl(rawUrl: string): UrlValidationResult {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return { ok: false, error: 'URL vazia' }
  }
  const { host, ok, error } = normalizeHostname(rawUrl)
  if (!ok) return { ok: false, error: error || 'URL inválida' }
  if (!host) return { ok: false, error: 'host ausente' }
  if (isLocalhostName(host)) {
    return { ok: false, error: 'host localhost não permitido' }
  }
  const ipv4 = parseIpv4(host)
  if (ipv4 !== null) {
    if (isBlockedIpv4(ipv4)) {
      return { ok: false, error: `endereço bloqueado: ${host}` }
    }
    return { ok: true }
  }
  if (host.includes(':')) {
    if (isBlockedIpv6(host)) {
      return { ok: false, error: `endereço bloqueado: ${host}` }
    }
    return { ok: true }
  }
  return { ok: true }
}

/**
 * Validação completa: validação síncrona + resolução de hostname. Hostnames que
 * resolvem para um IP bloqueado (ex.: um nome interno apontando para
 * 169.254.169.254) são rejeitados. Falha de DNS é tolerada.
 */
export async function assertCameraUrlSafe(
  rawUrl: string,
  lookupFn: LookupFn = defaultLookup
): Promise<UrlValidationResult> {
  const base = validateCameraUrl(rawUrl)
  if (!base.ok) return base
  const { host } = normalizeHostname(rawUrl)
  if (isLocalhostName(host) || host.includes(':')) {
    return { ok: true }
  }
  if (parseIpv4(host) !== null) return { ok: true }
  try {
    const addresses = await lookupFn(host, { all: true })
    for (const addr of addresses) {
      const address = String(addr?.address || '')
      if (address.includes(':')) {
        if (isBlockedIpv6(address)) {
          return { ok: false, error: `host ${host} resolve para endereço bloqueado: ${address}` }
        }
      } else if (addr?.family === 4 || address.includes('.')) {
        const ip = parseIpv4(address)
        if (ip !== null && isBlockedIpv4(ip)) {
          return { ok: false, error: `host ${host} resolve para endereço bloqueado: ${address}` }
        }
      }
    }
  } catch {
    // Não resolve — a conexão falha naturalmente; sem risco de SSRF.
  }
  return { ok: true }
}

export const DEFAULT_MAX_REDIRECTS = 3

export interface SafeCameraFetchOptions {
  maxRedirects?: number
  fetchImpl?: typeof fetch
  lookupFn?: LookupFn
}

/**
 * `fetch` para snapshot/MJPEG com `redirect: 'manual'` e revalidação de cada
 * `Location`: apenas mesmo host, http/https e sempre passando pelo validador
 * de câmera (incluindo checagem de DNS em redirecionamentos). Evita que um
 * 30x leve o worker a loopback/metadata ou a outro host da rede.
 */
export async function fetchCameraUrlSafe(
  rawUrl: string,
  init: RequestInit = {},
  options: SafeCameraFetchOptions = {}
): Promise<{ response: Response; finalUrl: string }> {
  const fetchImpl = options.fetchImpl ?? fetch
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS
  let currentUrl = rawUrl.trim()
  const initialValidation = validateCameraUrl(currentUrl)
  if (!initialValidation.ok) {
    throw new Error(`URL bloqueada: ${initialValidation.error}`)
  }
  const initialScheme = new URL(currentUrl).protocol.replace(/:$/, '').toLowerCase()
  if (initialScheme !== 'http' && initialScheme !== 'https') {
    throw new Error(`esquema não suportado para fetch: ${initialScheme}`)
  }
  const initialHost = normalizeHostname(currentUrl).host

  for (let redirects = 0; ; redirects++) {
    const response = await fetchImpl(currentUrl, {
      ...init,
      redirect: 'manual'
    })
    const status = response.status
    const isRedirect =
      status === 301 || status === 302 || status === 303 || status === 307 || status === 308
    const location = response.headers?.get?.('location') ?? null
    if (!isRedirect || !location) {
      return { response, finalUrl: currentUrl }
    }

    try {
      await response.body?.cancel()
    } catch {
      // Corpo do redirect é descartado.
    }

    if (redirects >= maxRedirects) {
      throw new Error(`Muitos redirecionamentos (${maxRedirects}) ao buscar URL de câmera`)
    }

    let nextUrl: string
    try {
      nextUrl = new URL(location, currentUrl).toString()
    } catch {
      throw new Error('Location inválido no redirecionamento de câmera')
    }
    const nextScheme = new URL(nextUrl).protocol.replace(/:$/, '').toLowerCase()
    if (nextScheme !== 'http' && nextScheme !== 'https') {
      throw new Error(`esquema de redirecionamento não suportado: ${nextScheme}`)
    }
    const nextValidation = await assertCameraUrlSafe(nextUrl, options.lookupFn)
    if (!nextValidation.ok) {
      throw new Error(`redirecionamento bloqueado: ${nextValidation.error}`)
    }
    const nextHost = normalizeHostname(nextUrl).host
    if (nextHost !== initialHost) {
      throw new Error(`redirecionamento para host diferente não permitido: ${nextHost}`)
    }
    currentUrl = nextUrl
  }
}

export const MAX_SNAPSHOT_BODY_BYTES = 5 * 1024 * 1024

export class ResponseBodyLimitError extends Error {
  readonly maxBytes: number

  constructor(maxBytes: number) {
    super(`Resposta excedeu o limite de ${maxBytes} bytes`)
    this.name = 'ResponseBodyLimitError'
    this.maxBytes = maxBytes
  }
}

/**
 * Lê o corpo binário de uma resposta com teto de bytes, cancelando o stream ao
 * exceder o limite (snapshot JPEG de câmera maliciosa/lenta não pode derrubar
 * o worker por memória).
 */
export async function readResponseBytesWithLimit(
  response: Response,
  maxBytes: number = MAX_SNAPSHOT_BODY_BYTES
): Promise<Uint8Array> {
  const rawContentLength = response.headers?.get?.('content-length')
  const contentLength = rawContentLength ? Number(rawContentLength) : NaN
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    try {
      await response.body?.cancel()
    } catch {
      // ignore
    }
    throw new ResponseBodyLimitError(maxBytes)
  }
  const body = response.body
  if (!body) {
    if (typeof response.arrayBuffer === 'function') {
      const buf = new Uint8Array(await response.arrayBuffer())
      if (buf.byteLength > maxBytes) throw new ResponseBodyLimitError(maxBytes)
      return buf
    }
    return new Uint8Array(0)
  }

  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    const chunk = value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBufferLike)
    total += chunk.byteLength
    if (total > maxBytes) {
      try {
        await reader.cancel()
      } catch {
        // ignore
      }
      throw new ResponseBodyLimitError(maxBytes)
    }
    chunks.push(chunk)
  }
  if (chunks.length === 0) return new Uint8Array(0)
  if (chunks.length === 1) return chunks[0]
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}
