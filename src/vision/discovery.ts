import dgram from 'node:dgram'
import net from 'node:net'
import os from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { normalizeUrlHost, validateCameraUrl } from './camera-url'

const execFileAsync = promisify(execFile)

export interface DiscoveredIpCamera {
  id: string
  ip: string
  port?: number
  name: string
  hardware?: string
  location?: string
  protocol?: 'onvif' | 'rtsp'
  urn?: string
  mac?: string
  xaddrs?: string[]
  suggestedUrl: string
  allSuggestedUrls: string[]
}

const MAX_DISCOVERY_XML_BYTES = 65536
const MAX_XADDRS_LENGTH = 2048
const MAX_XADDR_ENTRY_LENGTH = 512
const MAX_XADDR_ENTRIES = 8
const MAX_SCOPES_LENGTH = 4096
const MAX_SCOPE_ENTRY_LENGTH = 300
const MAX_SCOPE_ENTRIES = 64
export const ARP_FALLBACK_CONCURRENCY = 16

const DISCOVERY_WS_MAX_WAIT_MS = 1100
const DISCOVERY_WS_EARLY_EXIT_MS = 300
const DISCOVERY_TCP_TIMEOUT_MS = 300
let activeDiscoveryPromise: Promise<DiscoveredIpCamera[]> | null = null

function generateUuid(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0
    const v = c === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

/**
 * Gera um probe WS-Discovery novo (MessageID único por chamada). Probes
 * constantes podiam ser deduplicados/ignorados por dispositivos.
 */
export function buildWsDiscoveryProbeXml(variant: 'nvt' | 'generic' = 'nvt'): string {
  const messageId = `uuid:${generateUuid()}`
  if (variant === 'generic') {
    return `<?xml version="1.0" encoding="utf-8"?>
<Envelope xmlns="http://www.w3.org/2003/05/soap-envelope">
  <Header>
    <wsa:MessageID xmlns:wsa="http://schemas.xmlsoap.org/ws/2004/08/addressing">${messageId}</wsa:MessageID>
    <wsa:To xmlns:wsa="http://schemas.xmlsoap.org/ws/2004/08/addressing">urn:schemas-xmlsoap-org:ws:2005:04:discovery</wsa:To>
    <wsa:Action xmlns:wsa="http://schemas.xmlsoap.org/ws/2004/08/addressing">http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</wsa:Action>
  </Header>
  <Body>
    <Probe xmlns="http://schemas.xmlsoap.org/ws/2005/04/discovery"/>
  </Body>
</Envelope>`
  }
  return `<?xml version="1.0" encoding="utf-8"?>
<Envelope xmlns:dn="http://www.onvif.org/ver10/network/wsdl" xmlns:tdn="http://www.onvif.org/ver10/network/wsdl" xmlns="http://www.w3.org/2003/05/soap-envelope">
  <Header>
    <wsa:MessageID xmlns:wsa="http://schemas.xmlsoap.org/ws/2004/08/addressing">${messageId}</wsa:MessageID>
    <wsa:To xmlns:wsa="http://schemas.xmlsoap.org/ws/2004/08/addressing">urn:schemas-xmlsoap-org:ws:2005:04:discovery</wsa:To>
    <wsa:Action xmlns:wsa="http://schemas.xmlsoap.org/ws/2004/08/addressing">http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</wsa:Action>
  </Header>
  <Body>
    <Probe xmlns="http://schemas.xmlsoap.org/ws/2005/04/discovery">
      <Types>dn:NetworkVideoTransmitter</Types>
    </Probe>
  </Body>
</Envelope>`
}

function isValidCameraHost(host: string): boolean {
  const clean = normalizeUrlHost(host)
  if (!clean) return false
  const urlHost = clean.includes(':') ? `[${clean}]` : clean
  return validateCameraUrl(`rtsp://${urlHost}:554/onvif1`).ok
}

function isSafeHttpUrl(rawUrl: string): boolean {
  const validation = validateCameraUrl(rawUrl)
  if (!validation.ok) return false
  try {
    const u = new URL(rawUrl)
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch {
    return false
  }
}

function sanitizeDisplayName(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100)
}

function formatHostForUrl(host: string): string {
  const clean = normalizeUrlHost(host)
  return clean.includes(':') ? `[${clean}]` : clean
}

export function parseWsDiscoveryResponse(xml: string, rinfoAddress: string): DiscoveredIpCamera | null {
  if (!xml || typeof xml !== 'string') return null
  if (xml.length > MAX_DISCOVERY_XML_BYTES) return null

  // Ignora respostas de computadores Windows / WSD-Print
  if (xml.includes('wsdp:Device') && xml.includes('pub:Computer')) {
    return null
  }

  // Extract EndpointReference / Address (URN)
  const epMatch = xml.match(/<(?:\w+:)?Address[^>]*>([^<]+)<\/(?:\w+:)?Address>/i)
  const urn = epMatch ? epMatch[1].trim().slice(0, 200) : undefined

  // Extract XAddrs (com limite de tamanho/quantidade de entradas)
  const xaddrsMatch = xml.match(/<(?:\w+:)?XAddrs[^>]*>([^<]+)<\/(?:\w+:)?XAddrs>/i)
  const xaddrsRaw = xaddrsMatch ? xaddrsMatch[1].trim().slice(0, MAX_XADDRS_LENGTH) : ''
  const xaddrs = xaddrsRaw
    ? xaddrsRaw
        .split(/\s+/)
        .filter((entry) => entry.length > 0 && entry.length <= MAX_XADDR_ENTRY_LENGTH)
        .slice(0, MAX_XADDR_ENTRIES)
    : []

  // Extract scopes for hardware/name hints (com limite de tamanho/quantidade)
  const scopesMatch = xml.match(/<(?:\w+:)?Scopes[^>]*>([\s\S]*?)<\/(?:\w+:)?Scopes>/i)
  const scopesRaw = scopesMatch ? scopesMatch[1].trim().slice(0, MAX_SCOPES_LENGTH) : ''
  const scopes = scopesRaw
    ? scopesRaw
        .split(/\s+/)
        .filter((entry) => entry.length > 0 && entry.length <= MAX_SCOPE_ENTRY_LENGTH)
        .slice(0, MAX_SCOPE_ENTRIES)
    : []

  let extractedName = ''
  let extractedHardware = ''
  let extractedLocation = ''
  for (const s of scopes) {
    try {
      const decoded = decodeURIComponent(s)
      if (decoded.includes('onvif://www.onvif.org/name/')) {
        extractedName = sanitizeDisplayName(
          decoded.replace(/.*onvif:\/\/www\.onvif\.org\/name\//i, '')
        )
      } else if (decoded.includes('onvif://www.onvif.org/hardware/')) {
        extractedHardware = sanitizeDisplayName(
          decoded.replace(/.*onvif:\/\/www\.onvif\.org\/hardware\//i, '')
        )
      } else if (decoded.includes('onvif://www.onvif.org/location/')) {
        extractedLocation = sanitizeDisplayName(
          decoded.replace(/.*onvif:\/\/www\.onvif\.org\/location\//i, '')
        )
      }
    } catch {}
  }

  // XAddrs só são aceitos se forem http/https válidos pelo validador de câmera.
  const validatedXaddrs = xaddrs.filter((xaddr) => isSafeHttpUrl(xaddr))

  // Deriva o IP do primeiro XAddr validado; se nenhum for seguro, usa o
  // remetente UDP somente se ele também passar pelo validador de câmera.
  let ip = ''
  for (const xaddr of validatedXaddrs) {
    try {
      const host = normalizeUrlHost(new URL(xaddr).hostname)
      if (isValidCameraHost(host)) {
        ip = host
        break
      }
    } catch {}
  }
  if (!ip && isValidCameraHost(rinfoAddress)) {
    ip = normalizeUrlHost(rinfoAddress)
  }
  if (!ip) return null

  const id = urn || `onvif:${ip}`
  const name = extractedName || extractedHardware || `Câmera ONVIF (${ip})`
  const urlHost = formatHostForUrl(ip)
  const defaultUrl = `rtsp://${urlHost}:554/onvif1`
  const allSuggestedUrls = [
    `rtsp://${urlHost}:554/onvif1`,
    `rtsp://${urlHost}:554/onvif2`,
    `rtsp://${urlHost}:554/live/ch0`,
    `rtsp://${urlHost}:554/h264Preview_01_main`
  ]

  return {
    id,
    ip,
    port: 554,
    name,
    ...(extractedHardware ? { hardware: extractedHardware } : {}),
    ...(extractedLocation ? { location: extractedLocation } : {}),
    protocol: 'onvif',
    urn,
    xaddrs: validatedXaddrs,
    suggestedUrl: defaultUrl,
    allSuggestedUrls
  }
}

/**
 * Procura o endereço MAC para um IP a partir da tabela ARP do sistema.
 */
export async function lookupArpMac(targetIp: string): Promise<string | null> {
  if (!targetIp || !/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(targetIp.trim())) {
    return null
  }
  const cleanIp = targetIp.trim()
  try {
    const { stdout } = await execFileAsync('arp', ['-a', cleanIp], { timeout: 2000 })
    const lines = stdout.split('\n')
    for (const line of lines) {
      if (line.includes(cleanIp)) {
        const match = line.match(/([0-9a-fA-F]{2}[:-][0-9a-fA-F]{2}[:-][0-9a-fA-F]{2}[:-][0-9a-fA-F]{2}[:-][0-9a-fA-F]{2}[:-][0-9a-fA-F]{2})/)
        if (match) {
          return match[1].toLowerCase().replace(/-/g, ':')
        }
      }
    }
  } catch {}
  return null
}

export interface ArpEntry {
  ip: string
  mac?: string
}

/**
 * Extrai IPs e MACs válidos a partir da saída de `arp -a` em uma única passada.
 */
export function parseArpOutput(stdout: string): ArpEntry[] {
  const entries: ArpEntry[] = []
  const seen = new Set<string>()
  const lines = stdout.split('\n')
  for (const line of lines) {
    const ipMatch = line.trim().match(/^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})/)
    if (!ipMatch) continue
    const ip = ipMatch[1]
    if (
      seen.has(ip) ||
      ip.startsWith('127.') ||
      ip.startsWith('169.254.') ||
      ip.startsWith('224.') ||
      ip.startsWith('239.') ||
      ip.endsWith('.255')
    ) {
      continue
    }
    seen.add(ip)
    const macMatch = line.match(
      /([0-9a-fA-F]{2}[:-][0-9a-fA-F]{2}[:-][0-9a-fA-F]{2}[:-][0-9a-fA-F]{2}[:-][0-9a-fA-F]{2}[:-][0-9a-fA-F]{2})/
    )
    const mac = macMatch ? macMatch[1].toLowerCase().replace(/-/g, ':') : undefined
    entries.push({ ip, mac })
  }
  return entries
}

/**
 * Lê todos os IPs e MACs descobertos na tabela ARP do sistema em uma única chamada.
 */
async function listArpEntries(timeoutMs = 1000): Promise<ArpEntry[]> {
  try {
    const { stdout } = await execFileAsync('arp', ['-a'], { timeout: Math.max(400, timeoutMs) })
    return parseArpOutput(stdout)
  } catch {
    return []
  }
}

/**
 * Lê todos os IPs descobertos na tabela ARP do Windows.
 */
export async function listArpIps(): Promise<string[]> {
  const entries = await listArpEntries()
  return entries.map((e) => e.ip)
}

export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  if (items.length === 0) return results
  const concurrency = Math.max(1, Math.min(Math.floor(limit) || 1, items.length))
  let nextIndex = 0
  const runners = Array.from({ length: concurrency }, async () => {
    while (true) {
      const index = nextIndex++
      if (index >= items.length) break
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

/**
 * Testa se uma porta TCP está aberta em um IP com timeout curto.
 */
function probeTcpPort(ip: string, port: number, timeoutMs = 600): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket()
    socket.setTimeout(timeoutMs)
    socket.on('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.on('error', () => {
      socket.destroy()
      resolve(false)
    })
    socket.on('timeout', () => {
      socket.destroy()
      resolve(false)
    })
    try {
      socket.connect(port, ip)
    } catch {
      resolve(false)
    }
  })
}

/**
 * Dispara sonda WS-Discovery em todas as interfaces de rede locais ativas
 * e faz fallback para scan rápido paralelo de portas nos aparelhos da tabela ARP.
 */
export function discoverOnvifCameras(timeoutMs = 2500): Promise<DiscoveredIpCamera[]> {
  if (activeDiscoveryPromise) return activeDiscoveryPromise
  const run = runDiscoverOnvifCameras(timeoutMs).finally(() => {
    activeDiscoveryPromise = null
  })
  activeDiscoveryPromise = run
  return run
}

async function runDiscoverOnvifCameras(timeoutMs = 2500): Promise<DiscoveredIpCamera[]> {
  const budgetMs = Math.max(800, timeoutMs)
  const deadline = Date.now() + budgetMs
  const results = new Map<string, DiscoveredIpCamera>()
  const ifaces = os.networkInterfaces()
  const activeLocalInterfaces: Array<{ name: string; ip: string; broadcastIp?: string }> = []

  for (const [name, list] of Object.entries(ifaces)) {
    for (const info of list || []) {
      if (info.family === 'IPv4' && !info.internal && !info.address.startsWith('169.254')) {
        let broadcastIp: string | undefined
        if (info.netmask && info.address) {
          const ipParts = info.address.split('.').map(Number)
          const maskParts = info.netmask.split('.').map(Number)
          if (ipParts.length === 4 && maskParts.length === 4) {
            const bcast = ipParts.map((p, i) => (p | (~maskParts[i] & 255)) >>> 0).join('.')
            broadcastIp = bcast
          }
        }
        activeLocalInterfaces.push({ name, ip: info.address, broadcastIp })
      }
    }
  }

  // 1. Descoberta WS-Discovery via UDP com saída antecipada após primeiras respostas
  const bufNvt = Buffer.from(buildWsDiscoveryProbeXml('nvt'), 'utf8')
  const bufGen = Buffer.from(buildWsDiscoveryProbeXml('generic'), 'utf8')
  await new Promise<void>((resolve) => {
    const sockets: dgram.Socket[] = []
    let closed = false
    let earlyExitTimer: ReturnType<typeof setTimeout> | null = null

    const cleanup = () => {
      if (closed) return
      closed = true
      if (earlyExitTimer) {
        clearTimeout(earlyExitTimer)
        earlyExitTimer = null
      }
      clearTimeout(timer)
      for (const s of sockets) {
        try { s.close() } catch {}
      }
      resolve()
    }

    const wsWaitMs = Math.min(budgetMs, DISCOVERY_WS_MAX_WAIT_MS)
    const timer = setTimeout(cleanup, wsWaitMs)

    for (const iface of activeLocalInterfaces) {
      try {
        const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
        sockets.push(socket)

        socket.on('message', (msg, rinfo) => {
          try {
            const parsed = parseWsDiscoveryResponse(msg.toString('utf8'), rinfo.address)
            if (parsed && !results.has(parsed.ip)) {
              results.set(parsed.ip, parsed)
              if (earlyExitTimer) clearTimeout(earlyExitTimer)
              earlyExitTimer = setTimeout(cleanup, DISCOVERY_WS_EARLY_EXIT_MS)
            }
          } catch {}
        })

        socket.on('error', () => {})

        socket.bind({ address: iface.ip, port: 0 }, () => {
          try {
            socket.setBroadcast(true)
            socket.setMulticastTTL(4)

            // Multicast standard
            socket.send(bufNvt, 0, bufNvt.length, 3702, '239.255.255.250')
            socket.send(bufGen, 0, bufGen.length, 3702, '239.255.255.250')

            // Broadcast geral
            socket.send(bufNvt, 0, bufNvt.length, 3702, '255.255.255.255')
            socket.send(bufGen, 0, bufGen.length, 3702, '255.255.255.255')

            // Broadcast da subrede específica
            if (iface.broadcastIp) {
              socket.send(bufNvt, 0, bufNvt.length, 3702, iface.broadcastIp)
              socket.send(bufGen, 0, bufGen.length, 3702, iface.broadcastIp)
            }
          } catch {}
        })
      } catch {}
    }

    if (sockets.length === 0) {
      cleanup()
    }
  })

  // 2. Fallback paralelo limitado pelo deadline restante (MAC lido na mesma passada do ARP)
  const remainingBeforeArp = deadline - Date.now()
  if (remainingBeforeArp > 150) {
    try {
      const arpEntries = await listArpEntries(Math.min(1000, remainingBeforeArp))
      const candidates = arpEntries.filter(
        (entry) => !results.has(entry.ip) && isValidCameraHost(entry.ip)
      )

      await mapWithConcurrency(candidates, ARP_FALLBACK_CONCURRENCY, async (entry) => {
        const remaining = deadline - Date.now()
        if (remaining < 80) return
        const probeTimeout = Math.min(DISCOVERY_TCP_TIMEOUT_MS, remaining)
        const [hasRtsp, has5000, has8000] = await Promise.all([
          probeTcpPort(entry.ip, 554, probeTimeout),
          probeTcpPort(entry.ip, 5000, probeTimeout),
          probeTcpPort(entry.ip, 8000, probeTimeout)
        ])

        if (hasRtsp || has5000 || has8000) {
          const fallbackEntry: DiscoveredIpCamera = {
            id: `ip:${entry.ip}`,
            ip: entry.ip,
            port: 554,
            name: 'Câmera de Rede',
            protocol: 'rtsp',
            mac: entry.mac,
            suggestedUrl: `rtsp://${entry.ip}:554/onvif1`,
            allSuggestedUrls: [
              `rtsp://${entry.ip}:554/onvif1`,
              `rtsp://${entry.ip}:554/onvif2`,
              `rtsp://${entry.ip}:554/live/ch0`
            ]
          }
          if (!results.has(entry.ip)) {
            results.set(entry.ip, fallbackEntry)
          }
        }
      })
    } catch {}
  }

  return Array.from(results.values())
}

/**
 * Atualiza o IP em uma URL RTSP preservando usuário, senha, porta e rota.
 */
export function replaceUrlHost(rawUrl: string, newIp: string): string {
  try {
    const trimmed = rawUrl.trim()
    const match = trimmed.match(/^(rtsp|https?):\/\/(?:([^:@]+):([^@]+)@)?([^:/]+)(?::(\d+))?(\/.*)?$/i)
    if (!match) return rawUrl
    const [, protocol, user, pass, , port, path] = match
    const auth = user && pass ? `${user}:${pass}@` : user ? `${user}@` : ''
    const portStr = port ? `:${port}` : ''
    const pathStr = path || ''
    return `${protocol}://${auth}${newIp}${portStr}${pathStr}`
  } catch {
    return rawUrl
  }
}

/**
 * Extrai o IP/host de uma URL de câmera.
 */
export function extractUrlHost(rawUrl: string): string | null {
  try {
    const match = rawUrl.trim().match(/^(?:rtsp|https?):\/\/(?:[^@]+@)?([^:/]+)/i)
    return match ? match[1] : null
  } catch {
    return null
  }
}
