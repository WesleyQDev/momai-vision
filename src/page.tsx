/**
 * MomAI Vision — dashboard page.
 *
 * Camera grid with live preview (webcam getUserMedia + IP/MJPEG), bounding
 * boxes drawn on a transparent canvas over each video, alerts feed, print
 * gallery and settings. Detection data comes from the worker through the
 * extension command routes and SSE events.
 */

import { useCallback, useEffect, useMemo, useRef, useState, memo } from 'react'
import { createPortal } from 'react-dom'
import { getSDK, useExtensionVisibility } from 'momai:sdk'
import { ptLabel, PT_CLASS, triggerLabel, localizedClassLabel, localizedTriggerLabel } from './vision/labels'
import {
  TRIGGER_TYPES,
  SENSITIVITY_OPTIONS,
  ANIMAL_KEYS,
  animalObjectOptions,
  inanimateObjectOptions,
  allObjectOptions,
  COOLDOWN_PRESETS,
  formatCooldown,
  formatTriggerPortuguese,
  eventPlaceholders,
  withBoxesImageTemplate,
  isOverlayAction,
  toolLabel,
  paramLabel,
  formatActionArgs,
  type TranslateFn,
  type MonitorTriggerInfo
} from './monitoring-format'

export { withBoxesImageTemplate } from './monitoring-format'
import { createParserWorker, type ParserWorker } from './vision/parser-worker'
import { mergeCameraList } from './vision/camera-list'
import { AlertCanvasOverlay } from './panel'
import { useI18n } from './hooks/useI18n'
import { extractJpegFrame, indexOfSeq } from './vision/mjpeg-parse'
import { buildAuthenticatedUrl, credentialKey, parseCameraAuth } from './vision/rtsp-auth'
import {
  describeRtspIssue,
  isRtspMidStreamStalled,
  resolvePreviewWidth,
  resolveRtspCodec,
  resolveEconomyMode,
  PREVIEW_WIDTH_DEFAULT,
  PREVIEW_WIDTH_OPTIONS,
  RTSP_CODEC_DEFAULT,
  type RtspCodec
} from './vision/rtsp'
import { classColor, overlayLabelColor, zoneFillColor, zoneStrokeColor, zoneTraceColor, zoneVertexColor, zoneVertexStrokeColor } from './vision/theme-color'
import { filterDetectionsInZone, orderPointsClockwise, createBoxFromCorners, simplifyPolygon, type Point } from './vision/zone'
import { nextPumpIntervalMs } from './vision/pump-cadence'
import visionIconPng from '../icon.png'
import ContextMenu, { type ContextMenuOption } from './components/ContextMenu'
import EditCameraModal, { type EditingCameraTarget } from './components/EditCameraModal'
import { Pagination } from './components/Pagination'
import { PtzControlCard, getContainingBlockRect } from './components/PtzControlCard'
import { useWindowMaximized } from './hooks/useWindowMaximized'
import { readCachedFrame, storeCachedFrame, shouldCaptureFrameCache, clearCachedFrame, captureOptimizedSnapshot } from './vision/frame-cache'
import { extractRtspHost } from './vision/freeze-recovery'
import {
  BACKGROUND_WARMUP_INTERVAL_MS,
  pollIntervalMs,
  shouldRunBackgroundWarmup,
  toCacheDataUrl,
  warmupStaggerMs
} from './vision/background-warmup'

const sdk = getSDK()
const EXT_ID = 'momai-vision'

export function isSameCameraId(a: string, b: string): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const stripPrefix = (s: string) => s.replace(/^(ip|webcam):/, '')
  const cleanA = stripPrefix(a).replace(/:\/\/[^@]+@/, '://').trim()
  const cleanB = stripPrefix(b).replace(/:\/\/[^@]+@/, '://').trim()
  if (cleanA === cleanB) return true
  try {
    const keyA = credentialKey(cleanA)
    const keyB = credentialKey(cleanB)
    if (keyA && keyB && keyA === keyB) return true
  } catch { }
  return false
}

export function isCameraPaused(cameraId: string, pausedList?: string[]): boolean {
  if (!pausedList || pausedList.length === 0) return false
  return pausedList.some((id) => isSameCameraId(id, cameraId))
}

/**
 * Calcula a posição padrão do overlay PTZ:
 * - Em modo ampliado / tela cheia: centralizado na viewport.
 * - Em modo grid: quando a câmera está à direita, centraliza no card da câmera da esquerda;
 *   quando está à esquerda, centraliza no card da câmera da direita;
 *   se não houver outra câmera adjacente (nenhuma câmera ativa ao lado), abre no
 *   slot vazio do grid: o mesmo lugar onde o card de outra câmera ficaria.
 */
export function getPtzDefaultPosition(cameraId: string, isExpanded = false): { x: number; y: number; compact?: boolean } {
  if (typeof window === 'undefined') {
    return { x: 100, y: 100, compact: false }
  }

  const margin = 16

  // Busca todos os cards pelo atributo data-camera-card-id de forma resiliente a caracteres especiais (colons, URLs)
  const allCards = Array.from(document.querySelectorAll<HTMLElement>('[data-camera-card-id]'))
    .filter((el) => el.getAttribute('data-testid') !== 'expanded-camera' && !el.closest('[data-testid="expanded-camera"]'))

  const currentEl = allCards.find((el) => {
    const id = el.getAttribute('data-camera-card-id')
    return id && (id === cameraId || isSameCameraId(id, cameraId))
  }) || null

  const containerRect = getContainingBlockRect(currentEl)

  if (isExpanded) {
    const cardWidth = 192
    const cardHeight = 205
    const x = Math.max(margin, Math.round((containerRect.width - cardWidth) / 2))
    const y = Math.max(margin, Math.round((containerRect.height - cardHeight) / 2))
    return { x, y, compact: false }
  }

  if (!currentEl) {
    const isCompact = containerRect.width < 1200
    const cardWidth = isCompact ? 144 : 192
    const cardHeight = isCompact ? 152 : 205
    const x = Math.max(margin, Math.round((containerRect.width - cardWidth) / 2))
    const y = Math.max(margin, Math.round((containerRect.height - cardHeight) / 2))
    return { x, y, compact: isCompact }
  }

  // Pega o retângulo do vídeo da câmera atual (.aspect-video) para centralizar com precisão no frame
  const currentVideoEl = (currentEl.querySelector('.aspect-video') || currentEl) as HTMLElement
  const currentRect = currentVideoEl.getBoundingClientRect()
  const currentCenterX = currentRect.left + currentRect.width / 2

  // Procura todos os outros cards de câmera visíveis no grid (excluindo modal ampliado e a própria câmera)
  const otherCards = allCards.filter((el) => {
    const id = el.getAttribute('data-camera-card-id')
    return el !== currentEl && (!id || !isSameCameraId(id, cameraId))
  })

  // Para cada card, mede a caixa do vídeo (.aspect-video)
  const otherCardEntries = otherCards
    .map((el) => {
      const videoEl = (el.querySelector('.aspect-video') || el) as HTMLElement
      return { el, videoEl, rect: videoEl.getBoundingClientRect() }
    })
    .filter(({ rect }) => rect.width > 50 && rect.height > 50)

  // Cards à esquerda na mesma linha ou próximos horizontalmente
  const leftCards = otherCardEntries
    .filter(({ rect }) => {
      const centerX = rect.left + rect.width / 2
      const isSameRowOrNearby = Math.abs(rect.top - currentRect.top) < Math.max(rect.height, currentRect.height) * 0.85
      return centerX < currentCenterX - 20 && isSameRowOrNearby
    })
    .sort((a, b) => b.rect.right - a.rect.right)

  // Cards à direita na mesma linha ou próximos horizontalmente
  const rightCards = otherCardEntries
    .filter(({ rect }) => {
      const centerX = rect.left + rect.width / 2
      const isSameRowOrNearby = Math.abs(rect.top - currentRect.top) < Math.max(rect.height, currentRect.height) * 0.85
      return centerX > currentCenterX + 20 && isSameRowOrNearby
    })
    .sort((a, b) => a.rect.left - b.rect.left)

  let targetRect: RectLike = currentRect
  let hasAdjacentCard = false
  if (leftCards.length > 0) {
    targetRect = leftCards[0].rect
    hasAdjacentCard = true
  } else if (rightCards.length > 0) {
    targetRect = rightCards[0].rect
    hasAdjacentCard = true
  }

  // Sem outra câmera na mesma linha: usa o slot vazio do grid, que é o lugar
  // onde o card de outra câmera ficaria, para não cobrir o vídeo da câmera ativa.
  if (!hasAdjacentCard) {
    const emptySlot = getEmptyGridSlotRect(currentEl, currentRect, containerRect)
    if (emptySlot) targetRect = emptySlot
  }

  // Responsividade de escala: em modo janela ou cards com largura < 550px / altura < 320px,
  // ativa o modo compacto (144x152) para não ficar gigante nem cobrir botões
  const isCompact = !isExpanded && (targetRect.width < 550 || targetRect.height < 320 || containerRect.width < 1200)
  const cardWidth = isCompact ? 144 : 192
  const cardHeight = isCompact ? 152 : 205

  const targetCenterX = targetRect.left + targetRect.width / 2
  const targetCenterY = targetRect.top + targetRect.height / 2

  // Converte de coordenadas da viewport (getBoundingClientRect) para coordenadas relativas ao bloco de contenção
  const relativeCenterX = targetCenterX - containerRect.left
  const relativeCenterY = targetCenterY - containerRect.top

  const x = Math.max(margin, Math.min(Math.round(relativeCenterX - cardWidth / 2), Math.round(containerRect.width - cardWidth - margin)))
  const y = Math.max(margin, Math.min(Math.round(relativeCenterY - cardHeight / 2), Math.round(containerRect.height - cardHeight - margin)))

  return { x, y, compact: isCompact }
}

interface RectLike {
  left: number
  top: number
  width: number
  height: number
}

/**
 * Procura o slot vazio do grid ao lado (ou abaixo) do card atual: é exatamente
 * onde o card de outra câmera ficaria se houvesse uma ativa ali. Devolve null
 * quando não há espaço útil, para o overlay cair no card da própria câmera.
 */
function getEmptyGridSlotRect(currentEl: HTMLElement, currentRect: RectLike, containerRect: RectLike): RectLike | null {
  const parent = currentEl.parentElement
  let columnGap = 24
  let rowGap = 24

  if (parent && typeof window !== 'undefined') {
    const style = window.getComputedStyle(parent)
    const parsedColumnGap = parseFloat(style.columnGap || '')
    const parsedRowGap = parseFloat(style.rowGap || '')
    if (Number.isFinite(parsedColumnGap) && parsedColumnGap >= 0) columnGap = parsedColumnGap
    if (Number.isFinite(parsedRowGap) && parsedRowGap >= 0) rowGap = parsedRowGap
  }

  const slotWidth = currentRect.width
  const slotHeight = currentRect.height
  // Largura mínima para o overlay compacto (144) caber sem encostar no vídeo
  const minUsableSpace = 160
  const containerRight = containerRect.left + containerRect.width
  const containerBottom = containerRect.top + containerRect.height

  // Slot à direita
  if (containerRight - (currentRect.left + slotWidth + columnGap) >= minUsableSpace) {
    return {
      left: currentRect.left + slotWidth + columnGap,
      top: currentRect.top,
      width: slotWidth,
      height: slotHeight
    }
  }

  // Slot à esquerda
  if (currentRect.left - columnGap - slotWidth - containerRect.left >= minUsableSpace) {
    return {
      left: currentRect.left - columnGap - slotWidth,
      top: currentRect.top,
      width: slotWidth,
      height: slotHeight
    }
  }

  // Slot abaixo
  if (containerBottom - (currentRect.top + slotHeight + rowGap) >= minUsableSpace) {
    return {
      left: currentRect.left,
      top: currentRect.top + slotHeight + rowGap,
      width: slotWidth,
      height: slotHeight
    }
  }

  return null
}

interface CameraInfo {
  id: string
  name: string
  source: 'webcam' | 'ip'
  online: boolean
  monitors: number
  connecting?: boolean
  lastError?: string
  url?: string
  fmp4Url?: string
  fmp4Mime?: string
}

interface AutomationWorkflowSnapshot {
  id?: string
  name?: string
  description?: string
  enabled?: boolean
  trigger?: {
    id?: string
    type?: string
    provider?: string
    params?: Record<string, unknown>
    config?: Record<string, unknown>
  }
  triggers?: Array<{
    id: string
    type: string
    provider?: string
    params?: Record<string, unknown>
  }>
  triggerMode?: string
  globalConditions?: Array<{
    id?: string
    kind?: string
    field: string
    operator: string
    value: unknown
  }>
  conditions?: AutomationWorkflowSnapshot['globalConditions']
  global_conditions?: AutomationWorkflowSnapshot['globalConditions']
  policy?: {
    cooldownSeconds?: number
    cooldownMinutes?: number
    maxPerDay?: number
    weekdays?: number[]
    startTime?: string
    endTime?: string
    expiresAt?: string
  }
  steps?: Array<{
    id: string
    name?: string
    type?: string
    action_id?: string
    provider?: string
    action?: string
    params?: Record<string, unknown>
  }>
  actions?: AutomationWorkflowSnapshot['steps']
}

interface MonitorInfo {
  id: string
  cameraId: string
  cameraName?: string
  triggers: MonitorTriggerInfo[]
  schedule?: { days?: number[]; start?: string; end?: string }
  cooldownSec?: number
  label?: string
  createdAt?: number
  lastAlertTs?: number
  actions?: MonitorActionUI[]
  paused?: boolean
  isAutomation?: boolean
  automationWorkflow?: AutomationWorkflowSnapshot | null
}

// Forma permissiva dos triggers vindos da API (o runtime normaliza para os
// tipos de ./vision/triggers; aqui a página só lê campos para exibir/editar).
interface MonitorActionUI {
  id?: string
  target: string
  tool: string
  args?: Record<string, unknown>
}

interface CatalogToolParam {
  type?: string
  description?: string
  default?: unknown
  enum?: string[]
}
interface CatalogTool {
  name: string
  description?: string
  parameters?: {
    properties?: Record<string, CatalogToolParam>
    required?: string[]
  } | null
}
interface CatalogExt {
  id: string
  name?: string
  installed?: boolean
  enabled?: boolean
  tools?: CatalogTool[]
  eventFields?: Record<string, Record<string, { label?: string; type?: string }>>
}

interface Alert {
  cameraId?: string
  cameraName?: string
  monitorId?: string
  triggeredBy?: string
  className?: string
  confidence?: number
  boxes?: Detection[]
  snapshotId?: string
  ts?: number
  description?: string
  imageDataUri?: string
}

interface Detection {
  className: string
  confidence: number
  x1: number
  y1: number
  x2: number
  y2: number
}

interface Snapshot {
  id: string
  cameraId: string
  ts: number
  trigger?: string
  description?: string
  imageDataUri?: string
}

interface VisionConfig {
  retentionDays?: number
  maxSnapshots?: number
  selectedCameras?: string[]
  pausedCameras?: string[]
  sendActions?: MonitorActionUI[]
  detectionZones?: Record<string, Point[]>
  showBoxes?: Record<string, boolean>
  showZones?: Record<string, boolean>
}

// Array vazio estável (módulo): evita criar referência nova a cada render do
// card, o que invalidaria o memo do drawBoxes sem necessidade.
const EMPTY_DETECTIONS: Detection[] = []
const EMPTY_CAMERAS: CameraInfo[] = []
// Preferência de enquadramento da câmera ampliada: 'cover' (preenche, padrão)
// ou 'contain' (ajusta). Persistida localmente, sem tocar na config do worker.
const EXPANDED_FILL_KEY = `${EXT_ID}:expanded-fill`

function applyCameraNameAliases(cams: CameraInfo[]): CameraInfo[] {
  try {
    if (typeof localStorage === 'undefined') return cams
    const raw = localStorage.getItem(`${EXT_ID}:camera-names`)
    if (!raw) return cams
    const aliases = JSON.parse(raw) as Record<string, string>
    if (!aliases || typeof aliases !== 'object') return cams
    return cams.map((c) => {
      const cleanUrl = c.id.replace(/^ip:/, '').trim()
      const alias = aliases[c.id] || aliases[cleanUrl] || aliases[`ip:${cleanUrl}`]
      return typeof alias === 'string' && alias.trim() ? { ...c, name: alias } : c
    })
  } catch {
    return cams
  }
}

export function VisionIcon({ className = 'w-6 h-6' }: { className?: string }): JSX.Element {
  return (
    <img
      src={visionIconPng}
      alt="MomAI Vision"
      className={`${className} object-contain inline-block shrink-0`}
      draggable={false}
    />
  )
}

// Olho piscando + status amigável: mantém o olho em movimento (blink) mas
// nunca mostra "Sem sinal" durante a fase de conexão — só quando há erro real.
// O CSS é injetado uma vez e a animação é aplicada ao wrapper do ícone.
const VISION_EYE_BLINK_CSS = `
@keyframes vision-eye-blink {
  0%, 88%, 92%, 100% { transform: scaleY(1); }
  90% { transform: scaleY(0.12); }
}
.vision-eye-blink { animation: vision-eye-blink 3.2s ease-in-out infinite; transform-origin: center; display: inline-flex; }
`

function VisionBlinkStyleTag(): JSX.Element {
  return <style>{VISION_EYE_BLINK_CSS}</style>
}

function cameraPlaceholderStatus(
  camera: CameraInfo,
  reloading: boolean,
  error: string | null,
  isSlow: boolean,
  isUnavailable: boolean,
  translate?: TranslateFn
): string {
  const text = (key: string, fallback: string): string => {
    if (!translate) return fallback
    const translated = translate(key)
    return translated && translated !== key ? translated : fallback
  }
  if (isUnavailable) return text('cameras.noSignal', 'Sem sinal')
  if (error) return text('cameras.noSignal', 'Sem sinal')
  if (isSlow) return text('cameras.connecting', 'Conectando...')
  if (reloading) return text('cameras.connecting', 'Conectando...')
  if (camera.online) return text('cameras.starting', 'Iniciando...')
  return text('cameras.connecting', 'Conectando...')
}

export function cameraPlaceholderSubtitle(
  camera: CameraInfo,
  reloading: boolean,
  error: string | null,
  isSlow: boolean,
  isUnavailable: boolean,
  translate?: TranslateFn
): string | null {
  if (camera.source !== 'ip') return null
  if (!isUnavailable && !error) return null
  const raw = camera.lastError || ''
  if (!raw) return null
  const text = (key: string, fallback: string): string => {
    if (!translate) return fallback
    const translated = translate(key)
    return translated && translated !== key ? translated : fallback
  }
  switch (describeRtspIssue(raw)) {
    case 'auth':
      return text('cameras.issueAuth', 'Verifique usuário e senha')
    case 'not-found':
      return text('cameras.issueNotFound', 'Caminho do stream não encontrado (404)')
    case 'network':
      return text('cameras.issueNetwork', 'Sem resposta — rede ou transporte (TCP/UDP)')
    case 'ffmpeg-missing':
      return text('cameras.issueFfmpeg', 'FFmpeg não encontrado no host')
    default:
      return null
  }
}

function formatTime(ts?: number, locale?: string): string {
  if (!ts) return ''
  const tag = locale || 'pt-BR'
  const d = new Date(ts)
  const dateStr = d.toLocaleDateString(tag, { day: '2-digit', month: '2-digit', year: 'numeric' })
  const timeStr = d.toLocaleTimeString(tag, { hour: '2-digit', minute: '2-digit' })
  return `${dateStr} ${timeStr}`
}

// Formata o nome de exibição da câmera: simplifica identificadores longos
// de webcam/USB como "USB2.0 PC CAMERA (1bcf:28c1)" para "USB 2.0".
function formatCameraName(name?: string | null, source?: string, translate?: TranslateFn): string {
  if (!name) {
    if (!translate) return 'Câmera'
    const translated = translate('cameras.fallbackName')
    return translated && translated !== 'cameras.fallbackName' ? translated : 'Câmera'
  }
  if (source === 'webcam' || /usb/i.test(name)) {
    const match = name.match(/usb\s*(\d+(?:[.,]\d+)?)/i)
    if (match) {
      return `USB ${match[1]}`
    }
    if (/usb/i.test(name)) {
      return 'USB'
    }
  }
  return name
}

function resolveFullImageUrl(src: string): string {
  if (!src) return ''
  if (src.startsWith('data:') || src.startsWith('blob:')) return src
  if (src.startsWith('http://') || src.startsWith('https://')) return src
  const base = window.api?.getApiBaseUrl?.() || 'http://127.0.0.1:8000'
  const path = src.startsWith('/') ? src : `/${src}`
  return `${base}${path}`
}

function dataUriToBlob(dataUri: string): Blob | null {
  try {
    const parts = dataUri.split(',')
    if (parts.length < 2) return null
    const mime = parts[0].match(/:(.*?);/)?.[1] || 'image/png'
    const binary = atob(parts[1])
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i)
    }
    return new Blob([bytes], { type: mime })
  } catch {
    return null
  }
}

async function convertImageSourceToPngBlob(imgSrc: string): Promise<Blob> {
  const fullUrl = resolveFullImageUrl(imgSrc)

  // 1. Data URI direta
  if (fullUrl.startsWith('data:')) {
    const directBlob = dataUriToBlob(fullUrl)
    if (directBlob && directBlob.type === 'image/png') {
      return directBlob
    }
  }

  // 2. Render via HTMLImageElement + Canvas (converte JPEG/WEBP/DataURI para PNG Bitmap)
  try {
    const blobFromCanvas = await new Promise<Blob | null>((resolve) => {
      const img = new Image()
      if (!fullUrl.startsWith('data:')) {
        img.crossOrigin = 'anonymous'
      }
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas')
          canvas.width = img.naturalWidth || img.width || 640
          canvas.height = img.naturalHeight || img.height || 360
          const ctx = canvas.getContext('2d')
          if (!ctx) {
            resolve(null)
            return
          }
          ctx.drawImage(img, 0, 0)
          canvas.toBlob((blob) => resolve(blob), 'image/png')
        } catch {
          resolve(null)
        }
      }
      img.onerror = () => resolve(null)
      img.src = fullUrl
    })
    if (blobFromCanvas && blobFromCanvas.size > 0) {
      return blobFromCanvas.type === 'image/png'
        ? blobFromCanvas
        : new Blob([blobFromCanvas], { type: 'image/png' })
    }
  } catch { }

  // 3. Fallback via fetch + createImageBitmap
  try {
    const res = await fetch(fullUrl)
    const rawBlob = await res.blob()
    const bitmap = await createImageBitmap(rawBlob)
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const ctx = canvas.getContext('2d')
    if (ctx) {
      ctx.drawImage(bitmap, 0, 0)
      const converted = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
      if ('close' in bitmap && typeof (bitmap as any).close === 'function') {
        (bitmap as any).close()
      }
      if (converted && converted.size > 0) {
        return converted.type === 'image/png'
          ? converted
          : new Blob([converted], { type: 'image/png' })
      }
    }
  } catch { }

  throw new Error('Falha ao converter imagem para PNG')
}

/**
 * Converte a imagem para um Bitmap PNG nativo e grava diretamente na área de transferência
 * do Windows através da API do Electron (clipboard.writeImage) ou ClipboardItem do Chromium.
 */
async function copyImageToClipboard(imgSrc: string): Promise<boolean> {
  if (!imgSrc) return false

  const fullUrl = resolveFullImageUrl(imgSrc)

  // Método 1: Bridge Nativa do Electron (Gravação direta Win32/Bitmap no Windows - 100% garantido sem DOMException)
  try {
    const api = (window as any).api || (window as any).momaiAPI
    if (api?.writeImageToClipboard) {
      const res = await api.writeImageToClipboard(fullUrl)
      if (res?.ok) return true
    }
    if (api?.invoke) {
      const res = await api.invoke('clipboard:write-image', fullUrl)
      if (res?.ok) return true
    }
  } catch (err) {
    console.debug('Electron native clipboard bridge fallback:', err)
  }

  // Método 2: Passar Promise<Blob> para ClipboardItem dentro do clique do usuário
  if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
    try {
      const pngPromise = convertImageSourceToPngBlob(imgSrc)
      const item = new ClipboardItem({ 'image/png': pngPromise })
      await navigator.clipboard.write([item])
      return true
    } catch (err) {
      console.debug('Async Promise ClipboardItem write fallback:', err)
    }
  }

  // Método 3: Resolução prévia do Blob e escrita direta
  try {
    const pngBlob = await convertImageSourceToPngBlob(imgSrc)
    if (pngBlob && typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      const strictPng = pngBlob.type === 'image/png' ? pngBlob : new Blob([pngBlob], { type: 'image/png' })
      const item = new ClipboardItem({ 'image/png': strictPng })
      await navigator.clipboard.write([item])
      return true
    }
  } catch (err) {
    console.debug('Direct blob clipboard write fallback:', err)
  }

  return false
}

async function resolveImageDataUrl(src: string): Promise<string> {
  if (!src) return ''
  if (src.startsWith('data:')) return src
  const fullUrl = resolveFullImageUrl(src)
  try {
    const res = await fetch(fullUrl)
    const blob = await res.blob()
    return new Promise<string>((resolve) => {
      const reader = new FileReader()
      reader.onloadend = () => resolve((reader.result as string) || fullUrl)
      reader.onerror = () => resolve(fullUrl)
      reader.readAsDataURL(blob)
    })
  } catch {
    return fullUrl
  }
}

async function sharePrint(snap: Snapshot, t: TranslateFn, locale?: string): Promise<boolean> {
  const imgSrc =
    snap.imageDataUri ||
    `${window.api?.getApiBaseUrl?.() || ''}${sdk.media.url(EXT_ID, `snapshots/${snap.id}.jpg`)}`

  const dateStr = formatTime(snap.ts, locale)
  const title = snap.description || `${t('gallery.cameraPrints')} - ${dateStr}`
  const text = snap.description ? `${snap.description} (${dateStr})` : `Print da câmera capturado em ${dateStr}`

  try {
    const shareApi = (sdk as any)?.share || (typeof window !== 'undefined' && (window as any).MomAISDK?.share)
    if (shareApi && typeof shareApi.open === 'function') {
      const dataUrl = await resolveImageDataUrl(imgSrc)
      const res = await shareApi.open({
        title,
        text,
        url: resolveFullImageUrl(imgSrc),
        files: dataUrl
          ? [
            {
              name: `print-${snap.id}.jpg`,
              dataUrl,
              mimeType: 'image/jpeg'
            }
          ]
          : []
      })
      return res?.ok ?? true
    }
  } catch (err) {
    console.warn('[momai-vision] Share print failed, fallback to copy:', err)
  }

  return copyImageToClipboard(imgSrc)
}

async function shareAlert(alert: Alert, t: TranslateFn, locale?: string): Promise<boolean> {
  const imgSrc =
    alert.imageDataUri ||
    (alert.snapshotId
      ? `${window.api?.getApiBaseUrl?.() || ''}${sdk.media.url(EXT_ID, `snapshots/${alert.snapshotId}.jpg`)}`
      : '')

  const camera = formatCameraName(alert.cameraName, 'webcam', t) || t('cameras.fallbackName')
  const trigger = alert.triggeredBy
    ? localizedTriggerLabel(alert, t)
    : (alert.className ? localizedClassLabel(alert.className, t) : '')
  const dateStr = formatTime(alert.ts, locale)
  const title = `Alerta: ${camera}${trigger ? ` · ${trigger}` : ''}`
  const text = [
    `🚨 Alerta — MomAI Vision`,
    `📹 Câmera: ${camera}`,
    trigger ? `⚡ Evento: ${trigger}` : '',
    alert.description ? `📝 ${alert.description}` : '',
    `🕒 ${dateStr}`
  ]
    .filter(Boolean)
    .join('\n')

  try {
    const shareApi = (sdk as any)?.share || (typeof window !== 'undefined' && (window as any).MomAISDK?.share)
    if (shareApi && typeof shareApi.open === 'function') {
      const dataUrl = imgSrc ? await resolveImageDataUrl(imgSrc) : ''
      const res = await shareApi.open({
        title,
        text,
        url: imgSrc ? resolveFullImageUrl(imgSrc) : undefined,
        files: dataUrl
          ? [
            {
              name: `alerta-${alert.snapshotId || alert.ts}.jpg`,
              dataUrl,
              mimeType: 'image/jpeg'
            }
          ]
          : []
      })
      return res?.ok ?? true
    }
  } catch (err) {
    console.warn('[momai-vision] Share alert failed, fallback to copy:', err)
  }

  if (imgSrc) {
    return copyImageToClipboard(imgSrc)
  }
  return false
}

// Chave estável de um alerta para deduplicação e key de renderização.
// snapshotId é único por alerta (cada alerta grava um snapshot); sem ele,
// usa a composição temporal do evento.
function alertKey(a: Alert): string {
  if (a?.snapshotId) return `snap:${a.snapshotId}`
  return `${a?.ts || 0}|${a?.cameraId || a?.cameraName || ''}|${a?.triggeredBy || ''}|${a?.className || ''}`
}

// Funde a lista atual (que pode conter alertas recém-chegados via SSE ainda
// não persistidos no backend) com a lista vinda da API, sem perder nenhum dos
// dois lados. Deduplica por chave estável e ordena do mais recente para o
// mais antigo, respeitando o limite de 100.
function mergeAlerts(existing: Alert[], fresh: Alert[]): Alert[] {
  const byKey = new Map<string, Alert>()
  for (const a of fresh) {
    if (a && typeof a === 'object') byKey.set(alertKey(a), a)
  }
  for (const a of existing) {
    if (a && typeof a === 'object' && !byKey.has(alertKey(a))) {
      byKey.set(alertKey(a), a)
    }
  }
  return [...byKey.values()]
    .sort((x, y) => (y.ts || 0) - (x.ts || 0))
    .slice(0, 100)
}

// Timeout global dos comandos para o runtime. Sem isso, um comando preso
// (ex.: list_cameras esperando o start-watch de uma webcam lenta no bridge)
// segura a Promise do onConfirm e o modal fica em "Adicionando..." sem
// nunca terminar — o fluxo precisa SEMPRE finalizar em sucesso ou erro.
//
// O valor fica ACIMA do limite de 30s do host (extension-host-manager
// `_sendRequest`): se a página abortasse antes (ex.: 15s), um comando que o
// host concluiria em 16–30s (reaquisição de uma webcam USB recém-lançada via
// getUserMedia na janela oculta) seria falsamente cancelado com "demorou
// demais". Com este alinhamento, o próprio host é quem arbitra: se ele
// responder, o comando conclui; se travar de verdade, o host rejeita em 30s
// com um erro claro e o modal finaliza de qualquer forma.
const COMMAND_TIMEOUT_MS = 35000

// Timeout curto para o frame_pump do CARD (não o do modal): o pump é um loop
// contínuo e cada ciclo deve desistir rápido se o worker estiver ocupado com o
// poll (list_cameras → startMjpeg/ffmpeg). Com o timeout global de 35s, o pump
// ficava pendurado e deixava POSTs órfãos no node-core.
const PUMP_COMMAND_TIMEOUT_MS = 4000

async function command<T = unknown>(toolName: string, args: Record<string, unknown> = {}): Promise<T> {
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
    // O timer do Promise.race nunca era limpo quando o fetch vencia — o
    // setTimeout ficava vivo até disparar (35s) mantendo o processo de página
    // com timers inúteis.
    if (timer) clearTimeout(timer)
  }
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onloadend = () => {
      const res = reader.result as string
      resolve(res ? res.split(',')[1] || '' : '')
    }
    reader.readAsDataURL(blob)
  })
}

// Helper assíncrono para encode de canvas sem bloquear o main thread.
// `toDataURL` é síncrono e trava o event loop a cada pump (2× por câmera),
// competindo com o decode do preview (createImageBitmap). `toBlob` é async
// (off-thread encode) e mantém o FPS do preview independente da detecção.
function canvasToBase64(canvas: HTMLCanvasElement, quality = 0.8): Promise<string> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob(
        (blob) => {
          if (!blob) {
            resolve('')
            return
          }
          void blobToBase64(blob).then(resolve)
        },
        'image/jpeg',
        quality
      )
    } catch {
      try {
        resolve(canvas.toDataURL('image/jpeg', quality).split(',')[1] || '')
      } catch {
        resolve('')
      }
    }
  })
}

// Espera LIMITADA pelo status "online" das webcams recém-adicionadas. O
// start-watch roda em background no runtime; este helper aguarda o frame
// chegar (via get_status) até um teto fixo, sem nunca travar o fluxo.
const WEBCAM_ONLINE_WAIT_MS = 12000

async function waitForWebcamOnline(
  webcamIds: string[],
  onStatus?: (cams: Record<string, { online?: boolean }>) => void
): Promise<void> {
  if (!webcamIds || webcamIds.length === 0) return
  const deadline = Date.now() + WEBCAM_ONLINE_WAIT_MS
  while (Date.now() < deadline) {
    try {
      // Cada chamada também é limitada (1.5s) — o teto total é sempre
      // respeitado mesmo se um get_status individual demorar.
      const statusRes = await Promise.race([
        command<{ cameras?: Record<string, { online?: boolean }> }>('get_status', {}),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500))
      ])
      if (!statusRes) continue
      const cams = statusRes.cameras
      // Sem dados de câmera no get_status (runtime antigo / resposta parcial):
      // não dá para saber o status — não bloqueia o fluxo de forma alguma.
      if (!cams) return
      // Atualiza o card em tempo real (quando um callback é passado): a webcam
      // recém-adicionada vira "Conectado" assim que o watch subir no host, sem
      // esperar o próximo poll de 5s (que sob carga pode demorar bastante).
      onStatus?.(cams)
      if (webcamIds.every((id) => cams[id]?.online)) return
    } catch {
      // transiente — continua tentando até o teto
    }
    await new Promise((r) => setTimeout(r, 800))
  }
}

// Busca direta do frame no node-core como Base64 (fallback para testes/compatibilidade).
async function fetchDirectFrame(cameraId: string): Promise<string | null> {
  const deviceId = cameraId.startsWith('webcam:') ? cameraId.slice('webcam:'.length) : cameraId
  try {
    const base = (window as any).api?.getApiBaseUrl?.() || 'http://127.0.0.1:8000'
    const token = (window as any).api?.getSessionToken?.() || ''
    const res = await fetch(`${base}/media/camera/frame/${encodeURIComponent(deviceId)}`, {
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'x-extension-id': EXT_ID
      }
    })
    if (!res.ok) return null
    const data = await res.json()
    return typeof data?.jpegBase64 === 'string' ? data.jpegBase64 : null
  } catch {
    return null
  }
}

// Taxa de detecção da página no engine YOLO (~1 inferência/s por câmera).
const PUMP_INTERVAL_MS = 1000

// Leitor MJPEG em JS (via fetch + ReadableStream) — alternativa confiável ao
// <img src="multipart/x-mixed-replace">, que no Chromium congela no mesmo frame
// de forma aleatória e não permite contar FPS real. O parser desenha cada frame
// JPEG num canvas e chama onFrame(framesPorSegundo) periodicamente.
//
// O stream é "multipart/x-mixed-replace; boundary=frame": cada parte vem como
// "--frame\r\nContent-Type: image/jpeg\r\nContent-Length: N\r\n\r\n<bytes>\r\n".
function createMjpegReader(
  url: string,
  handlers: {
    // `frame` são os BYTES do JPEG (subarray view, ZERO cópia). O consumidor
    // decodifica direto com createImageBitmap(frame) — sem Blob intermediário.
    onFrame: (frame: Uint8Array) => void
    onError: (err: unknown) => void
    onKbs?: (kbs: number) => void
  },
  signal: AbortSignal
): void {
  const BOUNDARY = new TextEncoder().encode('--frame\r\n')
  const HEADER_END = new TextEncoder().encode('\r\n\r\n')
  // Reutilizar o TextDecoder (criar um por frame a 24fps × N câmeras era
  // alocação desnecessária no main thread).
  const DECODER = new TextDecoder('latin1')

  const start = async () => {
    while (!signal.aborted) {
      let sessionAc: AbortController | null = null
      let sessionActive = true
      let lastFrameTs = Date.now()
      let hasFirstFrame = false

      const watchdogTimer = setInterval(() => {
        if (!sessionActive || signal.aborted) {
          clearInterval(watchdogTimer)
          return
        }
        const timeoutMs = hasFirstFrame ? 5000 : 12000
        if (Date.now() - lastFrameTs > timeoutMs) {
          clearInterval(watchdogTimer)
          try { sessionAc?.abort() } catch { }
        }
      }, 1500)

      try {
        sessionAc = new AbortController()
        const onAbort = () => sessionAc?.abort()
        signal.addEventListener('abort', onAbort, { once: true })

        const res = await fetch(url, { signal: sessionAc.signal, headers: { Accept: 'image/jpeg' } })
        if (!res.ok || !res.body) throw new Error(`Mjpeg stream HTTP ${res.status}`)
        const reader = res.body.getReader()
        const chunks: Uint8Array[] = []
        const flushToU8 = () => {
          const total = chunks.reduce((n, c) => n + c.length, 0)
          const out = new Uint8Array(total)
          let o = 0
          for (const c of chunks) {
            out.set(c, o)
            o += c.length
          }
          chunks.length = 0
          return out
        }
        let pending: Uint8Array<ArrayBufferLike> = new Uint8Array(0)

        const parse = (buf: Uint8Array): Uint8Array => {
          let idx = indexOfSeq(buf, BOUNDARY)
          while (idx !== -1) {
            const after = idx + BOUNDARY.length
            const range = extractJpegFrame(buf, BOUNDARY, HEADER_END, (bytes) => DECODER.decode(bytes), after)
            if (!range) break
            if (range.end <= range.start) {
              buf = buf.subarray(range.end)
              idx = indexOfSeq(buf, BOUNDARY)
              continue
            }
            latestFrame = buf.subarray(range.start, range.end)
            if (!emitScheduled) {
              const now = Date.now()
              if (now - lastEmit >= MAX_EMIT_INTERVAL) {
                emitLatest()
              } else {
                emitScheduled = true
                setTimeout(emitLatest, MAX_EMIT_INTERVAL - (now - lastEmit))
              }
            }
            buf = buf.subarray(range.end)
            idx = indexOfSeq(buf, BOUNDARY)
          }
          return buf
        }

        const MAX_EMIT_INTERVAL = 16
        let latestFrame: Uint8Array | null = null
        let emitScheduled = false
        let lastEmit = 0

        const emitLatest = () => {
          emitScheduled = false
          if (!latestFrame) return
          const now = Date.now()
          const wait = lastEmit + MAX_EMIT_INTERVAL - now
          if (wait > 0) {
            emitScheduled = true
            setTimeout(emitLatest, wait)
            return
          }
          lastEmit = now
          const frame = latestFrame
          latestFrame = null
          handlers.onFrame(frame)
        }

        let bytesReceived = 0
        let lastKbsTs = Date.now()

        while (!signal.aborted) {
          const { done, value } = await reader.read()
          if (done || signal.aborted) break
          hasFirstFrame = true
          lastFrameTs = Date.now()
          if (value) {
            bytesReceived += value.byteLength
            const now = Date.now()
            if (now - lastKbsTs >= 1000) {
              const elapsedSec = Math.max(0.5, (now - lastKbsTs) / 1000)
              handlers.onKbs?.(Math.round((bytesReceived / elapsedSec) / 1024))
              bytesReceived = 0
              lastKbsTs = now
            }
          }
          chunks.push(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))
          let joined: Uint8Array
          if (chunks.length === 1 && pending.length === 0) {
            joined = chunks[0]
            chunks.length = 0
          } else {
            joined = pending.length ? concatBytes(pending, flushToU8()) : flushToU8()
          }
          pending = parse(joined)
          if (pending.length > 5 * 1024 * 1024) {
            pending = new Uint8Array(0)
          }
        }
      } catch (err) {
        if (signal.aborted) break
        handlers.onError(err)
      } finally {
        sessionActive = false
        clearInterval(watchdogTimer)
      }

      if (signal.aborted) break
      await new Promise((r) => setTimeout(r, 1000))
    }
  }

  start().catch((err) => {
    if (signal.aborted) return
    handlers.onError(err)
  })
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

// Hash simples de string → usado para dessincronizar os pumps de detecção
// entre câmeras (ver pump do card). Os pumps começam juntos no mount e, sem
// stagger, ficam SINCRONIZADOS: o YOLO (mutex global, 1 inferência por vez)
// processa rajadas de N inferências a cada intervalo → picos de CPU que fazem
// os 3 vídeos travarem juntos. Espalhar por câmera suaviza a carga.
function hashCode(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i++) {
    h = (h * 31 + s.charCodeAt(i)) | 0
  }
  return Math.abs(h)
}

// Extrai as dimensões de um JPEG lendo o SOF0/SOF2 marker (sem decodificar).
// Usado para o scaled decode (resizeWidth do createImageBitmap) e para manter
// as dims ORIGINAIS do frame nos boxes (que são normalizados 0-1 ao frame).
function jpegDims(buf: Uint8Array): { w: number; h: number } | null {
  let i = 2 // skip SOI
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) {
      i++
      continue
    }
    const marker = buf[i + 1]
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    if (isSof) {
      const h = (buf[i + 5] << 8) | buf[i + 6]
      const w = (buf[i + 7] << 8) | buf[i + 8]
      return { w, h }
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2
      continue
    }
    const len = (buf[i + 2] << 8) | buf[i + 3]
    if (len < 2) break
    i += 2 + len
  }
  return null
}

interface CustomSelectOption<T extends string = string> {
  value: T
  label: string
  icon?: React.ReactNode
  disabled?: boolean
  badge?: string
  badgeVariant?: 'default' | 'success'
}

function CustomSelect<T extends string = string>({
  value,
  onChange,
  options,
  placeholder,
  className = '',
  size = 'md',
  direction = 'down'
}: {
  value: T
  onChange: (val: T) => void
  options: CustomSelectOption<T>[]
  placeholder?: string
  className?: string
  size?: 'sm' | 'md'
  direction?: 'up' | 'down'
}): JSX.Element {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ top: number; left: number; width: number; maxH: number } | null>(null)

  const close = useCallback(() => setOpen(false), [])

  // Posiciona o popover via portal no body, calculado pela posição real do
  // trigger na viewport. Isso escapa de qualquer clipping por overflow dos
  // ancestrais (ex.: o modal de adicionar câmeras tem overflow-y-auto e
  // cortava a lista de webcams na borda do card).
  const openWithPosition = useCallback(() => {
    const el = ref.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const gap = 6
    const vh = window.innerHeight || document.documentElement.clientHeight || 0
    const maxBelow = vh - rect.bottom - gap
    const maxAbove = rect.top - gap
    const maxH = Math.max(96, Math.min(224, direction === 'up' ? maxAbove : maxBelow))
    // Abre para cima quando o espaço abaixo não comporta a lista.
    const openUp = direction === 'up' ? maxAbove >= maxH : maxBelow < maxH && maxAbove >= maxH
    if (openUp) {
      setPos({ top: rect.top - maxH - gap, left: rect.left, width: rect.width, maxH })
    } else {
      setPos({ top: rect.bottom + gap, left: rect.left, width: rect.width, maxH })
    }
    setOpen(true)
  }, [direction])

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const t = e.target as Node
      const insideTrigger = ref.current?.contains(t)
      const insidePopover = popoverRef.current?.contains(t)
      if (!insideTrigger && !insidePopover) close()
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    // Fecha ao rolar/redimensionar para nunca exibir o dropdown desalinhado
    // (a posição fixed não acompanha o scroll do modal).
    const handleScroll = () => close()
    if (open) {
      document.addEventListener('mousedown', handleClickOutside)
      document.addEventListener('keydown', handleKeyDown)
      window.addEventListener('scroll', handleScroll, true)
      window.addEventListener('resize', handleScroll)
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
      document.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('scroll', handleScroll, true)
      window.removeEventListener('resize', handleScroll)
    }
  }, [open, close])

  const resolvedPlaceholder = placeholder ?? t('common.select')

  const selectedOption = options.find((o) => o.value === value)

  return (
    <div className={`relative inline-block text-left ${open ? 'z-40' : 'z-10'} ${className}`} ref={ref}>
      <button
        type="button"
        onClick={() => (open ? close() : openWithPosition())}
        className={`w-full flex items-center justify-between gap-2 rounded-xl border border-border/40 bg-input text-text hover:bg-card hover:border-border transition-all font-medium select-none shadow-sm backdrop-blur-md active:scale-[0.99] ${size === 'sm' ? 'px-2.5 py-1.5 text-[11px]' : 'px-3.5 py-2.5 text-xs'
          }`}
      >
        <span className="flex items-center gap-2 truncate">
          {selectedOption?.icon}
          <span className="truncate">{selectedOption?.label || resolvedPlaceholder}</span>
        </span>
        <span className="flex items-center gap-1.5 shrink-0">
          {selectedOption?.badge && (
            <span
              className={`text-[10px] px-1.5 py-0.5 rounded-full font-medium ${selectedOption.badgeVariant === 'success'
                ? 'bg-emerald-500/15 border border-emerald-500/30 text-emerald-400'
                : 'bg-input border border-border/30 text-text-muted'
                }`}
            >
              {selectedOption.badge}
            </span>
          )}
          <svg
            className={`w-3.5 h-3.5 text-text-muted shrink-0 transition-transform duration-200 ${open ? 'rotate-180 text-emerald-400' : ''}`}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
          >
            <polyline points="6 9 12 15 18 9" />
          </svg>
        </span>
      </button>

      {open && pos && createPortal(
        <div
          ref={popoverRef}
          role="listbox"
          style={{ top: pos.top, left: pos.left, width: pos.width, maxHeight: pos.maxH }}
          className="fixed z-[100] rounded-xl border border-border/40 bg-card/95 backdrop-blur-xl shadow-2xl overflow-y-auto py-1 animate-fadeIn"
        >
          {options.map((opt) => {
            const isSelected = opt.value === value
            const isDisabled = !!opt.disabled
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={isSelected}
                disabled={isDisabled}
                onClick={() => {
                  if (isDisabled) return
                  onChange(opt.value)
                  close()
                }}
                className={`w-full flex items-center justify-between gap-2 px-3 py-2 text-left text-xs transition-colors ${isDisabled
                  ? 'opacity-40 cursor-not-allowed text-text-muted bg-transparent'
                  : isSelected
                    ? 'bg-emerald-500/20 text-emerald-400 font-semibold'
                    : 'text-text hover:bg-input'
                  }`}
              >
                <span className="flex items-center gap-2 truncate">
                  {opt.icon}
                  <span className="truncate">{opt.label}</span>
                </span>
                <span className="flex items-center gap-1.5 shrink-0">
                  {opt.badge && (
                    <span
                      className={`text-[10px] px-1.5 py-0.5 rounded-full font-medium ${opt.badgeVariant === 'success'
                        ? 'bg-emerald-500/15 border border-emerald-500/30 text-emerald-400'
                        : 'bg-input border border-border/30 text-text-muted'
                        }`}
                    >
                      {opt.badge}
                    </span>
                  )}
                  {isSelected && (
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 shrink-0" />
                  )}
                </span>
              </button>
            )
          })}
        </div>,
        document.body
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// SVG Bounding Box Overlay — renders detection boxes as SVG elements.
// React manages the redraw: when `boxes` changes, the SVG re-renders
// automatically. No manual canvas drawing, no refs, no ResizeObserver.
// ---------------------------------------------------------------------------

function SvgBoxOverlay({
  boxes,
  frameDims,
  fit = 'cover',
  zone
}: {
  boxes: Detection[]
  frameDims?: { w: number; h: number }
  fit?: 'cover' | 'contain' | 'slice'
  zone?: Point[] | null
}): JSX.Element | null {
  const { t } = useI18n()
  const visibleBoxes = useMemo(() => {
    if (!zone || zone.length < 3) return boxes
    return filterDetectionsInZone(boxes, zone)
  }, [boxes, zone])

  if (visibleBoxes.length === 0) return null

  // 'slice' = mesmo enquadramento do object-cover (preenche e corta); 'contain'
  // = object-contain. Os dois usam o viewBox do frame real, então os boxes
  // acompanham exatamente o vídeo em qualquer proporção de tela.
  const frameW = frameDims?.w || 0
  const frameH = frameDims?.h || 0
  const usesFrame = (fit === 'contain' || fit === 'slice') && frameW > 0 && frameH > 0

  const style: React.CSSProperties = usesFrame
    ? { position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', pointerEvents: 'none' }
    : {}

  return (
    <svg
      className="absolute inset-0 w-full h-full pointer-events-none z-10"
      style={style}
      viewBox={usesFrame ? `0 0 ${frameW} ${frameH}` : undefined}
      preserveAspectRatio={usesFrame ? (fit === 'slice' ? 'xMidYMid slice' : 'xMidYMid meet') : undefined}
    >
      {visibleBoxes.map((box, i) => {
        const color = classColor(box.className)
        if (usesFrame) {
          const x1 = box.x1 * frameW
          const y1 = box.y1 * frameH
          const w = (box.x2 - box.x1) * frameW
          const h = (box.y2 - box.y1) * frameH
          const tagH = Math.max(16, frameH * 0.04)
          const fontSize = Math.max(10, Math.round(frameH * 0.03))
          return (
            <g key={`${box.className}-${i}`}>
              <rect
                x={x1} y={y1} width={w} height={h}
                stroke={color} strokeWidth="2" fill="none"
              />
              <rect
                x={x1} y={Math.max(0, y1 - tagH)} width={w} height={tagH}
                fill={color}
              />
              <text
                x={x1 + 3} y={Math.max(tagH - 3, y1 - 3)}
                fill={overlayLabelColor()} fontSize={fontSize} fontWeight="600" fontFamily="sans-serif"
              >
                {localizedClassLabel(box.className, t)} {Math.round(box.confidence * 100)}%
              </text>
            </g>
          )
        }

        const x1 = box.x1 * 100
        const y1 = box.y1 * 100
        const w = (box.x2 - box.x1) * 100
        const h = (box.y2 - box.y1) * 100
        return (
          <g key={`${box.className}-${i}`}>
            <rect
              x={`${x1}%`} y={`${y1}%`} width={`${w}%`} height={`${h}%`}
              stroke={color} strokeWidth="2" fill="none"
            />
            <rect
              x={`${x1}%`} y={`${Math.max(0, y1 - 4)}%`} width={`${w}%`} height="4%"
              fill={color}
            />
            <text
              x={`${x1 + 0.5}%`} y={`${Math.max(2.8, y1 - 1)}%`}
              fill={overlayLabelColor()} fontSize="11" fontWeight="600" fontFamily="sans-serif"
            >
              {localizedClassLabel(box.className, t)} {Math.round(box.confidence * 100)}%
            </text>
          </g>
        )
      })}
    </svg>
  )
}

// ---------------------------------------------------------------------------
// ZoneEditorBar: interactive toolbar for drawing mode & zone actions
// ---------------------------------------------------------------------------

type DrawMode = 'freehand' | 'box' | 'points'

function ZoneEditorBar({
  drawMode,
  onChangeDrawMode,
  draftPoints,
  onUndo,
  onClear,
  onCancel,
  onSave,
  compact = false,
  testId
}: {
  drawMode: DrawMode
  onChangeDrawMode: (mode: DrawMode) => void
  draftPoints: Point[]
  onUndo?: () => void
  onClear?: () => void
  onCancel?: () => void
  onSave?: (points: Point[]) => void
  compact?: boolean
  testId?: string
}): JSX.Element {
  const { t } = useI18n()
  const [isDropdownOpen, setIsDropdownOpen] = useState(false)
  const dropdownRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!isDropdownOpen) return
    const handleClickOutside = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setIsDropdownOpen(false)
      }
    }
    window.addEventListener('mousedown', handleClickOutside)
    return () => window.removeEventListener('mousedown', handleClickOutside)
  }, [isDropdownOpen])

  return (
    <div
      data-testid={testId}
      className={`flex flex-row items-center justify-center flex-nowrap shrink-0 select-none ${compact ? 'gap-1' : 'gap-1.5 sm:gap-2'
        }`}
    >
      {/* Seletor de ferramenta de desenho */}
      <div ref={dropdownRef} className="relative shrink-0">
        <button
          type="button"
          onClick={() => setIsDropdownOpen((v) => !v)}
          className={`${compact ? 'h-7 px-1.5 text-[11px] rounded-lg' : 'h-8 sm:h-9 px-2.5 sm:px-3 text-xs rounded-xl'
            } bg-input/60 hover:bg-input text-text font-semibold border border-border/40 transition-colors flex items-center gap-1 whitespace-nowrap cursor-pointer`}
          title={t('monitoring.zoneEditor.selectTool')}
          aria-label={t('monitoring.zoneEditor.selectTool')}
        >
          {drawMode === 'freehand' ? (
            <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z" />
            </svg>
          ) : drawMode === 'box' ? (
            <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="3" width="18" height="18" rx="2" />
            </svg>
          ) : (
            <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z" />
              <circle cx="12" cy="10" r="3" />
            </svg>
          )}
          {!compact ? (
            <span>
              {drawMode === 'freehand'
                ? t('monitoring.zoneEditor.freehand')
                : drawMode === 'box'
                  ? t('monitoring.zoneEditor.box')
                  : t('monitoring.zoneEditor.points')}
            </span>
          ) : null}
          <svg className={`w-2.5 h-2.5 transition-transform ${isDropdownOpen ? 'rotate-180' : ''}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
            <path d="M6 9l6 6 6-6" />
          </svg>
        </button>

        {isDropdownOpen ? (
          <div className="absolute bottom-full mb-2 left-0 z-50 min-w-[190px] py-1 bg-card/95 border border-border/50 rounded-xl shadow-2xl backdrop-blur-md text-xs animate-fadeIn overflow-hidden">
            <button
              type="button"
              onClick={() => { onChangeDrawMode('freehand'); setIsDropdownOpen(false) }}
              className={`w-full text-left px-3 py-2 flex items-center gap-2.5 hover:bg-input transition-colors cursor-pointer ${drawMode === 'freehand' ? 'font-bold text-text bg-input/60' : 'text-text-muted hover:text-text'}`}
            >
              <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z" />
              </svg>
              <div>
                <div className="font-semibold">{t('monitoring.zoneEditor.freehand')}</div>
                <div className="text-[10px] text-text-muted">{t('monitoring.zoneEditor.freehandHint')}</div>
              </div>
            </button>
            <button
              type="button"
              onClick={() => { onChangeDrawMode('box'); setIsDropdownOpen(false) }}
              className={`w-full text-left px-3 py-2 flex items-center gap-2.5 hover:bg-input transition-colors cursor-pointer ${drawMode === 'box' ? 'font-bold text-text bg-input/60' : 'text-text-muted hover:text-text'}`}
            >
              <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="3" width="18" height="18" rx="2" />
              </svg>
              <div>
                <div className="font-semibold">{t('monitoring.zoneEditor.box')}</div>
                <div className="text-[10px] text-text-muted">{t('monitoring.zoneEditor.boxHint')}</div>
              </div>
            </button>
            <button
              type="button"
              onClick={() => { onChangeDrawMode('points'); setIsDropdownOpen(false) }}
              className={`w-full text-left px-3 py-2 flex items-center gap-2.5 hover:bg-input transition-colors cursor-pointer ${drawMode === 'points' ? 'font-bold text-text bg-input/60' : 'text-text-muted hover:text-text'}`}
            >
              <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z" />
                <circle cx="12" cy="10" r="3" />
              </svg>
              <div>
                <div className="font-semibold">{t('monitoring.zoneEditor.points')}</div>
                <div className="text-[10px] text-text-muted">{t('monitoring.zoneEditor.pointsHint')}</div>
              </div>
            </button>
          </div>
        ) : null}
      </div>

      <div className="w-px h-4 bg-border/40 mx-0.5 shrink-0" aria-hidden="true" />

      {onUndo ? (
        <button
          type="button"
          disabled={draftPoints.length === 0}
          onClick={onUndo}
          className={`${compact ? 'h-7 px-2 rounded-lg text-[11px]' : 'h-8 sm:h-9 px-2.5 sm:px-3 rounded-xl text-xs'
            } bg-transparent hover:bg-input text-text font-semibold border border-border/40 transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer`}
          title={t('monitoring.zoneEditor.undoShort')}
          aria-label={t('monitoring.zoneEditor.undoShort')}
        >
          <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 7v6h6" />
            <path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13" />
          </svg>
          {!compact ? <span>{t('monitoring.zoneEditor.undoShort')}</span> : null}
        </button>
      ) : null}

      {onClear ? (
        <button
          type="button"
          onClick={onClear}
          className={`${compact ? 'h-7 px-2 rounded-lg text-[11px]' : 'h-8 sm:h-9 px-2.5 sm:px-3 rounded-xl text-xs'
            } bg-transparent hover:bg-error/20 text-error hover:text-error font-semibold border border-border/40 transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer`}
          title={t('monitoring.zoneEditor.clearShort')}
          aria-label={t('monitoring.zoneEditor.clearShort')}
        >
          <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
          </svg>
          {!compact ? <span>{t('monitoring.zoneEditor.clearShort')}</span> : null}
        </button>
      ) : null}

      {onCancel ? (
        <button
          type="button"
          onClick={onCancel}
          className={`${compact ? 'h-7 px-2 rounded-lg text-[11px]' : 'h-8 sm:h-9 px-2.5 sm:px-3 rounded-xl text-xs'
            } bg-transparent hover:bg-input text-text font-semibold border border-border/40 transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer`}
          title={t('common.cancel')}
          aria-label={t('common.cancel')}
        >
          <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
          {!compact ? <span>{t('common.cancel')}</span> : null}
        </button>
      ) : null}

      {onSave ? (
        <button
          type="button"
          disabled={draftPoints.length < 3}
          onClick={() => onSave(draftPoints)}
          className={`${compact ? 'h-7 px-2.5 rounded-lg text-[11px]' : 'h-8 sm:h-9 px-3 sm:px-4 rounded-xl text-xs'
            } font-semibold transition-all shadow-md flex items-center gap-1.5 whitespace-nowrap shrink-0 border ${draftPoints.length >= 3
              ? 'bg-accent hover:bg-accent/80 text-text border-accent cursor-pointer'
              : 'bg-transparent text-text-muted/40 border-border/30 cursor-not-allowed'
            }`}
          title={draftPoints.length >= 3 ? t('monitoring.zoneEditor.saveReady') : t('monitoring.zoneEditor.saveNeedPoints')}
          aria-label={t('common.save')}
        >
          <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="20 6 9 17 4 12" />
          </svg>
          <span>{t('common.save')}</span>
        </button>
      ) : null}
    </div>
  )
}

// ---------------------------------------------------------------------------
// ZoneOverlay: interactive polygon selection & detection zone perimeter display
// ---------------------------------------------------------------------------

function ZoneOverlay({
  zone,
  showZone = true,
  draftPoints,
  isEditing,
  frameDims,
  fit,
  drawMode: externalDrawMode,
  onDrawModeChange: externalOnDrawModeChange,
  hideControls = false,
  onAddPoint,
  onSetPoints,
  onSave,
  onClear,
  onCancel,
  onUndo
}: {
  zone?: Point[] | null
  showZone?: boolean
  draftPoints: Point[]
  isEditing: boolean
  frameDims: { w: number; h: number } | null
  fit: 'cover' | 'contain' | 'slice'
  drawMode?: DrawMode
  onDrawModeChange?: (mode: DrawMode) => void
  hideControls?: boolean
  onAddPoint?: (pt: Point) => void
  onSetPoints?: (pts: Point[]) => void
  onSave?: (points: Point[]) => void
  onClear?: () => void
  onCancel?: () => void
  onUndo?: () => void
}): JSX.Element | null {
  const { t } = useI18n()
  const hasSavedZone = Boolean(zone && zone.length >= 3)
  // 'slice' acompanha o object-cover (preenche e corta); 'contain' segue o
  // object-contain. Ambos usam o viewBox do frame real para o desenho da área
  // não distorcer quando a proporção da tela difere da câmera.
  const frameW = frameDims?.w || 0
  const frameH = frameDims?.h || 0
  const usesFrame = (fit === 'contain' || fit === 'slice') && frameW > 0 && frameH > 0
  const isCompact = fit === 'cover'
  const vbW = usesFrame ? frameW : 1000
  const vbH = usesFrame ? frameH : 1000

  // Modo de desenho: 'freehand' (lápis livre), 'box' (retângulo) ou 'points' (clicar ponto a ponto)
  const [internalDrawMode, setInternalDrawMode] = useState<DrawMode>('freehand')
  const drawMode = externalDrawMode ?? internalDrawMode
  const setDrawMode = externalOnDrawModeChange ?? setInternalDrawMode
  const [isDropdownOpen, setIsDropdownOpen] = useState(false)
  const dropdownRef = useRef<HTMLDivElement | null>(null)

  // Arrastar/editar vértices existentes
  const [dragVertexIdx, setDragVertexIdx] = useState<number | null>(null)
  const dragVertexIdxRef = useRef<number | null>(null)
  dragVertexIdxRef.current = dragVertexIdx

  const draftPointsRef = useRef<Point[]>(draftPoints)
  draftPointsRef.current = draftPoints

  // Arrastar/mover polígono inteiro para reposicionar a área
  const dragPolygonStartRef = useRef<Point | null>(null)
  const dragPolygonInitialPointsRef = useRef<Point[]>([])

  const dragStartRef = useRef<Point | null>(null)
  const isDraggingRef = useRef(false)
  const [isDrawingFreehand, setIsDrawingFreehand] = useState(false)
  const freehandPointsRef = useRef<Point[]>([])

  // Global mouseup listener to guarantee drag release even outside SVG bounds
  useEffect(() => {
    if (!isEditing) return
    const handleGlobalMouseUp = () => {
      if (dragVertexIdxRef.current !== null) {
        dragVertexIdxRef.current = null
        setDragVertexIdx(null)
      }
      if (dragPolygonStartRef.current !== null) {
        dragPolygonStartRef.current = null
        dragPolygonInitialPointsRef.current = []
      }
    }
    window.addEventListener('mouseup', handleGlobalMouseUp)
    return () => window.removeEventListener('mouseup', handleGlobalMouseUp)
  }, [isEditing])

  // Fecha o dropdown ao clicar fora
  useEffect(() => {
    if (!isDropdownOpen) return
    const handleClickOutside = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setIsDropdownOpen(false)
      }
    }
    window.addEventListener('mousedown', handleClickOutside)
    return () => window.removeEventListener('mousedown', handleClickOutside)
  }, [isDropdownOpen])

  const getSvgNormPoint = (e: React.MouseEvent<SVGElement>): Point | null => {
    const target = e.currentTarget
    const svg = (target instanceof SVGSVGElement ? target : target.ownerSVGElement) as SVGSVGElement | null
    if (!svg) return null
    const pt = svg.createSVGPoint()
    pt.x = e.clientX
    pt.y = e.clientY
    const ctm = svg.getScreenCTM()
    if (!ctm) return null
    const p = pt.matrixTransform(ctm.inverse())
    const nx = Math.max(0, Math.min(1, p.x / vbW))
    const ny = Math.max(0, Math.min(1, p.y / vbH))
    return { x: Number(nx.toFixed(4)), y: Number(ny.toFixed(4)) }
  }

  const handleMouseDown = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!isEditing) return
    if (dragVertexIdxRef.current !== null || dragPolygonStartRef.current !== null) return

    const pt = getSvgNormPoint(e)
    if (!pt) return
    dragStartRef.current = pt
    isDraggingRef.current = false
    if (drawMode === 'freehand') {
      freehandPointsRef.current = [pt]
    }
  }

  const handleMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!isEditing) return
    const pt = getSvgNormPoint(e)
    if (!pt) return

    // 1. Edição de vértice: arrastar bolinha para ajustar a posição do ponto
    if (dragVertexIdxRef.current !== null && onSetPoints) {
      const idx = dragVertexIdxRef.current
      const currentList = draftPointsRef.current.length > 0 ? draftPointsRef.current : (isEditing ? draftPoints : (zone || []))
      const updated = [...currentList]
      if (idx >= 0 && idx < updated.length) {
        updated[idx] = pt
        draftPointsRef.current = updated
        onSetPoints(updated)
      }
      return
    }

    // 2. Translação da área inteira: arrastar o corpo do polígono
    if (dragPolygonStartRef.current && onSetPoints) {
      const start = dragPolygonStartRef.current
      const dx = pt.x - start.x
      const dy = pt.y - start.y
      const moved = dragPolygonInitialPointsRef.current.map((p) => ({
        x: Math.max(0, Math.min(1, Number((p.x + dx).toFixed(4)))),
        y: Math.max(0, Math.min(1, Number((p.y + dy).toFixed(4))))
      }))
      draftPointsRef.current = moved
      onSetPoints(moved)
      return
    }

    if (!dragStartRef.current || !onSetPoints) return
    const start = dragStartRef.current
    const distFromStart = Math.hypot(pt.x - start.x, pt.y - start.y)

    if (distFromStart > 0.012) {
      isDraggingRef.current = true
    }

    if (!isDraggingRef.current) return

    if (drawMode === 'box') {
      const box = createBoxFromCorners(start, pt)
      onSetPoints(box)
    } else if (drawMode === 'freehand') {
      // Modo Lápis Livre: desenha diretamente o traço contínuo sem bolinhas
      if (!isDrawingFreehand) {
        setIsDrawingFreehand(true)
      }
      const pts = freehandPointsRef.current
      const lastPt = pts[pts.length - 1] || start
      const distFromLast = Math.hypot(pt.x - lastPt.x, pt.y - lastPt.y)
      if (distFromLast >= 0.012) {
        pts.push(pt)
        onSetPoints([...pts])
      }
    }
  }

  const handleMouseUp = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!isEditing) return

    if (dragPolygonStartRef.current) {
      dragPolygonStartRef.current = null
      dragPolygonInitialPointsRef.current = []
      return
    }

    // Soltou o vértice que estava sendo editado/arrastado
    if (dragVertexIdxRef.current !== null) {
      dragVertexIdxRef.current = null
      setDragVertexIdx(null)
      return
    }

    if (!dragStartRef.current) return
    const pt = getSvgNormPoint(e)
    const wasDragging = isDraggingRef.current
    const currentMode = drawMode
    dragStartRef.current = null
    isDraggingRef.current = false
    setIsDrawingFreehand(false)

    if (!wasDragging) {
      // Clique pontual sem arrastar no modo 'points': insere vértice individual
      if (pt && currentMode === 'points' && onAddPoint) {
        onAddPoint(pt)
      }
    } else if (currentMode === 'freehand') {
      // Finalizou desenho livre com o lápis: simplifica pontos gerando vértices limpos e editáveis
      const pts = freehandPointsRef.current
      if (pts.length >= 3 && onSetPoints) {
        const simplified = simplifyPolygon(pts, 0.014)
        onSetPoints(simplified)
      }
    }
  }

  // Pontos ativos para renderizar: rascunho durante edição ou zona salva (respeita showZone quando não estiver em edição)
  const activePoints = isEditing ? draftPoints : (hasSavedZone && showZone !== false ? zone! : [])
  const svgPointsStr = activePoints.map((p) => `${p.x * vbW},${p.y * vbH}`).join(' ')

  const style: React.CSSProperties = usesFrame
    ? { position: 'absolute', top: 0, left: 0, width: '100%', height: '100%' }
    : {}

  return (
    <>
      {/* SVG polygon layer com suporte a lápis livre (freehand), retângulo e pontos */}
      <svg
        className={`absolute inset-0 w-full h-full z-20 ${isEditing ? 'cursor-crosshair pointer-events-auto select-none' : 'pointer-events-none'
          }`}
        style={style}
        viewBox={`0 0 ${vbW} ${vbH}`}
        preserveAspectRatio={usesFrame ? (fit === 'slice' ? 'xMidYMid slice' : 'xMidYMid meet') : 'none'}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUp}
      >
        {/* Polígono: em edição fica vermelho; salvo fica em azul claro com intensidade aumentada */}
        {activePoints.length >= 3 && !isDrawingFreehand ? (
          <polygon
            points={svgPointsStr}
            fill={zoneFillColor(isEditing)}
            stroke={zoneStrokeColor(isEditing)}
            strokeWidth={isEditing ? '2.5' : '1.8'}
            strokeDasharray={isEditing ? '6 4' : '5 3'}
            className={isEditing ? 'cursor-move pointer-events-auto' : ''}
            onMouseDown={(e) => {
              if (isEditing && !isDrawingFreehand && dragVertexIdxRef.current === null) {
                e.stopPropagation()
                const pt = getSvgNormPoint(e)
                if (pt) {
                  dragPolygonStartRef.current = pt
                  dragPolygonInitialPointsRef.current = [...activePoints]
                }
              }
            }}
          />
        ) : (isDrawingFreehand || activePoints.length >= 2) ? (
          /* Traço vermelho contínuo desenhado diretamente pelo lápis livre (sem bolinhas) */
          <polyline
            points={svgPointsStr}
            fill="none"
            stroke={zoneTraceColor()}
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ) : null}

        {/* Vértices/bolinhas editáveis: visíveis nos pontos da área para arrastar e ajustar, MAS NUNCA durante o traçado livre */}
        {isEditing && !isDrawingFreehand && activePoints.length >= 3 &&
          activePoints.map((p, idx) => {
            const isDraggingThis = dragVertexIdx === idx
            return (
              <g key={idx}>
                {/* Hit area invisível maior para facilitar agarrar com o mouse */}
                <circle
                  cx={p.x * vbW}
                  cy={p.y * vbH}
                  r={isCompact ? 12 : 18}
                  fill="transparent"
                  className="cursor-move pointer-events-auto"
                  onMouseDown={(e) => {
                    e.stopPropagation()
                    dragVertexIdxRef.current = idx
                    setDragVertexIdx(idx)
                  }}
                />
                <circle
                  cx={p.x * vbW}
                  cy={p.y * vbH}
                  r={isDraggingThis ? (isCompact ? 5.5 : 8) : (isCompact ? 3.5 : 5.5)}
                  fill={zoneVertexColor(isDraggingThis)}
                  stroke={zoneVertexStrokeColor()}
                  strokeWidth={isDraggingThis ? 2.5 : (isCompact ? 1.5 : 2)}
                  className="cursor-move pointer-events-none transition-transform"
                />
              </g>
            )
          })}
      </svg>

      {/* Durante edição: se os controles não forem ocultados para exibição externa, renderiza a barra */}
      {isEditing && !hideControls ? (
        <div
          data-testid={isCompact ? 'compact-zone-dock' : 'expanded-zone-dock'}
          className="absolute bottom-3 left-1/2 -translate-x-1/2 z-40 p-1.5 rounded-2xl bg-card/95 backdrop-blur-md border border-border/40 text-text shadow-2xl animate-fadeIn pointer-events-auto"
        >
          <ZoneEditorBar
            compact={isCompact}
            drawMode={drawMode}
            onChangeDrawMode={setDrawMode}
            draftPoints={draftPoints}
            onUndo={onUndo}
            onClear={onClear}
            onCancel={onCancel}
            onSave={onSave}
          />
        </div>
      ) : null}
    </>
  )
}

// ---------------------------------------------------------------------------
// Action button with distinct color themes, glow, and custom spring animations
// ---------------------------------------------------------------------------

function CardHeaderActionButton({
  icon,
  title,
  onClick,
  isActive = false,
  hoverTransform,
  tone = 'default',
  disabled = false,
  label,
}: {
  icon: React.ReactNode
  title: string
  onClick: (e: React.MouseEvent) => void
  isActive?: boolean
  hoverTransform: string
  tone?: 'default' | 'danger'
  disabled?: boolean
  label?: string
}) {
  const [hovered, setHovered] = useState(false)
  const isDanger = tone === 'danger'
  const toneClasses = isActive
    ? 'bg-input text-text border-border/80 shadow-sm'
    : isDanger
      ? 'text-text-muted hover:text-error hover:bg-error/15 border-transparent hover:border-error/20'
      : 'text-text-muted hover:text-text hover:bg-input/80 border-transparent hover:border-border/30'

  return (
    <button
      type="button"
      draggable={false}
      disabled={disabled}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation()
        onClick(e)
      }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setHovered(true)}
      onBlur={() => setHovered(false)}
      style={{
        transform: hovered ? (label ? 'scale(1.04)' : 'scale(1.08)') : 'scale(1)',
        transition: 'all 0.2s cubic-bezier(0.34, 1.56, 0.64, 1)',
      }}
      className={`${label ? 'h-8 px-2.5 gap-1.5 max-w-full' : 'w-7 h-7'} rounded-lg flex items-center justify-center border cursor-pointer select-none focus:outline-none focus-visible:ring-1.5 focus-visible:ring-border disabled:opacity-40 disabled:cursor-not-allowed ${toneClasses}`}
      title={title}
      aria-label={title}
    >
      <div
        style={{
          transform: hovered ? hoverTransform : 'none',
          transition: 'transform 0.25s cubic-bezier(0.34, 1.56, 0.64, 1)',
        }}
        className="flex items-center justify-center pointer-events-none"
      >
        {icon}
      </div>
      {label ? (
        <span className="whitespace-nowrap text-[11px] font-semibold leading-none">{label}</span>
      ) : null}
    </button>
  )
}

// ---------------------------------------------------------------------------
// Expanded-view toolbar: grouped dropdowns (icon + label) to keep the header
// on a single row even on narrow windows. Card buttons stay icon-only above
// the video; these live on the header's card background.
// ---------------------------------------------------------------------------

function ToolbarDropdown({
  group,
  label,
  icon,
  isOpen,
  onToggle,
  align = 'left',
  children
}: {
  group: string
  label: string
  icon: React.ReactNode
  isOpen: boolean
  onToggle: () => void
  align?: 'left' | 'right'
  children: React.ReactNode
}): JSX.Element {
  return (
    <div className="relative" data-tool-group={group}>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation()
          onToggle()
        }}
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        style={{ borderRadius: 10 }}
        className={`h-9 px-3 flex items-center gap-1.5 border cursor-pointer select-none transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/40 ${isOpen
          ? 'bg-input text-text border-border'
          : 'bg-input/50 hover:bg-input text-text-muted hover:text-text border-border/40'
          }`}
      >
        <span className="flex items-center justify-center w-4 h-4 shrink-0">{icon}</span>
        <span style={{ fontSize: 11 }} className="hidden md:inline whitespace-nowrap font-semibold leading-none">{label}</span>
        <svg
          className={`w-3 h-3 shrink-0 transition-transform ${isOpen ? 'rotate-180' : ''}`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>
      {isOpen ? (
        <div
          role="menu"
          style={{ minWidth: 220, marginTop: 6, borderRadius: 12 }}
          className={`absolute top-full z-50 py-1 border border-border/50 bg-card/95 backdrop-blur-md shadow-2xl animate-fadeIn overflow-hidden ${align === 'right' ? 'right-0' : 'left-0'
            }`}
        >
          {children}
        </div>
      ) : null}
    </div>
  )
}

function ToolbarMenuItem({
  icon,
  label,
  title,
  onClick,
  disabled = false,
  danger = false
}: {
  icon: React.ReactNode
  label: string
  title?: string
  onClick: () => void
  disabled?: boolean
  danger?: boolean
}): JSX.Element {
  const accessible = title || label
  return (
    <button
      type="button"
      role="menuitem"
      aria-label={accessible}
      title={accessible}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation()
        onClick()
      }}
      className={`w-full text-left px-3 py-2 flex items-center gap-2.5 text-xs transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${danger ? 'text-red-500 hover:bg-red-500/10' : 'text-text hover:bg-input'
        }`}
    >
      <span className="w-4 h-4 flex items-center justify-center shrink-0">{icon}</span>
      <span className="flex-1 min-w-0 truncate">{label}</span>
    </button>
  )
}

// ---------------------------------------------------------------------------
// Camera Card with Live Preview & Top Header Bar (Name, Expand & Close)
// ---------------------------------------------------------------------------

export const CameraCard = memo(function CameraCard({
  camera,
  boxes = EMPTY_DETECTIONS,
  zone,
  showBoxes = true,
  onToggleShowBoxes,
  showZone = true,
  onToggleShowZone,
  isEditingZone = false,
  onToggleEditZone,
  onSaveZone,
  onClearZone,
  onSnapshot,
  onRemove,
  onExpand,
  onReload,
  refreshKey = 0,
  isActive = true,
  index,
  isDragging = false,
  isDragOver = false,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop,
  onDragEnd,
  onDetections,
  hasMonitor = false,
  onContextMenu,
  reconnecting = false,
  suppressPump = false,
  isPaused = false,
  onTogglePause,
  onTogglePtz,
  isPtzOpen = false
}: {
  camera: CameraInfo
  boxes?: Detection[]
  zone?: Point[] | null
  showBoxes?: boolean
  onToggleShowBoxes?: () => void
  showZone?: boolean
  onToggleShowZone?: () => void
  isEditingZone?: boolean
  onToggleEditZone?: () => void
  onSaveZone?: (points: Point[]) => void
  onClearZone?: () => void
  onSnapshot: (cameraId: string) => Promise<void> | void
  onRemove?: (cameraId: string) => void
  onExpand?: (camera: CameraInfo) => void
  onReload?: (cameraId: string) => void
  refreshKey?: number
  isActive?: boolean
  index: number
  isDragging?: boolean
  isDragOver?: boolean
  onDragStart?: (e: React.DragEvent, index: number) => void
  onDragOver?: (e: React.DragEvent, index: number) => void
  onDragLeave?: (e: React.DragEvent) => void
  onDrop?: (e: React.DragEvent, index: number) => void
  onDragEnd?: (e: React.DragEvent) => void
  onDetections?: (cameraId: string, boxes: Detection[]) => void
  hasMonitor?: boolean
  onContextMenu?: (e: React.MouseEvent, camera: CameraInfo) => void
  /** True while watching the camera after "Limpar Cache e Conexões" until it is back online. */
  reconnecting?: boolean
  // Quando o ExpandedCameraModal está aberto para esta câmera, o modal já
  // bombeia frames de detecção para ela — o card por trás não precisa
  // duplicar a carga (2 fetchDirectFrame + 2 frame_pump por ciclo).
  suppressPump?: boolean
  isPaused?: boolean
  onTogglePause?: () => void
  onTogglePtz?: (camera: CameraInfo) => void
  isPtzOpen?: boolean
}): JSX.Element {
  const { t, locale } = useI18n()
  const cardRef = useRef<HTMLDivElement | null>(null)
  const frameCanvasRef = useRef<HTMLCanvasElement | null>(null)
  // Last frame from storage shown right after mount (app start / tab switch)
  // while the live stream reconnects — the reload icon spins meanwhile.
  const [cachedFrameShown, setCachedFrameShown] = useState(false)
  const cachedFrameShownRef = useRef(false)
  const [frozenFrame, setFrozenFrame] = useState<string | null>(() => readCachedFrame(camera.id))
  const [draftPoints, setDraftPoints] = useState<Point[]>([])
  const [drawMode, setDrawMode] = useState<DrawMode>('freehand')

  const wasEditingRef = useRef(false)
  useEffect(() => {
    if (isEditingZone && !wasEditingRef.current) {
      const initial = zone && zone.length >= 3 ? [...zone] : []
      setDraftPoints(initial.length > 20 ? simplifyPolygon(initial, 0.015) : initial)
    }
    wasEditingRef.current = isEditingZone
  }, [isEditingZone, zone])

  const handleAddDraftPoint = useCallback((pt: Point) => {
    setDraftPoints((prev) => {
      const next = [...prev, pt]
      return next.length >= 3 ? orderPointsClockwise(next) : next
    })
  }, [])

  const handleSetDraftPoints = useCallback((pts: Point[]) => {
    setDraftPoints(pts)
  }, [])

  const handleUndoDraftPoint = useCallback(() => {
    setDraftPoints((prev) => prev.slice(0, -1))
  }, [])

  const handleSaveDraftZone = useCallback((pts?: Point[]) => {
    const toSave = Array.isArray(pts) && pts.length >= 3 ? pts : draftPoints
    if (toSave.length >= 3 && onSaveZone) {
      onSaveZone(toSave)
    }
  }, [draftPoints, onSaveZone])

  const handleClearDraftZone = useCallback(() => {
    setDraftPoints([])
    onClearZone?.()
  }, [onClearZone])

  const handleCancelDraftZone = useCallback(() => {
    setDraftPoints([])
    onToggleEditZone?.()
  }, [onToggleEditZone])

  const [ready, setReady] = useState(false)
  // True apenas quando um frame REAL foi exibido no preview. Antes disso, o
  // card mostra o placeholder de status ("Conectando.../Iniciando câmera..."),
  // nunca uma moldura preta vazia.
  const [hasFrame, setHasFrame] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [flashing, setFlashing] = useState(false)
  const [printStatus, setPrintStatus] = useState<'idle' | 'capturing' | 'success'>('idle')
  const [reloading, setReloading] = useState(false)
  const [fps, setFps] = useState(0)
  const [kbs, setKbs] = useState(0)
  const [confirmingRemove, setConfirmingRemove] = useState(false)
  // Fase de conexão lenta/indisponível: se demorar demais sem frame, mostra feedback amigável
  const [isSlow, setIsSlow] = useState(false)
  const [isUnavailable, setIsUnavailable] = useState(false)
  const framesRef = useRef(0)
  const fpsTsRef = useRef(0)
  const frameDimsRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 })

  // Rastreadores de estado "commitado": evita chamar setHasFrame/setReady/
  // setError a CADA frame. Mesmo com bail-out do React, cada setState agenda
  // uma render pass do card — com 3 câmeras a 24fps isso eram ~216 renders/s
  // de vdom no main thread, competindo com o parse/draw (causa real da
  // oscilação de FPS 13-24). Com os refs, o card NÃO re-renderiza enquanto o
  // estado não muda de verdade.
  const hasFrameRef = useRef(false)
  const readyRef = useRef(false)
  const errorRef = useRef<string | null>(null)
  const lastPreviewFrameAtRef = useRef(0)
  const lastAutoReloadAtRef = useRef(0)
  const reloadingRef = useRef(false)
  reloadingRef.current = reloading

  // Último frame (bytes JPEG) do preview MJPEG — o pump de detecção reusa
  // este frame local em vez de baixar outro do node-core (ver pump abaixo).
  const lastFrameRef = useRef<Uint8Array | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const mseVideoRef = useRef<HTMLVideoElement | null>(null)
  const [msePlaying, setMsePlaying] = useState(false)
  const [mseFailed, setMseFailed] = useState(false)
  const isWebcam = camera.source === 'webcam' || camera.id.startsWith('webcam:')

  // Parser de preview em Web Worker (thread separada) — parse fora do main
  // thread; null = fallback inline (jsdom / worker indisponível).
  const parserWorkerRef = useRef<ParserWorker | null>(null)

  // Redraw de boxes apenas quando as detecções DESTA câmera mudam.
  const myDetections = boxes

  const handleTriggerExpand = useCallback(() => {
    if (frameCanvasRef.current && (hasFrame || cachedFrameShown)) {
      try {
        const snap = captureOptimizedSnapshot(frameCanvasRef.current)
        if (snap && snap.length > 100) {
          storeCachedFrame(camera.id, snap)
        }
      } catch {
        // ignore
      }
    }
    onExpand?.(camera)
  }, [camera, hasFrame, cachedFrameShown, onExpand])

  const fetchingRef = useRef(false)
  // A corrida visual de 8 s abaixo não cancela o POST do SDK. Sem este ref, o
  // próximo ciclo criava outro POST enquanto o anterior ainda estava no
  // node-core, acumulando comandos de frame_pump quando uma câmera RTSP estava
  // lenta. O worker já mantém a inferência em background; basta um request do
  // card por vez para receber os SSEs normalmente.
  const pumpingRef = useRef(false)

  // Refs para condições voláteis do pump (hasMonitor/suppressPump) que o poll
  // atualiza a cada 5s. Se elas estivessem nas deps do pump effect, QUALQUER
  // mudança re-executava o effect → `cancelled=true` do run antigo → o
  // frame_pump em andamento acordava com cancelled e descartava detections
  // válidas (e o POST órfão seguia no node-core). Com refs, o loop do pump
  // NUNCA reinicia por mudança de monitor — só lê o valor atual a cada ciclo.
  const hasMonitorRef = useRef(hasMonitor)
  hasMonitorRef.current = hasMonitor
  const suppressPumpRef = useRef(suppressPump)
  suppressPumpRef.current = suppressPump

  const isCardVisible = useCallback(() => {
    if (!isActive) return false
    const el = cardRef.current
    if (!el) return true
    if (typeof el.checkVisibility === 'function') {
      return el.checkVisibility()
    }
    return el.offsetParent !== null
  }, [isActive])

  useEffect(() => {
    setError(null)
  }, [refreshKey])

  // Confirmation overlay state: reset when the card switches camera.
  useEffect(() => {
    setConfirmingRemove(false)
  }, [camera.id])

  // Close the remove confirmation with Escape for keyboard users.
  useEffect(() => {
    if (!confirmingRemove) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setConfirmingRemove(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [confirmingRemove])

  // Feedback de conexão demorada: se ficar muito tempo sem frame, mostra
  // estados progressivos "Ainda conectando..." (12s) e "Câmera indisponível" (22s)
  // em vez de deixar "Conectando..." para sempre. Reseta ao receber frame, erro ou reload.
  useEffect(() => {
    if (hasFrame || error) {
      setIsSlow(false)
      setIsUnavailable(false)
      return
    }
    setIsSlow(false)
    setIsUnavailable(false)
    const slowTimer = setTimeout(() => setIsSlow(true), 12000)
    const unavailableTimer = setTimeout(() => {
      setIsSlow(true)
      setIsUnavailable(true)
    }, 22000)
    return () => {
      clearTimeout(slowTimer)
      clearTimeout(unavailableTimer)
    }
  }, [hasFrame, error, camera.id, reloading, refreshKey])

  // Warmup: single get_frame on mount plus a slow snapshot loop while the
  // page stays pre-mounted hidden. Keeps the backend stream warm and the
  // last-frame cache fresh, so opening the tab shows a recent image at once.
  // Foreground uses the continuous MJPEG reader; background never starts it.
  useEffect(() => {
    if (isPaused) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const warm = async (store: boolean) => {
      try {
        const res = await command<{ jpegBase64?: string }>('get_frame', { cameraId: camera.id })
        if (!cancelled) {
          const dataUrl = toCacheDataUrl(res?.jpegBase64)
          if (dataUrl) {
            if (store) storeCachedFrame(camera.id, dataUrl)
            // If no live stream frame has arrived yet, paint the warmup frame
            // immediately on the canvas so the card is never blank.
            if (!hasFrameRef.current) {
              const canvas = frameCanvasRef.current
              const ctx = canvas?.getContext('2d')
              if (canvas && ctx) {
                const img = new Image()
                img.onload = () => {
                  if (cancelled || hasFrameRef.current) return
                  try {
                    canvas.width = img.naturalWidth
                    canvas.height = img.naturalHeight
                    ctx.drawImage(img, 0, 0)
                    frameDimsRef.current = { w: img.naturalWidth, h: img.naturalHeight }
                    if (!cachedFrameShownRef.current) {
                      cachedFrameShownRef.current = true
                      setCachedFrameShown(true)
                    }
                  } catch { }
                }
                img.src = dataUrl
              }
            }
          }
        }
      } catch {
        // Visible loop retries.
      }
    }
    void warm(true)
    const hidden = typeof document !== 'undefined' && document.hidden
    if (shouldRunBackgroundWarmup({ isActive: isActive ?? true, isPaused, hidden })) {
      const tick = () => {
        if (cancelled) return
        const isHidden = typeof document !== 'undefined' && document.hidden
        if (!isHidden) void warm(true)
        if (!cancelled) timer = setTimeout(tick, BACKGROUND_WARMUP_INTERVAL_MS)
      }
      timer = setTimeout(tick, warmupStaggerMs(camera.id, BACKGROUND_WARMUP_INTERVAL_MS))
    }
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [camera.id, isPaused, isActive])

  const streamUrl = useMemo(() => {
    const deviceId = camera.id.startsWith('webcam:') ? camera.id.slice('webcam:'.length) : camera.id
    const base = (window as any).api?.getApiBaseUrl?.() || 'http://127.0.0.1:8000'
    const token = (window as any).api?.getSessionToken?.() || ''
    return `${base}/media/camera/stream/${encodeURIComponent(deviceId)}?ext=${EXT_ID}&token=${encodeURIComponent(token)}&r=${refreshKey}`
  }, [camera.id, refreshKey])

  // Low-CPU fMP4 MSE playback for RTSP cameras; falls back to MJPEG canvas on error.
  useEffect(() => {
    if (isWebcam || isPaused || isActive === false || mseFailed) {
      setMsePlaying(false)
      return
    }
    const fmp4Url = camera.fmp4Url
    const fmp4Mime = camera.fmp4Mime
    if (!fmp4Url || !fmp4Mime || typeof MediaSource === 'undefined' || !MediaSource.isTypeSupported(fmp4Mime)) {
      setMsePlaying(false)
      return
    }
    const video = mseVideoRef.current
    if (!video) return

    let cancelled = false
    const ac = new AbortController()
    const ms = new MediaSource()
    const objectUrl = URL.createObjectURL(ms)
    video.src = objectUrl

    const onSourceOpen = async () => {
      if (cancelled || ms.readyState !== 'open') return
      let sb: SourceBuffer
      try {
        sb = ms.addSourceBuffer(fmp4Mime)
        sb.mode = 'segments'
      } catch {
        if (!cancelled) setMseFailed(true)
        return
      }

      const queue: Uint8Array[] = []
      let appending = false

      const flush = () => {
        if (cancelled || appending || sb.updating || ms.readyState !== 'open') return
        if (sb.buffered.length > 0) {
          const end = sb.buffered.end(sb.buffered.length - 1)
          const lag = end - video.currentTime
          if (video.currentTime > 0 && lag > 3.0) {
            try {
              video.currentTime = end - 0.8
              video.playbackRate = 1.0
            } catch { }
          } else if (lag > 1.0) {
            if (video.playbackRate !== 1.08) video.playbackRate = 1.08
          } else if (video.playbackRate !== 1.0) {
            video.playbackRate = 1.0
          }
          const start = sb.buffered.start(0)
          if (video.currentTime - start > 10) {
            try {
              appending = true
              sb.remove(start, video.currentTime - 4)
              return
            } catch {
              appending = false
            }
          }
        }
        const next = queue.shift()
        if (!next) return
        try {
          appending = true
          sb.appendBuffer(new Uint8Array(next))
        } catch {
          appending = false
          if (!cancelled) setMseFailed(true)
        }
      }

      sb.addEventListener('updateend', () => {
        appending = false
        if (!cancelled) {
          if (video.paused && sb.buffered.length > 0) {
            void video.play().catch(() => { })
          }
          flush()
        }
      })

      try {
        const res = await fetch(fmp4Url, { signal: ac.signal })
        if (!res.ok || !res.body) {
          if (!cancelled) setMseFailed(true)
          return
        }
        const reader = res.body.getReader()
        while (!cancelled) {
          const { done, value } = await reader.read()
          if (done) break
          if (value && value.length > 0) {
            // Cap queued chunks if tab stalls to prevent memory growth
            if (queue.length > 32) queue.splice(0, queue.length - 8)
            queue.push(value)
            flush()
          }
        }
      } catch {
        if (!cancelled && !ac.signal.aborted) {
          setMseFailed(true)
        }
      }
    }

    const onPlaying = () => {
      if (!cancelled) {
        setMsePlaying(true)
        hasFrameRef.current = true
        lastPreviewFrameAtRef.current = Date.now()
        setHasFrame(true)
        if (video.videoWidth > 0 && video.videoHeight > 0) {
          frameDimsRef.current = { w: video.videoWidth, h: video.videoHeight }
        }
      }
    }
    const onTimeUpdate = () => {
      if (!cancelled && !video.paused && !video.ended) {
        lastPreviewFrameAtRef.current = Date.now()
      }
    }
    const onError = () => {
      if (!cancelled) setMseFailed(true)
    }

    ms.addEventListener('sourceopen', () => void onSourceOpen(), { once: true })
    video.addEventListener('playing', onPlaying)
    video.addEventListener('timeupdate', onTimeUpdate)
    video.addEventListener('error', onError)

    return () => {
      cancelled = true
      ac.abort()
      video.removeEventListener('playing', onPlaying)
      video.removeEventListener('timeupdate', onTimeUpdate)
      video.removeEventListener('error', onError)
      try {
        if (ms.readyState === 'open') ms.endOfStream()
      } catch { }
      video.removeAttribute('src')
      try {
        video.load()
      } catch { }
      URL.revokeObjectURL(objectUrl)
      setMsePlaying(false)
    }
  }, [camera.fmp4Url, camera.fmp4Mime, isWebcam, isPaused, isActive, mseFailed, refreshKey])

  const handleFrameLoad = () => {
    setReady(true)
    setHasFrame(true)
    setError(null)
  }

  // Show the last stored frame immediately on mount (app start / tab switch)
  // while the live stream reconnects; the reload icon spins until the first
  // live frame replaces it.
  useEffect(() => {
    if (!isActive) return
    if (hasFrameRef.current) return
    const cached = readCachedFrame(camera.id)
    if (!cached) return
    cachedFrameShownRef.current = true
    setCachedFrameShown(true)
    if (isPaused) {
      setFrozenFrame(cached)
    }
    const canvas = frameCanvasRef.current
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx) return
    const img = new Image()
    img.onload = () => {
      try {
        canvas.width = img.naturalWidth
        canvas.height = img.naturalHeight
        ctx.drawImage(img, 0, 0)
        frameDimsRef.current = { w: img.naturalWidth, h: img.naturalHeight }
      } catch {
        // Invalid cached frame: the live stream takes over on its own.
      }
    }
    img.src = cached
  }, [isActive, camera.id, isPaused])

  // Terminate the persistent MJPEG worker only when the card truly unmounts.
  const parserCallbacksRef = useRef<{
    onBitmap?: (bitmap: ImageBitmap, origW: number, origH: number) => void
    onFrame?: (frame: Uint8Array) => void
    onKbs?: (kbs: number) => void
  }>({})
  useEffect(() => {
    return () => {
      parserWorkerRef.current?.dispose()
      parserWorkerRef.current = null
    }
  }, [])

  // Preview ao vivo + FPS real. Usa o leitor MJPEG em JS (fetch + ReadableStream)
  // em vez do <img multipart/x-mixed-replace>, que no Chromium congela no mesmo
  // frame de forma aleatória e não deixa contar FPS.
  //
  // PERFORMANCE: o parse roda num Web Worker (thread separada) quando
  // disponível; o draw é direto com "latest-wins": se um decode ainda está em
  // andamento, só o último frame é guardado — nunca acumula fila de
  // createImageBitmap/drawImage no main thread. O canvas NUNCA é transferido:
  // se o worker falhar, o createMjpegReader inline assume na hora.
  // Preview unificado: tanto webcam quanto IP usam o MJPEG stream do
  // node-core (via hidden window para webcam, via FFmpeg/fetch para IP).
  // Antes a webcam usava `getUserMedia` local (`<video>`) em paralelo ao
  // `getUserMedia` da hidden window — 2 streams concorrentes no mesmo device
  // causavam `Failed to reserve output capture buffer` e travavam a webcam
  // quando a IP era adicionada (a hidden window tentava restart e competia).
  // Agora há só 1 `getUserMedia` (hidden window) e o preview de ambas é o mesmo
  // caminho de canvas + Worker, garantindo independência real.
  useEffect(() => {
    if (!isActive || isPaused) {
      parserWorkerRef.current?.stop()
      setFps(0)
      setKbs(0)
      if (isPaused) {
        if (hasFrameRef.current) {
          let snap = captureOptimizedSnapshot(frameCanvasRef.current)
          if (!snap && lastFrameRef.current && lastFrameRef.current.length > 0) {
            try {
              let binary = ''
              const bytes = lastFrameRef.current
              const len = bytes.byteLength
              for (let i = 0; i < len; i++) binary += String.fromCharCode(bytes[i])
              snap = `data:image/jpeg;base64,${btoa(binary)}`
            } catch { }
          }
          if (snap && snap.length > 100) {
            setFrozenFrame(snap)
            storeCachedFrame(camera.id, snap)
          } else {
            setFrozenFrame((prev) => prev || readCachedFrame(camera.id))
          }
        } else {
          setFrozenFrame((prev) => prev || readCachedFrame(camera.id))
        }
      }
      return
    }

    let cancelled = false
    const ac = new AbortController()
    const frameCanvas = frameCanvasRef.current
    const ctx = frameCanvas?.getContext('2d')
    if (!frameCanvas || !ctx) return

    let drawing = false
    let queued: Uint8Array | null = null

    // V-Sync Engine: sincroniza a renderização com a taxa de atualização da tela
    // e descarta quadros atrasados em rajadas de rede (latest-wins vsync).
    let pendingBitmap: ImageBitmap | HTMLImageElement | null = null
    let pendingW = 0
    let pendingH = 0
    let rafId: number | null = null

    const renderVsyncFrame = () => {
      rafId = null
      if (!pendingBitmap || cancelled) return
      const bmp = pendingBitmap
      const w = pendingW
      const h = pendingH
      pendingBitmap = null

      if (frameCanvas.width !== bmp.width) frameCanvas.width = bmp.width
      if (frameCanvas.height !== bmp.height) frameCanvas.height = bmp.height
      ctx.drawImage(bmp, 0, 0)

      if ('close' in bmp && typeof (bmp as ImageBitmap).close === 'function') {
        (bmp as ImageBitmap).close()
      }

      frameDimsRef.current = {
        w: w || bmp.width,
        h: h || bmp.height
      }

      framesRef.current++
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
      if (fpsTsRef.current === 0) fpsTsRef.current = now
      const elapsed = now - fpsTsRef.current
      if (elapsed >= 1000) {
        const realFps = Math.min(30, Math.round((framesRef.current * 1000) / elapsed))
        setFps(realFps)
        framesRef.current = 0
        fpsTsRef.current = now
      }

      // Persist the drawn frame (throttled) so a card remount shows it at once.
      if (shouldCaptureFrameCache(camera.id)) {
        try {
          const scaled = document.createElement('canvas')
          const scale = Math.min(1, 640 / Math.max(1, frameCanvas.width))
          scaled.width = Math.max(1, Math.round(frameCanvas.width * scale))
          scaled.height = Math.max(1, Math.round(frameCanvas.height * scale))
          const scaledCtx = scaled.getContext('2d')
          if (scaledCtx) {
            scaledCtx.drawImage(frameCanvas, 0, 0, scaled.width, scaled.height)
            storeCachedFrame(camera.id, scaled.toDataURL('image/jpeg', 0.6))
          }
        } catch {
          // best-effort cache
        }
      }

      if (cachedFrameShownRef.current) {
        cachedFrameShownRef.current = false
        setCachedFrameShown(false)
      }
      if (frozenFrame) {
        setFrozenFrame(null)
      }
      if (!hasFrameRef.current) {
        hasFrameRef.current = true
        setHasFrame(true)
      }
      if (!readyRef.current) {
        readyRef.current = true
        setReady(true)
      }
      if (errorRef.current !== null) {
        errorRef.current = null
        setError(null)
      }
    }

    const drawToCanvas = (
      bitmap: ImageBitmap | HTMLImageElement,
      origW = 0,
      origH = 0
    ): void => {
      if (pendingBitmap && 'close' in pendingBitmap && typeof (pendingBitmap as ImageBitmap).close === 'function') {
        (pendingBitmap as ImageBitmap).close()
      }
      pendingBitmap = bitmap
      pendingW = origW
      pendingH = origH

      // First live frame (or transition from cached frame): blit synchronously
      // without waiting for the next requestAnimationFrame tick (~16ms saved).
      if (!hasFrameRef.current || cachedFrameShownRef.current) {
        renderVsyncFrame()
        return
      }

      if (rafId === null) {
        rafId = typeof requestAnimationFrame === 'function'
          ? requestAnimationFrame(renderVsyncFrame)
          : (setTimeout(renderVsyncFrame, 16) as unknown as number)
      }
    }

    const drawFallback = (frame: Uint8Array): Promise<void> =>
      new Promise((resolve) => {
        const img = new Image()
        const url = URL.createObjectURL(new Blob([frame as Uint8Array<ArrayBuffer>], { type: 'image/jpeg' }))
        img.onload = () => {
          try {
            if (!cancelled) drawToCanvas(img, img.naturalWidth, img.naturalHeight)
          } catch {
            // ignora frame inválido
          } finally {
            URL.revokeObjectURL(url)
            resolve()
          }
        }
        img.onerror = () => {
          URL.revokeObjectURL(url)
          resolve()
        }
        img.src = url
      })

    const drawFrame = async (frame: Uint8Array): Promise<void> => {
      if (cancelled) return
      try {
        if (typeof createImageBitmap === 'function') {
          const dims = jpegDims(frame)
          if (dims && dims.w > 1280) {
            let scale = 0.5
            while (dims.w * scale > 1280) scale *= 0.5
            const rw = Math.max(1, Math.round(dims.w * scale))
            const rh = Math.max(1, Math.round(dims.h * scale))
            const bitmap = await createImageBitmap(frame as unknown as ImageBitmapSource, {
              resizeWidth: rw,
              resizeHeight: rh
            })
            if (cancelled) {
              bitmap.close()
              return
            }
            drawToCanvas(bitmap, dims.w, dims.h)
            bitmap.close()
            return
          }
          const bitmap = await createImageBitmap(frame as unknown as ImageBitmapSource)
          if (cancelled) {
            bitmap.close()
            return
          }
          drawToCanvas(bitmap, dims?.w || 0, dims?.h || 0)
          bitmap.close()
          return
        }
      } catch {
        // fallback para Image se createImageBitmap falhar
      }
      await drawFallback(frame)
    }

    const drawNext = (frame: Uint8Array): void => {
      if (cancelled) return
      if (drawing) {
        queued = frame
        return
      }
      drawing = true
      void drawFrame(frame).finally(() => {
        drawing = false
        if (queued && !cancelled) {
          const q = queued
          queued = null
          drawNext(q)
        }
      })
    }

    // Fonte dos frames: Web Worker com decodificação ImageBitmap em thread separada.
    // Reutiliza o Worker existente entre trocas de aba para eliminar o boot de ~50-150ms.
    parserCallbacksRef.current = {
      onBitmap: (bitmap, origW, origH) => {
        if (cancelled) {
          bitmap.close()
          return
        }
        lastPreviewFrameAtRef.current = Date.now()
        drawToCanvas(bitmap, origW, origH)
      },
      onFrame: (frame) => {
        if (cancelled) return
        lastFrameRef.current = frame
        lastPreviewFrameAtRef.current = Date.now()
        drawNext(frame)
      },
      onKbs: (measuredKbs) => {
        if (!cancelled) setKbs(measuredKbs)
      }
    }

    let parser = parserWorkerRef.current
    if (!parser) {
      parser = createParserWorker({
        // Keep this URL in page.tsx: in the dev symlink workflow the page is
        // served as a source module and `./mjpeg-worker.js` must resolve
        // relative to src/page.tsx (where src/mjpeg-worker.ts lives). Moving
        // this into another module breaks worker loading in dev.
        workerUrl: new URL('./mjpeg-worker.js', import.meta.url),
        onBitmap: (bitmap, origW, origH) => {
          if (parserCallbacksRef.current.onBitmap) {
            parserCallbacksRef.current.onBitmap(bitmap, origW, origH)
          } else {
            bitmap.close()
          }
        },
        onFrame: (frame) => parserCallbacksRef.current.onFrame?.(frame),
        onError: () => {
          // Silent reconnect in background without intrusive overlay
        },
        onFps: () => { },
        onKbs: (measuredKbs) => parserCallbacksRef.current.onKbs?.(measuredKbs)
      })
      parserWorkerRef.current = parser
    }
    if (parser) {
      parser.start(streamUrl)
      let inlineStarted = false
      const startInline = () => {
        if (cancelled || inlineStarted) return
        inlineStarted = true
        createMjpegReader(
          streamUrl,
          {
            onFrame: (frame) => {
              if (cancelled) return
              lastFrameRef.current = frame
              lastPreviewFrameAtRef.current = Date.now()
              drawNext(frame)
            },
            onError: () => {
              // Silent reconnect in background without intrusive overlay
            },
            onKbs: (measuredKbs) => {
              if (!cancelled) setKbs(measuredKbs)
            }
          },
          ac.signal
        )
      }
      const fallbackTimer = setTimeout(() => {
        if (parser.isReady()) return
        parser.dispose()
        parserWorkerRef.current = null
        startInline()
      }, 8000)
      return () => {
        clearTimeout(fallbackTimer)
        cancelled = true
        parserCallbacksRef.current = {}
        if (rafId !== null) {
          if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
          else clearTimeout(rafId)
          rafId = null
        }
        if (pendingBitmap && 'close' in pendingBitmap && typeof (pendingBitmap as ImageBitmap).close === 'function') {
          (pendingBitmap as ImageBitmap).close()
          pendingBitmap = null
        }
        ac.abort()
        parser.stop()
      }
    }

    // Fallback direto (jsdom / Worker indisponível).
    createMjpegReader(
      streamUrl,
      {
        onFrame: (frame) => {
          if (cancelled) return
          lastFrameRef.current = frame
          lastPreviewFrameAtRef.current = Date.now()
          drawNext(frame)
        },
        onError: () => {
          // Silent reconnect in background without intrusive overlay
        },
        onKbs: (measuredKbs) => {
          if (!cancelled) setKbs(measuredKbs)
        }
      },
      ac.signal
    )

    return () => {
      cancelled = true
      ac.abort()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [streamUrl, isActive, isPaused])

  // YOLO detection frame pump.
  // PERFORMANCE: o frame enviado é o ÚLTIMO frame (bytes) que o leitor MJPEG
  // do preview já recebeu (lastFrameRef) — convertido para base64 via Blob +
  // FileReader (encode em background), muito mais barato que o caminho antigo
  // que baixava o frame de novo do node-core (GET /frame re-encoda o JPEG em
  // base64 no thread único do host e devolve JSON gigante, disputando o push
  // do MJPEG). fetchDirectFrame vira fallback apenas para cold start.
  //
  // Quando a câmera tem MONITOR ATIVO, o monitor já roda YOLO ~1/s e envia os
  // boxes via vision_detections (SSE) — o pump do card seria redundante e só
  // somaria POSTs JSON no node-core + inferências no mutex global. Nesse caso
  // o pump é suprimido (os boxes chegam pelo SSE).
  useEffect(() => {
    if (!isActive) return
    let cancelled = false
    // Cadence adapts to the engine round-trip (see pump-cadence).
    let interval = PUMP_INTERVAL_MS
    // Último resultado de detecção recebido por esta câmera (persiste entre os
    // ciclos do pump dentro deste effect). Quando um frame_pump não responde a
    // tempo (timeout de PUMP_COMMAND_TIMEOUT_MS — engine ocupado / fila do
    // worker) ou falha, o ciclo redesenha ESTE último estado em vez de deixar o
    // canvas sem boxes: a detecção "congela" no último resultado conhecido e
    // volta a atualizar assim que o engine responder. Antes, o timeout não
    // redesenhava nada e o hold de 1.5s do applyDetections limpava os boxes —
    // por isso os quadrados só apareciam após trocar de aba (remount que
    // re-iniciava o pump e achava o engine livre).
    let lastBoxes: Detection[] = []
    let lastWarnTime = 0
    const WARN_MIN_INTERVAL_MS = 30_000 // no máximo 1 warn por 30s por câmera

    const run = async () => {
      if (cancelled || suppressPumpRef.current || document.hidden) {
        if (!cancelled) timerRef = setTimeout(run, interval)
        return
      }
      if (pumpingRef.current) {
        // A resposta do POST anterior ainda não chegou. Não criar uma segunda
        // chamada: o resultado pendente será entregue por SSE e o próximo
        // intervalo retoma o pump quando o transporte liberar.
        timerRef = setTimeout(run, interval)
        return
      }
      try {
        let jpegBase64: string | null = null
        // IP cameras: the worker already holds the newest stream frame, so the
        // pump carries only the camera id — no base64 JPEG round-trip.
        const useWorkerFrame = !isWebcam
        if (isWebcam && videoRef.current && (videoRef.current.readyState >= 2 || videoRef.current.videoWidth > 0)) {
          const v = videoRef.current
          const vw = v.videoWidth || 640
          const vh = v.videoHeight || 360
          frameDimsRef.current = { w: vw, h: vh }
          const tempCanvas = document.createElement('canvas')
          const scale = Math.min(640 / vw, 360 / vh, 1)
          tempCanvas.width = Math.max(1, Math.round(vw * scale))
          tempCanvas.height = Math.max(1, Math.round(vh * scale))
          const ctx = tempCanvas.getContext('2d')
          if (ctx) {
            ctx.drawImage(v, 0, 0, tempCanvas.width, tempCanvas.height)
            jpegBase64 = await canvasToBase64(tempCanvas, 0.7)
          }
        } else if (!useWorkerFrame && lastFrameRef.current && lastFrameRef.current.length > 0) {
          // Câmera IP: extrai os bytes do ÚLTIMO frame JPEG recebido pelo leitor MJPEG
          jpegBase64 = await blobToBase64(
            new Blob([lastFrameRef.current as Uint8Array<ArrayBuffer>], { type: 'image/jpeg' })
          )
        } else if (!useWorkerFrame && frameCanvasRef.current && (hasFrameRef.current || (frameDimsRef.current.w > 0 && frameDimsRef.current.h > 0))) {
          const c = frameCanvasRef.current
          const cw = frameDimsRef.current.w || c.width || 640
          const ch = frameDimsRef.current.h || c.height || 360
          const tempCanvas = document.createElement('canvas')
          const scale = Math.min(640 / cw, 360 / ch, 1)
          tempCanvas.width = Math.max(1, Math.round(cw * scale))
          tempCanvas.height = Math.max(1, Math.round(ch * scale))
          const ctx = tempCanvas.getContext('2d')
          if (ctx) {
            ctx.drawImage(c, 0, 0, tempCanvas.width, tempCanvas.height)
            jpegBase64 = await canvasToBase64(tempCanvas, 0.7)
          }
        } else if (!useWorkerFrame) {
          const parser = parserWorkerRef.current
          if (parser) {
            const buf = await parser.getFrame()
            if (buf && buf.length > 0) {
              jpegBase64 = await blobToBase64(
                new Blob([buf as Uint8Array<ArrayBuffer>], { type: 'image/jpeg' })
              )
            }
          }
        }
        // O cache de frame direto do host só recebe frames de webcam (push da
        // janela oculta). Para IP o frame vive no stream do worker: pular evita
        // um GET garantido em 404 a cada ciclo do pump.
        if (isWebcam) {
          if (!jpegBase64) {
            jpegBase64 = await fetchDirectFrame(camera.id).catch(() => null)
          }
          if (!jpegBase64) {
            const res = await command<{ jpegBase64?: string }>('get_frame', { cameraId: camera.id }).catch(() => null)
            jpegBase64 = res?.jpegBase64 || null
          }
        }
        const startedAt = Date.now()
        if (!cancelled && (useWorkerFrame || jpegBase64)) {
          // Timeout curto específico do pump: o frame_pump pode ficar na fila
          // do worker quando o poll (list_cameras a cada 5s) está processando
          // startMjpeg/ffmpeg. Com o timeout global de 35s, o pump ficava 35s
          // pendurado (POST órfão no node-core + "demorou demais"). Aqui ele
          // desiste em PUMP_COMMAND_TIMEOUT_MS e tenta no próximo ciclo.
          const request = command<{ detections?: Detection[]; engineBusy?: boolean; stale?: boolean }>(
            'frame_pump',
            useWorkerFrame ? { cameraId: camera.id } : { cameraId: camera.id, jpegBase64 }
          )
          pumpingRef.current = true
          void request.catch(() => { }).finally(() => {
            pumpingRef.current = false
          })
          const res = await Promise.race([
            request,
            new Promise<null>((resolve) => setTimeout(() => resolve(null), PUMP_COMMAND_TIMEOUT_MS))
          ])
          if (res === null) {
            // Timeout do frame_pump: libera pumpingRef para não travar próximos ciclos
            pumpingRef.current = false
          }
          if (res?.detections && Array.isArray(res.detections) && !cancelled) {
            lastBoxes = res.detections
            // Atualiza o state via onDetections (React redesenha o SVG).
            // Se detections for [], o applyDetections limpa os boxes após o HOLD_MS.
            onDetections?.(camera.id, res.detections)
          } else if (res === null && lastBoxes.length > 0 && !cancelled) {
            // Apenas se for TIMEOUT estrito (res === null) mantém temporariamente os boxes anteriores
            onDetections?.(camera.id, lastBoxes)
          } else if (!cancelled) {
            // DIAG: frame_pump respondeu mas sem detections (vazio/erro silencioso ou timeout)
            try {
              const now = Date.now()
              if (now - lastWarnTime >= WARN_MIN_INTERVAL_MS) {
                lastWarnTime = now
                console.warn(
                  `[vision-diag][${camera.id}] frame_pump sem detections: ${res === null ? 'timeout-pump' : JSON.stringify(res)}`
                )
              }
            } catch {
              const now = Date.now()
              if (now - lastWarnTime >= WARN_MIN_INTERVAL_MS) {
                lastWarnTime = now
                console.warn(`[vision-diag][${camera.id}] frame_pump sem detections (unserializable)`)
              }
            }
          }
        } else if (!jpegBase64) {
          // DIAG: nenhum frame disponível — preview morto, fetchDirectFrame 404 ou get_frame falhou
          if (Date.now() - lastWarnTime >= WARN_MIN_INTERVAL_MS) {
            lastWarnTime = Date.now()
            console.warn(
              `[vision-diag][${camera.id}] pump sem frame (lastFrame=${lastFrameRef.current?.length ?? 'null'}, parser=${parserWorkerRef.current ? 'sim' : 'não'}, webcam=${isWebcam ? (videoRef.current ? `ready=${videoRef.current.readyState}` : 'sem-video') : 'não'})`
            )
          }
        }
        // Backs off when the engine round-trip is slow, recovers when free.
        interval = nextPumpIntervalMs(interval, Date.now() - startedAt)
      } catch (err) {
        // DIAG: erros silenciosos
        pumpingRef.current = false
        const now = Date.now()
        const message = err instanceof Error ? err.message : String(err)
        if (message === 'no frame available') {
          // Câmera IP ainda sem frame no worker (iniciando/reconectando): é o
          // mesmo caso do caminho "sem frame", nunca um erro de engine.
          if (now - lastWarnTime >= WARN_MIN_INTERVAL_MS) {
            lastWarnTime = now
            console.warn(`[vision-diag][${camera.id}] pump sem frame (worker sem frame local)`)
          }
        } else if (now - lastWarnTime >= WARN_MIN_INTERVAL_MS) {
          lastWarnTime = now
          console.warn(`[vision-diag][${camera.id}] pump erro:`, message)
        }
      } finally {
        if (!cancelled) {
          timerRef = setTimeout(run, interval)
        }
      }
    }

    const stagger = (hashCode(camera.id) % 3) * (interval / 3)
    let timerRef = setTimeout(run, stagger)

    // Retoma o pump imediatamente quando a página voltar a ficar visível
    // (janela restaurada/aba do app re-focada): sem o listener, o próximo
    // ciclo só rodaria no próximo intervalo (até 2.5s em economy). O pump em si
    // nunca morre no hidden (só pausa e re-agenda), mas este listener torna o
    // resume instantâneo — mesmo comportamento de um remount por troca de aba.
    const onVisibility = () => {
      if (!cancelled && !document.hidden) {
        clearTimeout(timerRef)
        timerRef = setTimeout(run, 0)
        // Reset imediato da conexão do stream MJPEG para descongelar o canvas na hora
        try {
          parserWorkerRef.current?.reset?.()
        } catch { }
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('focus', onVisibility)

    return () => {
      cancelled = true
      clearTimeout(timerRef)
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('focus', onVisibility)
    }
    // hasMonitor/suppressPump NÃO estão nas deps: mudanças no monitor (poll 5s)
    // NÃO devem reiniciar o loop do pump (causava descarte de detections + POSTs
    // órfãos). A condição é lida via ref a cada ciclo.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [camera.id, isActive, isPaused])

  const handleTakeSnapshot = async () => {
    setFlashing(true)
    setTimeout(() => setFlashing(false), 200)
    setPrintStatus('capturing')
    try {
      await onSnapshot(camera.id)
      setPrintStatus('success')
      setTimeout(() => setPrintStatus('idle'), 1800)
    } catch {
      setPrintStatus('idle')
    }
  }

  const handleReloadCamera = async () => {
    setReloading(true)
    setError(null)
    try {
      const res = await command<{ jpegBase64?: string; cameraId?: string }>('reload_camera', {
        cameraId: camera.id,
        cameraName: camera.name
      })
      if (res.jpegBase64) {
        // O preview é o stream MJPEG; o reload apenas marca pronto. O pump
        // reusa o próximo frame do stream, então nada a guardar aqui.
        setReady(true)
        setHasFrame(true)
      }
      setError(null)
      // A replug can change the deviceId while keeping the same name — sync the
      // card with the resolved id so polling stops hitting the stale one.
      if (res.cameraId && res.cameraId !== camera.id) {
        onReload?.(res.cameraId)
      } else {
        onReload?.(camera.id)
      }
    } catch {
      // Clear error overlay on reload attempt so live frames aren't obscured;
      // live polling retries automatically and poll() updates card state.
      setError(null)
      onReload?.(camera.id)
    } finally {
      setReloading(false)
    }
  }

  const handleReloadCameraRef = useRef(handleReloadCamera)
  handleReloadCameraRef.current = handleReloadCamera

  useEffect(() => {
    lastPreviewFrameAtRef.current = 0
    lastAutoReloadAtRef.current = 0
  }, [camera.id, refreshKey])

  // Synchronize frozen frame when camera is paused so the background never goes black
  useEffect(() => {
    if (isPaused) {
      if (hasFrameRef.current) {
        let snap = captureOptimizedSnapshot(frameCanvasRef.current)
        if (!snap && lastFrameRef.current && lastFrameRef.current.length > 0) {
          try {
            let binary = ''
            const bytes = lastFrameRef.current
            const len = bytes.byteLength
            for (let i = 0; i < len; i++) binary += String.fromCharCode(bytes[i])
            snap = `data:image/jpeg;base64,${btoa(binary)}`
          } catch { }
        }
        if (snap && snap.length > 100) {
          setFrozenFrame(snap)
          storeCachedFrame(camera.id, snap)
        } else {
          setFrozenFrame((prev) => prev || readCachedFrame(camera.id))
        }
      } else {
        setFrozenFrame((prev) => prev || readCachedFrame(camera.id))
      }
    } else {
      setFrozenFrame(null)
    }
  }, [isPaused, camera.id])

  // Same recovery as the manual reload button, triggered when the preview
  // freezes mid-stream (frames arrived before, then silence). Webcams are
  // excluded because their host reacquire is destructive to the capture device.
  useEffect(() => {
    if (!isActive || isWebcam || isPaused) return
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      if (!hasFrameRef.current || reloadingRef.current) return
      if (!isRtspMidStreamStalled(lastPreviewFrameAtRef.current)) return
      const now = Date.now()
      if (now - lastAutoReloadAtRef.current < 30000) return
      lastAutoReloadAtRef.current = now
      setFps(0)
      setKbs(0)
      void handleReloadCameraRef.current()
    }, 5000)
    return () => clearInterval(timer)
  }, [isActive, isWebcam, isPaused, camera.id])

  return (
    <div
      ref={cardRef}
      data-camera-card-id={camera.id}
      draggable={!isEditingZone}
      onContextMenu={(e) => {
        if (!isEditingZone && onContextMenu) {
          e.preventDefault()
          e.stopPropagation()
          onContextMenu(e, camera)
        }
      }}
      onDragStart={(e) => onDragStart?.(e, index)}
      onDragOver={(e) => onDragOver?.(e, index)}
      onDragLeave={(e) => onDragLeave?.(e)}
      onDrop={(e) => onDrop?.(e, index)}
      onDragEnd={(e) => onDragEnd?.(e)}
      className="group flex flex-col min-w-0 h-full"
    >
      {/* Outside Top Left: Camera Name + Monitors count in gray */}
      <div className="flex items-center justify-between gap-2 px-1 mb-1.5 min-w-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="text-xs font-semibold text-text-muted truncate" title={camera.name}>
            {formatCameraName(camera.name, camera.source, t)}
          </span>
          {camera.monitors > 0 ? (
            <span className="text-[10px] font-medium text-text-muted/80 bg-input/60 rounded-full px-1.5 py-0.5 shrink-0">
              {camera.monitors} mon
            </span>
          ) : null}
        </div>
      </div>

      <div
        className={`relative flex flex-col h-full rounded-lg bg-card border overflow-hidden shadow-md transition-all ${isDragging
          ? 'opacity-40 scale-95 border-emerald-500/50'
          : isDragOver
            ? 'border-2 border-emerald-400 bg-emerald-500/10 shadow-emerald-500/20 scale-[1.02]'
            : 'border-border/30 hover:border-border/60'
          }`}
      >
        <div
          className="relative w-full aspect-video bg-input/40 rounded-t-lg overflow-hidden shrink-0 cursor-pointer select-none"
          style={{ aspectRatio: '16 / 9' }}
          onDoubleClick={(e) => {
            if (!isEditingZone && onExpand) {
              e.stopPropagation()
              handleTriggerExpand()
            }
          }}
          title={isEditingZone ? undefined : t('cameras.dblClickZoom')}
        >
          <canvas
            ref={frameCanvasRef}
            data-camera-id={camera.id}
            className={`absolute inset-0 w-full h-full object-cover ${hasFrame || cachedFrameShown || isPaused ? 'block' : 'opacity-0'}`}
          />
          <video
            ref={mseVideoRef}
            autoPlay
            muted
            playsInline
            className={`absolute inset-0 w-full h-full object-cover pointer-events-none ${msePlaying && !isPaused ? 'block' : 'hidden'}`}
          />
          {/* Imagem estática persistente do último frame enquanto pausada */}
          {isPaused && (frozenFrame || readCachedFrame(camera.id)) ? (
            <img
              src={frozenFrame || readCachedFrame(camera.id) || undefined}
              alt=""
              aria-hidden="true"
              className="absolute inset-0 w-full h-full object-cover pointer-events-none select-none z-10"
            />
          ) : null}
          {!hasFrame && !cachedFrameShown && !isPaused && (
            <div className="absolute inset-0 w-full h-full flex flex-col items-center justify-center text-xs text-text-muted bg-input/60 p-3 text-center gap-1">
              <VisionBlinkStyleTag />
              <span className="vision-eye-blink">
                <VisionIcon className="w-5 h-5 text-text-muted" />
              </span>
              <span className="font-medium leading-none">{cameraPlaceholderStatus(camera, reloading || reconnecting, error, isSlow, isUnavailable, t)}</span>
              {cameraPlaceholderSubtitle(camera, reloading || reconnecting, error, isSlow, isUnavailable, t) && (
                <span className="text-[10px] leading-tight opacity-80">{cameraPlaceholderSubtitle(camera, reloading || reconnecting, error, isSlow, isUnavailable, t)}</span>
              )}
            </div>
          )}
          {isPaused && (
            <div
              className="absolute inset-0 z-30 flex flex-col items-center justify-center bg-transparent p-4 text-center cursor-pointer select-none"
              onClick={(e) => {
                e.stopPropagation()
                onTogglePause?.()
              }}
            >
              <div
                className="w-12 h-12 rounded-full bg-card/85 hover:bg-card border border-border/60 text-text hover:text-emerald-400 flex items-center justify-center mb-2 shadow-2xl backdrop-blur-md transition-all hover:scale-110 active:scale-95 cursor-pointer"
                title={t('cameras.resumeVideo')}
              >
                <svg className="w-5 h-5 ml-0.5" viewBox="0 0 24 24" fill="currentColor">
                  <polygon points="5 3 19 12 5 21 5 3" />
                </svg>
              </div>
              <div className="bg-card/85 backdrop-blur-md border border-border/50 px-3 py-1 rounded-full shadow-lg flex flex-col items-center">
                <span className="text-xs font-semibold text-text">{t('cameras.pausedBadge')}</span>
                <span className="text-[10px] text-text-muted">{t('cameras.pausedSubtitle')}</span>
              </div>
            </div>
          )}
          {/* Bounding boxes — SVG overlay (filtrado por zona, respeita Mostrar boxes) */}
          <SvgBoxOverlay boxes={showBoxes === false ? EMPTY_DETECTIONS : myDetections} frameDims={frameDimsRef.current} fit="cover" zone={zone} />

          {/* Camada interativa de seleção de área (polígono) */}
          <ZoneOverlay
            zone={zone}
            showZone={showZone}
            draftPoints={draftPoints}
            isEditing={isEditingZone}
            frameDims={frameDimsRef.current}
            fit="cover"
            drawMode={drawMode}
            onDrawModeChange={setDrawMode}
            hideControls={true}
            onAddPoint={handleAddDraftPoint}
            onSetPoints={handleSetDraftPoints}
            onSave={handleSaveDraftZone}
            onClear={handleClearDraftZone}
            onCancel={handleCancelDraftZone}
            onUndo={handleUndoDraftPoint}
          />

          {/* Real-time transfer rate in KB/S (top-right corner, Yoosee style) */}
          {hasFrame && kbs > 0 && !isEditingZone ? (
            <div className="absolute top-2 right-2 z-20 text-[10px] font-mono font-semibold bg-card/65 text-accent px-1.5 py-0.5 rounded shadow-sm tracking-wide">
              {kbs} KB/S
            </div>
          ) : null}

          {/* Shutter Flash Animation Effect */}
          {flashing ? (
            <div className="absolute inset-0 bg-white/80 z-30 transition-opacity duration-200 pointer-events-none" />
          ) : null}

          {error ? (
            <div className={`absolute z-20 p-3 pointer-events-none ${hasFrame || cachedFrameShown ? 'bottom-2 left-2 right-2 flex justify-center' : 'inset-0 flex items-center justify-center bg-card/75'}`}>
              <div className="flex items-center gap-2 bg-card/85 backdrop-blur-md px-3 py-1.5 rounded-full border border-highlight/40 text-xs text-highlight shadow-lg animate-pulse">
                <span className="w-2 h-2 rounded-full bg-highlight animate-ping shrink-0" />
                <span>{error}</span>
              </div>
            </div>
          ) : null}

          {/* Top Header Bar Inside Card: Zone Pen, Expand & Close/Remove Buttons */}
          <div
            draggable={false}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            className={`absolute top-0 right-0 z-30 flex items-center gap-0.5 bg-card/90 backdrop-blur-md p-1 rounded-bl-xl border-b border-l border-border/40 shadow-sm transition-all duration-200 ${isEditingZone || confirmingRemove
              ? 'opacity-100 scale-100'
              : 'opacity-0 scale-95 group-hover:opacity-100 group-hover:scale-100 focus-within:opacity-100 focus-within:scale-100 max-sm:opacity-100 max-sm:scale-100'
              }`}
          >
            {onToggleEditZone ? (
              <CardHeaderActionButton
                isActive={isEditingZone}
                hoverTransform="rotate(-30deg) translateY(-2px) scale(1.15)"
                title={
                  isEditingZone
                    ? t('cameras.zoneFinishCancel')
                    : zone && zone.length >= 3
                      ? t('cameras.zoneEditActive')
                      : t('cameras.zoneDefine')
                }
                onClick={() => onToggleEditZone()}
                icon={
                  <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.623l4.353-1.32a2 2 0 0 0 .83-.497z" />
                    <path d="m15 5 4 4" />
                  </svg>
                }
              />
            ) : null}
            {onToggleShowBoxes ? (
              <CardHeaderActionButton
                hoverTransform="scale(1.2)"
                title={showBoxes === false ? t('cameras.showBoxes') : t('cameras.hideBoxes')}
                onClick={() => onToggleShowBoxes()}
                icon={
                  showBoxes === false ? (
                    <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.127 2.29" />
                      <path d="M14.084 14.158a3 3 0 0 1-4.242-4.242" />
                      <path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143" />
                      <path d="m2 2 20 20" />
                    </svg>
                  ) : (
                    <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" />
                      <circle cx="12" cy="12" r="3" />
                    </svg>
                  )
                }
              />
            ) : null}
            {onToggleShowZone ? (
              <CardHeaderActionButton
                hoverTransform="scale(1.2)"
                title={showZone === false ? t('cameras.showZone') : t('cameras.hideZone')}
                onClick={() => onToggleShowZone()}
                icon={
                  showZone === false ? (
                    <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <polygon points="4 4 19 3 20 15 13 21 3 14" strokeDasharray="3 2" fill="none" />
                      <line x1="2" y1="2" x2="22" y2="22" strokeWidth="2.2" />
                    </svg>
                  ) : (
                    <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <polygon points="4 4 19 3 20 15 13 21 3 14" strokeDasharray="3 2" fill="none" />
                      <circle cx="4" cy="4" r="1.5" fill="currentColor" />
                      <circle cx="19" cy="3" r="1.5" fill="currentColor" />
                      <circle cx="20" cy="15" r="1.5" fill="currentColor" />
                      <circle cx="13" cy="21" r="1.5" fill="currentColor" />
                      <circle cx="3" cy="14" r="1.5" fill="currentColor" />
                    </svg>
                  )
                }
              />
            ) : null}
            {(onToggleEditZone || onToggleShowBoxes || onToggleShowZone) && (onExpand || onRemove) ? (
              <div className="h-3 w-px bg-border/40 mx-0.5" />
            ) : null}
            {onExpand ? (
              <CardHeaderActionButton
                hoverTransform="scale(1.2)"
                title={t('cameras.expandImage')}
                onClick={() => handleTriggerExpand()}
                icon={
                  <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
                  </svg>
                }
              />
            ) : null}
            {onRemove ? (
              <CardHeaderActionButton
                tone="danger"
                hoverTransform="rotate(90deg) scale(1.15)"
                title={
                  camera.source === 'ip'
                    ? t('cameras.removeIpFull')
                    : t('cameras.removeDisplay')
                }
                onClick={() => setConfirmingRemove(true)}
                icon={
                  <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                    <line x1="18" y1="6" x2="6" y2="18" />
                    <line x1="6" y1="6" x2="18" y2="18" />
                  </svg>
                }
              />
            ) : null}
          </div>

          {/* Remove confirmation card: asks before closing/removing the camera */}
          {confirmingRemove && onRemove ? (
            <div
              className="absolute inset-0 z-40 flex items-center justify-center p-3 bg-card/60"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation()
                setConfirmingRemove(false)
              }}
              onDoubleClick={(e) => e.stopPropagation()}
            >
              <div
                role="alertdialog"
                aria-modal="false"
                aria-label={t('cameras.removeConfirmTitle')}
                className="w-auto max-w-[220px] rounded-xl bg-card border border-border/50 shadow-2xl px-3.5 py-3 text-center animate-fadeIn"
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
              >
                <p className="text-[13px] font-bold text-text leading-tight">
                  {t('cameras.removeConfirmTitle')}
                </p>
                <p className="text-[11px] text-text-muted mt-1 leading-snug">
                  {camera.source === 'ip'
                    ? t('cameras.removeConfirmIpDesc', { name: formatCameraName(camera.name, camera.source, t) })
                    : t('cameras.removeConfirmWebcamDesc', { name: formatCameraName(camera.name, camera.source, t) })}
                </p>
                <div className="flex items-center justify-center gap-2 mt-3">
                  <button
                    type="button"
                    onClick={() => setConfirmingRemove(false)}
                    className="text-[11px] font-semibold rounded-lg px-2.5 py-1.5 bg-transparent hover:bg-input border border-border/40 text-text-muted hover:text-text transition-all active:scale-95 cursor-pointer"
                  >
                    {t('common.cancel')}
                  </button>
                  <button
                    type="button"
                    autoFocus
                    onClick={() => {
                      setConfirmingRemove(false)
                      onRemove(camera.id)
                    }}
                    className="text-[11px] font-semibold rounded-lg px-2.5 py-1.5 bg-input hover:bg-card border border-border/40 text-text transition-all active:scale-95 cursor-pointer"
                  >
                    {t('cameras.removeConfirmYes')}
                  </button>
                </div>
              </div>
            </div>
          ) : null}
        </div>

        {isEditingZone ? (
          <div
            data-testid="card-zone-dock"
            className="flex items-center justify-center px-2 py-2 bg-card/95 shrink-0 border-t border-border/30 overflow-x-auto animate-fadeIn select-none"
          >
            <ZoneEditorBar
              compact
              drawMode={drawMode}
              onChangeDrawMode={setDrawMode}
              draftPoints={draftPoints}
              onUndo={handleUndoDraftPoint}
              onClear={handleClearDraftZone}
              onCancel={handleCancelDraftZone}
              onSave={handleSaveDraftZone}
            />
          </div>
        ) : (
          <div className="flex items-center justify-between px-3 py-2 bg-card/95 shrink-0 border-t border-border/30">
            <span className="text-[11px] text-text-muted font-medium px-1 flex items-center gap-1.5">
              <span className={`w-1.5 h-1.5 rounded-full ${isPaused ? 'bg-amber-500' : camera.online ? 'bg-emerald-500 animate-pulse' : 'bg-red-500'}`} />
              {isPaused ? t('cameras.pausedBadge') : camera.source === 'webcam' ? t('cameras.optWebcam') : t('cameras.mjpegTag')}
            </span>

            <div className="flex items-center gap-1.5 shrink-0">
              {/* PTZ: controle de giro e posição para câmeras IP */}
              {camera.source !== 'webcam' && onTogglePtz && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    onTogglePtz(camera)
                  }}
                  className={`w-7 h-7 rounded-lg border transition-all flex items-center justify-center shadow-md active:scale-95 cursor-pointer ${isPtzOpen
                    ? 'bg-card text-text border-border shadow-sm'
                    : 'bg-input hover:bg-card border-border/40 text-text-muted hover:text-text'
                    }`}
                  title={t('cameras.ptzControl')}
                  aria-label={t('cameras.ptzControl')}
                >
                  <svg
                    className="w-3.5 h-3.5"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                  >
                    <circle cx="12" cy="12" r="9.5" strokeWidth="1.6" />
                    <circle cx="12" cy="12" r="3.2" strokeWidth="1.2" opacity="0.6" />
                    <circle cx="12" cy="6.2" r="1.4" fill="currentColor" stroke="none" />
                    <circle cx="12" cy="17.8" r="1.4" fill="currentColor" stroke="none" />
                    <circle cx="6.2" cy="12" r="1.4" fill="currentColor" stroke="none" />
                    <circle cx="17.8" cy="12" r="1.4" fill="currentColor" stroke="none" />
                  </svg>
                </button>
              )}
              {/* Reload: rebuild the camera source when the feed is stuck */}
              <button
                disabled={reloading}
                onClick={() => void handleReloadCamera()}
                className="w-7 h-7 rounded-lg bg-input hover:bg-card border border-border/40 text-text transition-all flex items-center justify-center shadow-md active:scale-95 disabled:opacity-70"
                title={t('cameras.reload')}
                aria-label={t('cameras.reload')}
              >
                <svg
                  className={`w-3.5 h-3.5 ${reloading || reconnecting || cachedFrameShown ? 'animate-spin' : ''}`}
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M23 4v6h-6M1 20v-6h6M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
                </svg>
              </button>

              {/* Interactive Print Button with Depth & State Feedback */}
              <button
                disabled={printStatus === 'capturing'}
                onClick={handleTakeSnapshot}
                className={`text-[11px] font-medium rounded-lg px-3 py-1.5 transition-all flex items-center gap-1.5 shadow-md active:scale-95 border border-border/40 ${printStatus === 'success'
                  ? 'bg-emerald-600 text-white border-transparent'
                  : printStatus === 'capturing'
                    ? 'bg-input text-text opacity-80'
                    : 'bg-input hover:bg-card text-text'
                  }`}
              >
                {printStatus === 'success' ? (
                  <>
                    <svg className={`w-3.5 h-3.5 ${isEditingZone ? "text-sky-400" : "text-white"}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3">
                      <path d="M20 6L9 17l-5-5" />
                    </svg>
                    {t('cameras.printSaved')}
                  </>
                ) : printStatus === 'capturing' ? (
                  <>
                    <svg className="w-3.5 h-3.5 animate-spin text-text" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <circle cx="12" cy="12" r="10" strokeOpacity="0.25" />
                      <path d="M12 2a10 10 0 0 1 10 10" />
                    </svg>
                    {t('cameras.capturing')}
                  </>
                ) : (
                  <>
                    <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                      <circle cx="12" cy="13" r="4" />
                    </svg>
                    {t('cameras.takeSnapshot')}
                  </>
                )}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
})

// ---------------------------------------------------------------------------
// Add Camera Card (Striped border button) & Selection Modal
// ---------------------------------------------------------------------------

function AddCameraCard({ onClick }: { onClick: () => void }): JSX.Element {
  const { t } = useI18n()
  return (
    <div className="flex flex-col min-w-0 h-full">
      {/* Header com a mesma altura e margem do CameraCard para alinhamento vertical perfeito */}
      <div className="flex items-center justify-between gap-2 px-1 mb-1.5 min-w-0 invisible select-none pointer-events-none" aria-hidden="true">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="text-xs font-semibold truncate">&nbsp;</span>
        </div>
      </div>
      <button
        onClick={onClick}
        type="button"
        className="group relative rounded-lg border border-dashed border-border/50 hover:border-border bg-input/40 hover:bg-input/80 transition-all duration-200 flex flex-col items-center justify-center text-center overflow-hidden focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/30 h-full cursor-pointer min-w-0 flex-1"
      >
        {/* Spacer invisível com o mesmo aspect-ratio 16:9 + altura da barra inferior do CameraCard */}
        <span className="block w-full aspect-video shrink-0 invisible pointer-events-none select-none" style={{ aspectRatio: '16 / 9' }} aria-hidden="true" />
        <span className="block h-[47px] shrink-0 invisible pointer-events-none select-none" aria-hidden="true" />

        {/* Conteúdo centralizado ocupando todo o card */}
        <span className="absolute inset-0 flex flex-col items-center justify-center p-6">
          <span className="w-9 h-9 rounded-lg bg-card border border-border/40 text-text-muted group-hover:text-text flex items-center justify-center mb-3 transition-all duration-200">
            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M12 5v14M5 12h14" />
            </svg>
          </span>
          <span className="text-[13px] font-semibold text-text tracking-tight">
            {t('cameras.add')}
          </span>
          <span className="text-[11px] text-text-muted mt-1 leading-snug">
            {t('cameras.addCardSubtitle')}
          </span>
        </span>
      </button>
    </div>
  )
}

interface IpCameraDraft {
  name: string
  url: string
  username?: string
  password?: string
  transport: 'tcp' | 'udp'
  previewWidth: number
  codec?: RtspCodec
  economyMode?: boolean
}

interface StoredCameraCredential {
  username?: string
  password?: string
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

function AddCameraModal({
  isOpen,
  isActive = true,
  onClose,
  allCameras,
  selectedCameraIds,
  onConfirm,
  initialTab = 'webcam'
}: {
  isOpen: boolean
  isActive?: boolean
  onClose: () => void
  allCameras: CameraInfo[]
  selectedCameraIds: string[]
  onConfirm: (webcamIds: string[], ipDrafts: IpCameraDraft[]) => Promise<void>
  initialTab?: 'webcam' | 'ip'
}): JSX.Element | null {
  const { t } = useI18n()
  const isMaximized = useWindowMaximized()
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
  const [confirmUnsaved, setConfirmUnsaved] = useState(false)
  const [clearingCache, setClearingCache] = useState(false)
  const [clearCacheSuccess, setClearCacheSuccess] = useState(false)
  const [discoveredIpCameras, setDiscoveredIpCameras] = useState<Array<{ id: string; name: string; ip: string; suggestedUrl: string }>>([])
  const [isDiscovering, setIsDiscovering] = useState(false)
  const [selectedDiscoveredUrl, setSelectedDiscoveredUrl] = useState('')

  const webcamCameras = allCameras.filter((c) => c.source === 'webcam')
  const ipCameras = allCameras.filter((c) => c.source === 'ip')

  const fetchDiscoveredCameras = useCallback(async () => {
    setIsDiscovering(true)
    try {
      const res = await command<{ ok: boolean; cameras?: Array<{ id: string; name: string; ip: string; suggestedUrl: string }> }>(
        'discover_cameras',
        { timeoutMs: 2500 }
      )
      if (res?.cameras && Array.isArray(res.cameras)) {
        setDiscoveredIpCameras(res.cameras)
      }
    } catch {
    } finally {
      setIsDiscovering(false)
    }
  }, [])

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
        if (cleanSuggested && (urlOrId === cleanSuggested || urlOrId === `ip:${cleanSuggested}` || isSameCameraId(urlOrId, cleanSuggested))) return true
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
      const matchCam = allCameras.find((c) => isSameCameraId(c.id, cleanId) || isSameCameraId(c.id, cleanUrl) || isSameCameraId(c.id, url))
      if (matchCam && matchCam.name && matchCam.name !== t('cameras.defaultIpName') && matchCam.name !== t('cameras.fallbackName')) {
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
      // 1. Check local per-camera credentials map
      const localCred = findStoredCameraCredential(url) || findStoredCameraCredential(cleanUrl)
      if (localCred && (localCred.password !== undefined || localCred.username)) {
        if (localCred.username) setIpUsername(localCred.username)
        setIpPassword(localCred.password || '')
        return
      }

      // 2. Query backend credential vault for this specific camera
      try {
        const res = await command<{ ok?: boolean; username?: string; password?: string }>('get_camera_credentials', {
          url: cleanUrl
        })
        if (res?.ok) {
          if (res.username) setIpUsername(res.username)
          setIpPassword(res.password || '')
          return
        }
      } catch { }
    }

    // 3. This camera does not have its own remembered credentials: clear password
    // so it never inherits the password of another camera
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
    setConfirmUnsaved(false)
    setClearingCache(false)
    setClearCacheSuccess(false)
    setShowPassword(false)
    setIpUrl('')
    setIpName('')

    try {
      localStorage.removeItem(`${EXT_ID}:ip-draft`)
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(`${EXT_ID}:camera-defaults`) : null
      const saved = raw ? (JSON.parse(raw) as { username?: unknown; password?: unknown; url?: unknown; transport?: unknown; previewWidth?: unknown; codec?: unknown; economyMode?: unknown; remember?: unknown }) : null
      if (saved && saved.remember) {
        setIpUsername(typeof saved.username === 'string' && saved.username.trim() ? saved.username.trim() : 'admin')
        if (typeof saved.password === 'string') {
          setIpPassword(saved.password)
        } else {
          setIpPassword('')
        }
        setIpTransport(saved.transport === 'tcp' ? 'tcp' : 'udp')
        setIpPreviewWidth(resolvePreviewWidth(saved.previewWidth))
        setIpCodec(resolveRtspCodec(saved.codec))
        setIpEconomyMode(resolveEconomyMode(saved.economyMode))
        setRememberCredentials(true)
        if (typeof saved.url === 'string' && saved.url) {
          void command<{ ok?: boolean; username?: string; password?: string }>('get_camera_credentials', {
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
    // Pré-aquece a câmera (getUserMedia no host) JÁ NA SELEÇÃO, em background:
    // assim, ao confirmar, o watch já está subindo e o card conecta mais rápido
    // (menos tempo "sem sinal"), parecido com o navegador inicializando a webcam.
    void command('warm_webcam', { cameraId: val }).catch(() => { })
  }

  const persistCameraDefaults = (defaults: { username?: string; password?: string; url?: string; transport?: 'tcp' | 'udp'; previewWidth?: number; codec?: RtspCodec; economyMode?: boolean; remember?: boolean } | null) => {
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

  const handleStageIp = () => {
    const rawUrl = ipUrl.trim()
    if (!rawUrl) return
    // Keep the persisted URL clean (no credentials) and carry the secret
    // separately — the runtime encrypts it and never stores it in config.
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
      return
    }
    const isAlreadyStaged = pendingIpDrafts.some((d) => {
      const itemClean = parseCameraAuth(d.url).cleanUrl
      return itemClean === cleanUrl || credentialKey(itemClean) === cleanKey
    })
    if (isAlreadyStaged) {
      setModalError(t('cameras.addModal.alreadyStaged'))
      return
    }
    const stagedDraft: IpCameraDraft = {
      name: ipName.trim() || t('cameras.defaultIpName'),
      url: cleanUrl,
      // Credentials are only carried when a password exists: a bare username
      // (default 'admin') must not create a credential entry by itself.
      ...(password ? { username, password } : {}),
      transport: ipTransport,
      previewWidth: ipPreviewWidth,
      ...(ipCodec !== 'h264' ? { codec: ipCodec } : {}),
      ...(ipEconomyMode === false ? { economyMode: false } : {})
    }
    if (rememberCredentials) {
      saveStoredCameraCredential(cleanUrl, {
        username,
        password: password || ipPassword
      })
      persistCameraDefaults({
        username,
        password: password || ipPassword,
        url: cleanUrl,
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
      await command('clear_camera_cache', { url: cleanUrl || undefined })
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

  const isValidIpUrl = (url: string): boolean => {
    const u = url.trim()
    if (!u) return false
    return /^(https?:\/\/|rtsp:\/\/).+/i.test(u)
  }

  const hasUnsavedValidIp = isValidIpUrl(ipUrl)
  // Contagem efetiva: inclui o draft ainda não clicado em "Adicionar à seleção"
  // para que 1 clique no rodapé já adicione uma única IP sem passo extra.
  const effectivePendingCount = pendingCount + (hasUnsavedValidIp ? 1 : 0)

  const doConfirm = async (overrideWebcams?: string[], overrideIps?: IpCameraDraft[]) => {
    const webcamsToAdd = overrideWebcams ?? pendingWebcamIds
    const ipsToAdd = overrideIps ?? pendingIpDrafts
    if (webcamsToAdd.length + ipsToAdd.length === 0) return
    setConfirmUnsaved(false)
    setSubmitting(true)
    setModalError(null)
    try {
      await Promise.race([
        onConfirm(webcamsToAdd, ipsToAdd),
        new Promise<never>((_, reject) => {
          const timer = setTimeout(
            () =>
              reject(
                new Error(t('cameras.addModal.addTimeout'))
              ),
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
    // Se há um IP válido digitado mas ainda não "Adicionado à seleção",
    // inclui automaticamente no confirm — evita o 2º clique.
    if (hasUnsavedValidIp) {
      const rawUrl = ipUrl.trim()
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
        return
      }
      const isAlreadyStaged = pendingIpDrafts.some((d) => {
        const itemClean = parseCameraAuth(d.url).cleanUrl
        return itemClean === cleanUrl || credentialKey(itemClean) === cleanKey
      })
      if (isAlreadyStaged) {
        setModalError(t('cameras.addModal.alreadyStaged'))
        return
      }
      const draftItem: IpCameraDraft = {
        name: ipName.trim() || t('cameras.defaultIpName'),
        url: cleanUrl,
        ...(password ? { username, password } : {}),
        transport: ipTransport,
        previewWidth: ipPreviewWidth,
        ...(ipCodec !== 'h264' ? { codec: ipCodec } : {}),
        ...(ipEconomyMode === false ? { economyMode: false } : {})
      }
      const nextIps = [...pendingIpDrafts, draftItem]
      if (rememberCredentials) {
        saveStoredCameraCredential(cleanUrl, {
          username,
          password: password || ipPassword
        })
        persistCameraDefaults({
          username,
          password: password || ipPassword,
          url: cleanUrl,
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
      // Se há texto inválido/incompleto, avisa em vez de silenciar
      if (hasUnsavedIpInput) {
        setModalError(t('cameras.addModal.invalidUrl'))
        return
      }
      return
    }
    await doConfirm()
  }

  const webcamOptions: CustomSelectOption[] = webcamCameras
    .filter((cam) => !selectedCameraIds.includes(cam.id) && !pendingWebcamIds.includes(cam.id))
    .map((cam) => ({ value: cam.id, label: formatCameraName(cam.name, cam.source, t), badge: t('cameras.addModal.available') }))

  const discoveredOptions: CustomSelectOption[] = discoveredIpCameras.map((cam) => {
    const isActive = isDiscoveredCameraActive(cam)
    return {
      value: cam.suggestedUrl,
      label: `${cam.name} (${cam.ip})`,
      badge: isActive ? t('cameras.addModal.activeBadge') : 'ONVIF',
      badgeVariant: isActive ? 'success' : 'default'
    }
  })

  const modalContent = (
    <div
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
      className={`absolute inset-0 z-[100] animate-fadeIn overflow-y-auto pointer-events-auto ${isMaximized ? 'grid place-items-center p-6 bg-black/60 backdrop-blur-sm' : 'flex flex-col bg-bg'
        }`}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="vision-camera-dialog-title"
        className={`flex flex-col bg-card shadow-2xl overflow-hidden ${isMaximized
          ? 'w-full max-w-[720px] max-h-[min(88dvh,680px)] my-6 rounded-2xl border border-border/40'
          : 'w-full h-full max-w-none max-h-none rounded-none border-0 flex-1 min-h-0'
          }`}
      >
        {/* Modal Header */}
        <div className="flex items-center gap-3 px-4 sm:px-6 py-4 border-b border-border/30 shrink-0">
          <button
            onClick={onClose}
            aria-label={t('common.back')}
            className="w-8 h-8 rounded-full bg-input hover:bg-card border border-border/40 text-text-muted hover:text-text flex items-center justify-center shrink-0 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-border/40"
          >
            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M19 12H5M12 19l-7-7 7-7" />
            </svg>
          </button>
          <div className="flex-1 flex items-center justify-center gap-2.5 min-w-0">
            <span className="w-7 h-7 rounded-lg bg-emerald-500/15 border border-emerald-500/20 flex items-center justify-center shrink-0">
              <VisionIcon className="w-3.5 h-3.5 text-emerald-400" />
            </span>
            <h2 id="vision-camera-dialog-title" className="text-[14px] font-semibold text-text tracking-tight">
              {t('cameras.addModal.title')}
            </h2>
          </div>
          <span className="w-8 h-8 shrink-0" aria-hidden="true" />
        </div>

        {/* Segmented Control / Tab Switcher */}
        <div role="tablist" className="mx-4 sm:mx-6 p-1 rounded-full bg-input border border-border/40 flex gap-1">
          <button
            type="button"
            role="tab"
            onClick={() => setActiveTab('webcam')}
            aria-selected={activeTab === 'webcam'}
            className={`flex-1 py-2.5 px-4 rounded-full text-[13px] font-medium flex items-center justify-center gap-2 transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-border/40 ${activeTab === 'webcam'
              ? 'bg-card text-text shadow-sm font-semibold border border-border/30'
              : 'text-text-muted hover:text-text hover:bg-card/40'
              }`}
          >
            <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
              <circle cx="12" cy="13" r="3.5" />
            </svg>
            {t('cameras.addModal.webcamTab')}
            <span className={`ml-1 px-1.5 py-0.5 rounded-full text-[10px] leading-none font-medium ${activeTab === 'webcam' ? 'bg-input text-text' : 'bg-input/60 text-text-muted'}`}>{webcamCameras.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            onClick={() => setActiveTab('ip')}
            aria-selected={activeTab === 'ip'}
            className={`flex-1 py-2.5 px-4 rounded-full text-[13px] font-medium flex items-center justify-center gap-2 transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-border/40 ${activeTab === 'ip'
              ? 'bg-card text-text shadow-sm font-semibold border border-border/30'
              : 'text-text-muted hover:text-text hover:bg-card/40'
              }`}
          >
            <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <circle cx="12" cy="12" r="8.5" />
              <path d="M12 3.5a15 15 0 0 1 3.8 8.5A15 15 0 0 1 12 20.5A15 15 0 0 1 8.2 12 15 15 0 0 1 12 3.5z" />
              <path d="M3.5 12h17" />
            </svg>
            {t('cameras.addModal.ipTab')}
            <span className={`ml-1 px-1.5 py-0.5 rounded-full text-[10px] leading-none font-medium ${activeTab === 'ip' ? 'bg-input text-text' : 'bg-input/60 text-text-muted'}`}>{ipCameras.length}</span>
          </button>
        </div>

        <div className={`flex-1 overflow-y-auto custom-scrollbar min-h-0 ${isMaximized ? 'px-6 pt-5 pb-3 grid grid-cols-1 sm:grid-cols-[1.15fr_300px] gap-6' : 'px-6 pt-6 pb-4 space-y-6 max-w-[640px] mx-auto w-full'}`}>
          {/* Tab 1: Webcams USB */}
          {activeTab === 'webcam' && (
            <div className="animate-fadeIn overflow-visible">
              <label className="text-[11px] font-medium text-text-muted block mb-2">
                {t('cameras.addModal.webcamAvailable')}
              </label>

              {webcamCameras.length === 0 ? (
                <div className="text-xs text-text-muted border border-dashed border-border/40 rounded-xl px-4 py-6 text-center bg-input/20">
                  {t('cameras.addModal.noWebcam')}
                </div>
              ) : webcamOptions.length === 0 ? (
                <div className="text-xs text-text-muted border border-dashed border-border/40 rounded-xl px-4 py-6 text-center bg-input/20">
                  {t('cameras.addModal.allSelected')}
                </div>
              ) : (
                <div className="relative overflow-visible z-30 max-w-[360px]">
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

          {/* Tab 2: Câmeras IP */}
          {activeTab === 'ip' && (
            <div className="animate-fadeIn space-y-3">
              {/* Câmeras encontradas na rede local */}
              <div className="rounded-xl border border-border/40 bg-input/20 p-3 sm:p-4 space-y-2.5">
                <div className="flex items-center justify-between">
                  <label className="text-[11px] font-medium text-text-muted">
                    {t('cameras.addModal.networkCamerasAvailable')}
                  </label>
                  <button
                    type="button"
                    disabled={isDiscovering}
                    onClick={() => void fetchDiscoveredCameras()}
                    className="inline-flex items-center gap-1 text-[10px] text-text-muted hover:text-emerald-400 transition-colors cursor-pointer disabled:opacity-50"
                    title={t('cameras.addModal.refreshDiscovery')}
                  >
                    <svg className={`w-3 h-3 ${isDiscovering ? 'animate-spin text-emerald-400' : ''}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                      <path d="M3 3v5h5" />
                      <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
                      <path d="M21 21v-5h-5" />
                    </svg>
                    <span>{isDiscovering ? t('cameras.addModal.searchingNetwork') : t('cameras.addModal.refreshDiscovery')}</span>
                  </button>
                </div>

                {isDiscovering && discoveredOptions.length === 0 ? (
                  <div className="text-xs text-text-muted border border-dashed border-border/40 rounded-xl px-4 py-4 text-center bg-input/20 flex items-center justify-center gap-2">
                    <svg className="w-3.5 h-3.5 animate-spin text-emerald-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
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
                  <div className="text-[11px] text-text-muted border border-dashed border-border/30 rounded-xl p-3 bg-input/10 space-y-2">
                    <div className="flex items-center gap-1.5 font-medium text-text text-[11px]">
                      <svg className="w-3.5 h-3.5 text-amber-400 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <circle cx="12" cy="12" r="10" />
                        <line x1="12" y1="8" x2="12" y2="12" />
                        <line x1="12" y1="16" x2="12.01" y2="16" />
                      </svg>
                      <span>{t('cameras.addModal.noNetworkCamerasTitle')}</span>
                    </div>
                    <ul className="space-y-1 text-[10.5px] leading-relaxed text-text-muted list-disc list-inside pl-0.5">
                      <li>{t('cameras.addModal.noNetworkCamerasHintNvr')}</li>
                      <li>{t('cameras.addModal.noNetworkCamerasHintWifi')}</li>
                      <li>{t('cameras.addModal.noNetworkCamerasHintManual')}</li>
                    </ul>
                  </div>
                )}
              </div>

              <div className="rounded-xl border border-border/40 bg-input/20 p-3 sm:p-4 space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-[1fr_1.7fr] gap-3">
                  <div>
                    <label htmlFor="vision-ip-name" className="block text-[11px] font-medium text-text-muted mb-1.5">
                      {t('cameras.addModal.nameLabel')} <span className="text-text-muted/60 font-normal">{t('cameras.addModal.nameOptional')}</span>
                    </label>
                    <input
                      id="vision-ip-name"
                      value={ipName}
                      onChange={(e) => setIpName(e.target.value)}
                      placeholder={t('cameras.addModal.namePlaceholder')}
                      className="w-full bg-input border border-border/40 rounded-lg px-3 py-2 text-xs text-text placeholder-text-muted/60 focus:outline-none focus:border-border focus:ring-1 focus:ring-accent/20 transition-colors"
                    />
                  </div>
                  <div>
                    <label htmlFor="vision-ip-url" className="block text-[11px] font-medium text-text-muted mb-1.5">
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
                              const matchCam = allCameras.find((c) => isSameCameraId(c.id, cleanId) || isSameCameraId(c.id, cleanUrl))
                              if (matchCam && matchCam.name && matchCam.name !== t('cameras.defaultIpName') && matchCam.name !== t('cameras.fallbackName')) {
                                existingName = matchCam.name
                              }
                            }
                            if (existingName) setIpName(existingName)
                          }
                        }
                      }}
                      placeholder={t('cameras.addModal.urlPlaceholder')}
                      className="w-full bg-input border border-border/40 rounded-lg px-3 py-2 text-xs text-text placeholder-text-muted/60 focus:outline-none focus:border-border focus:ring-1 focus:ring-accent/20 transition-colors"
                    />
                  </div>
                </div>

                {/* Usuário e Senha RTSP */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="vision-ip-username" className="block text-[11px] font-medium text-text-muted mb-1.5">
                      {t('cameras.addModal.usernameLabel')}
                    </label>
                    <input
                      id="vision-ip-username"
                      value={ipUsername}
                      onChange={(e) => handleUsernameChange(e.target.value)}
                      placeholder={t('cameras.addModal.usernamePlaceholder')}
                      className="w-full bg-input border border-border/40 rounded-lg px-3 py-2 text-xs text-text placeholder-text-muted/60 focus:outline-none focus:border-border focus:ring-1 focus:ring-accent/20 transition-colors"
                    />
                  </div>
                  <div>
                    <label htmlFor="vision-ip-password" className="block text-[11px] font-medium text-text-muted mb-1.5">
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
                        className="w-full bg-input border border-border/40 rounded-lg pl-3 pr-8 py-2 text-xs text-text placeholder-text-muted/60 focus:outline-none focus:border-border focus:ring-1 focus:ring-accent/20 transition-colors"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword((prev) => !prev)}
                        aria-label={t(showPassword ? 'cameras.addModal.hidePassword' : 'cameras.addModal.showPassword')}
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-text-muted hover:text-text p-1 text-xs"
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

                {/* Transport Selection + Economy Mode */}
                <div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 items-center mb-1.5">
                    <span id="vision-ip-transport-label" className="block text-[11px] font-medium text-text-muted">
                      {t('cameras.addModal.transportLabel')}
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        id="vision-ip-economy"
                        type="button"
                        role="switch"
                        aria-checked={ipEconomyMode}
                        onClick={() => setIpEconomyMode((v) => !v)}
                        style={{
                          backgroundColor: ipEconomyMode ? 'var(--color-text)' : 'var(--color-border)'
                        }}
                        className="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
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
                      <label htmlFor="vision-ip-economy" className="text-xs font-medium text-text cursor-pointer select-none">
                        {t('cameras.addModal.economyModeLabel')}
                      </label>
                      <button
                        type="button"
                        onClick={() => setIpEconomyHelp((v) => !v)}
                        aria-label={t('cameras.addModal.economyModeLabel')}
                        aria-expanded={ipEconomyHelp}
                        className="w-5 h-5 rounded-full bg-input hover:bg-card border border-border/40 text-text-muted hover:text-text text-[11px] leading-none flex items-center justify-center shrink-0 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-border/40 cursor-pointer"
                      >
                        ?
                      </button>
                    </div>
                  </div>
                  {ipEconomyHelp ? (
                    <p role="status" className="mb-2 text-[11px] leading-relaxed text-text-muted bg-card border border-border/40 rounded-lg px-3 py-2">
                      {t('cameras.addModal.economyModeHelp')}
                    </p>
                  ) : null}
                  <div role="radiogroup" aria-labelledby="vision-ip-transport-label" className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {(['udp', 'tcp'] as const).map((mode) => {
                      const selected = ipTransport === mode
                      return (
                        <div
                          key={mode}
                          className={`flex items-center gap-2 rounded-lg border px-3 py-2 transition-colors ${selected
                            ? 'bg-emerald-500/10 border-emerald-500/50'
                            : 'bg-input border-border/40'
                            }`}
                        >
                          <label className="flex items-center gap-2 flex-1 min-w-0 cursor-pointer">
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
                            className="w-5 h-5 rounded-full bg-input hover:bg-card border border-border/40 text-text-muted hover:text-text text-[11px] leading-none flex items-center justify-center shrink-0 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-border/40"
                          >
                            ?
                          </button>
                        </div>
                      )
                    })}
                  </div>
                  {transportHelp ? (
                    <p role="status" className="mt-2 text-[11px] leading-relaxed text-text-muted bg-card border border-border/40 rounded-lg px-3 py-2">
                      {t(transportHelp === 'tcp' ? 'cameras.addModal.transportTcpHelp' : 'cameras.addModal.transportUdpHelp')}
                    </p>
                  ) : null}
                </div>

                {/* Preview width caps the MJPEG scale; the stream never
                          upscales, so a smaller source keeps its size. */}
                <div>
                  <label htmlFor="vision-ip-preview-width" className="block text-[11px] font-medium text-text-muted mb-1.5">
                    {t('cameras.addModal.previewWidthLabel')}
                  </label>
                  <select
                    id="vision-ip-preview-width"
                    value={ipPreviewWidth}
                    onChange={(e) => setIpPreviewWidth(resolvePreviewWidth(Number(e.target.value)))}
                    className="w-full bg-input border border-border/40 rounded-lg px-3 py-2 text-xs text-text focus:outline-none focus:border-border focus:ring-1 focus:ring-accent/20 transition-colors"
                  >
                    {PREVIEW_WIDTH_OPTIONS.map((width) => (
                      <option key={width} value={width}>
                        {t(`cameras.addModal.previewWidth${width}`)}
                      </option>
                    ))}
                  </select>
                  <p className="text-[11px] text-text-muted mt-2">{t('cameras.addModal.previewWidthHelp')}</p>
                </div>

                {/* Video Protocol / Codec: H.264 (default) or H.265 (HEVC) */}
                <div>
                  <label htmlFor="vision-ip-codec" className="block text-[11px] font-medium text-text-muted mb-1.5">
                    {t('cameras.addModal.codecLabel')}
                  </label>
                  <select
                    id="vision-ip-codec"
                    value={ipCodec}
                    onChange={(e) => setIpCodec(resolveRtspCodec(e.target.value))}
                    className="w-full bg-input border border-border/40 rounded-lg px-3 py-2 text-xs text-text focus:outline-none focus:border-border focus:ring-1 focus:ring-accent/20 transition-colors"
                  >
                    <option value="h264">{t('cameras.addModal.codecH264')}</option>
                    <option value="h265">{t('cameras.addModal.codecH265')}</option>
                  </select>
                  <p className="text-[11px] text-text-muted mt-2">{t('cameras.addModal.codecHelp')}</p>
                </div>

                {/* Lembrar credenciais e preferências */}
                <div className="pt-1">
                  <label className="flex items-center gap-2 cursor-pointer select-none">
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

                <div className="flex items-center justify-between gap-2 pt-1 border-t border-border/20">
                  <button
                    type="button"
                    disabled={clearingCache}
                    onClick={handleClearCache}
                    title={t('cameras.addModal.clearCacheHelp')}
                    className="inline-flex items-center gap-1.5 rounded-full bg-input hover:bg-card border border-border/40 text-text-muted hover:text-text text-[11px] font-medium px-3 py-1.5 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-border/40 disabled:opacity-50 cursor-pointer"
                  >
                    <svg className={`w-3.5 h-3.5 ${clearingCache ? 'animate-spin' : ''}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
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
                    className="inline-flex items-center gap-1.5 rounded-full bg-input hover:bg-card disabled:opacity-40 disabled:cursor-not-allowed border border-border/40 text-text text-[11px] font-medium px-3.5 py-1.5 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-border/40 cursor-pointer"
                  >
                    <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <path d="M12 5v14M5 12h14" />
                    </svg>
                    {t('cameras.addModal.addToSelection')}
                  </button>
                </div>
                {clearCacheSuccess ? (
                  <p role="status" className="text-[11px] text-emerald-400 bg-emerald-500/10 border border-emerald-500/30 rounded-lg px-3 py-1.5 flex items-center gap-2">
                    <span>✓</span>
                    <span>{t('cameras.addModal.clearCacheSuccess')}</span>
                  </p>
                ) : null}
                {hasUnsavedValidIp ? (
                  <p className="text-[11px] text-text-muted text-center">{t('cameras.addModal.addHint')}</p>
                ) : null}
              </div>
            </div>
          )}

          {pendingCount > 0 && (
            <div className="rounded-xl border border-border/40 bg-input/30 overflow-hidden">
              <div className="flex items-center justify-between px-3.5 py-2.5 border-b border-border/30">
                <span className="text-[11px] font-semibold text-text">{t('cameras.addModal.review')}</span>
                <span className="text-[10px] text-text-muted">{pendingCount} {pendingCount === 1 ? t('cameras.addModal.cameraOne') : t('cameras.addModal.cameraOther')} · {t('cameras.addModal.confirmOnce')}</span>
              </div>
              <div className="max-h-[160px] overflow-y-auto custom-scrollbar">
                <ul className="divide-y divide-border/20">
                  {pendingWebcamIds.map((id) => {
                    const cam = webcamCameras.find((c) => c.id === id)
                    return (
                      <li
                        key={id}
                        className="flex items-center justify-between gap-2 px-2.5 py-1.5"
                      >
                        <span className="text-[11px] text-text truncate flex items-center gap-2 min-w-0">
                          <span className="w-6 h-6 rounded-full bg-input border border-border/30 flex items-center justify-center shrink-0">
                            <svg className="w-3 h-3 text-text-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                              <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                              <circle cx="12" cy="13" r="3" />
                            </svg>
                          </span>
                          <span className="truncate">{cam?.name || id}</span>
                        </span>
                        <button
                          type="button"
                          onClick={() => removePendingWebcam(id)}
                          aria-label={t('cameras.addModal.removeFromSelection', { name: cam?.name || id })}
                          className="w-6 h-6 rounded-full bg-input hover:bg-card border border-border/40 text-text-muted hover:text-red-400 flex items-center justify-center shrink-0 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-border/40"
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
                      className="flex items-center justify-between gap-2 px-3 py-2"
                    >
                      <span className="text-[11px] text-text truncate flex items-center gap-2 min-w-0">
                        <span className="w-6 h-6 rounded-full bg-input border border-border/30 flex items-center justify-center shrink-0">
                          <svg className="w-3 h-3 text-text-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                            <circle cx="12" cy="12" r="7.5" />
                            <path d="M12 4a15 15 0 0 1 3.2 8A15 15 0 0 1 12 20A15 15 0 0 1 8.8 12 15 15 0 0 1 12 4z" />
                            <path d="M4.5 12h15" />
                          </svg>
                        </span>
                        <span className="truncate">{draft.name || draft.url}</span>
                        <span className="ml-1 px-1.5 py-0.5 rounded-full text-[10px] leading-none font-medium bg-input text-text-muted shrink-0">
                          {draft.transport.toUpperCase()}
                        </span>
                      </span>
                      <button
                        type="button"
                        onClick={() => removePendingIp(i)}
                        aria-label={t('cameras.addModal.removeFromSelection', { name: draft.name || draft.url })}
                        className="w-6 h-6 rounded-full bg-input hover:bg-card border border-border/40 text-text-muted hover:text-red-400 flex items-center justify-center shrink-0 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-border/40"
                      >
                        <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                          <path d="M18 6L6 18M6 6l12 12" />
                        </svg>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}
        </div>

        {/* Modal Footer */}
        <div className="shrink-0 px-4 sm:px-6 py-3 sm:py-4 border-t border-border/30 bg-card flex flex-col gap-2 sm:gap-3">
          {modalError ? (
            <p className="w-full text-xs text-red-300 bg-red-500/10 border border-red-500/20 rounded-xl px-3 py-2.5 text-left leading-relaxed">
              {modalError}
            </p>
          ) : null}
          <div className="flex gap-2 justify-end">
            <button
              type="button"
              onClick={onClose}
              className="rounded-full bg-input hover:bg-card border border-border/40 text-text-muted hover:text-text px-4 py-2 text-[11px] font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-border/40"
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              disabled={submitting || effectivePendingCount === 0}
              onClick={() => void handleConfirm()}
              className={`rounded-full px-4 py-2 text-[11px] font-medium transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-border/40 border ${effectivePendingCount === 0
                ? 'bg-input/40 border-border/20 text-text-muted/40 cursor-not-allowed'
                : 'bg-emerald-600 hover:bg-emerald-500 border-transparent text-white shadow-md'
                }`}
            >
              {submitting
                ? t('cameras.addModal.adding')
                : effectivePendingCount === 0
                  ? t('cameras.addModal.noneSelected')
                  : (effectivePendingCount === 1 ? t('cameras.addModal.confirmOne') : t('cameras.addModal.confirmMany', { count: effectivePendingCount }))}
            </button>
          </div>
        </div>
      </div>
    </div>
  )

  const portalTarget = sdk.ui?.overlayRoot?.()
  return portalTarget ? createPortal(modalContent, portalTarget) : modalContent
}

// ---------------------------------------------------------------------------
// Live thumbnail for the expanded-view side rail (switches the main camera)
// ---------------------------------------------------------------------------

const THUMB_FRAME_INTERVAL_MS = 1000

const CameraThumb = memo(function CameraThumb({
  camera,
  onSelect
}: {
  camera: CameraInfo
  onSelect: (camera: CameraInfo) => void
}): JSX.Element {
  const { t } = useI18n()
  const imgRef = useRef<HTMLImageElement | null>(null)
  const hasFrameRef = useRef(false)
  const [hasFrame, setHasFrame] = useState(false)

  useEffect(() => {
    const deviceId = camera.id.startsWith('webcam:') ? camera.id.slice('webcam:'.length) : camera.id
    const base = (window as any).api?.getApiBaseUrl?.() || 'http://127.0.0.1:8000'
    const token = (window as any).api?.getSessionToken?.() || ''
    const url = `${base}/media/camera/stream/${encodeURIComponent(deviceId)}?ext=${EXT_ID}&token=${encodeURIComponent(token)}`
    const ac = new AbortController()
    let lastDraw = 0
    let objectUrl: string | null = null

    createMjpegReader(
      url,
      {
        onFrame: (frame) => {
          // Miniaturas atualizam ~1x/s: limita o decode sem parar o stream,
          // que já roda no mesmo caminho enxuto do preview do card.
          const now = Date.now()
          if (now - lastDraw < THUMB_FRAME_INTERVAL_MS) return
          lastDraw = now
          if (typeof URL.createObjectURL !== 'function') return
          const next = URL.createObjectURL(new Blob([frame as Uint8Array<ArrayBuffer>], { type: 'image/jpeg' }))
          const img = imgRef.current
          if (img) img.src = next
          if (objectUrl) URL.revokeObjectURL(objectUrl)
          objectUrl = next
          if (!hasFrameRef.current) {
            hasFrameRef.current = true
            setHasFrame(true)
          }
        },
        onError: () => {
          // Mantém o último frame exibido; o leitor reconecta sozinho.
        }
      },
      ac.signal
    )

    return () => {
      ac.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [camera.id])

  return (
    <button
      type="button"
      onClick={() => onSelect(camera)}
      aria-label={camera.name}
      title={camera.name}
      style={{ width: 182, aspectRatio: '16 / 9', backgroundColor: 'rgba(0, 0, 0, 0.8)' }}
      className="relative block shrink-0 rounded-xl border border-border/30 hover:border-emerald-500/50 transition-colors overflow-hidden focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/40"
    >
      <img
        ref={imgRef}
        alt=""
        style={{ objectFit: 'cover' }}
        className={`absolute inset-0 w-full h-full transition-opacity duration-300 ${hasFrame ? 'opacity-100' : 'opacity-0'}`}
        draggable={false}
      />
      {!hasFrame ? (
        <span style={{ color: 'rgba(255, 255, 255, 0.6)' }} className="absolute inset-0 flex items-center justify-center text-xs">
          {t('cameras.connecting')}
        </span>
      ) : null}
      <span
        className={`absolute top-1 left-1 w-2 h-2 rounded-full shadow ${camera.online ? 'bg-emerald-400' : 'bg-red-500'}`}
      />
      <span
        style={{ backgroundColor: 'rgba(0, 0, 0, 0.55)' }}
        className="absolute inset-x-0 bottom-0 px-2 py-1 text-xs font-medium text-white truncate text-left"
      >
        {formatCameraName(camera.name, camera.source, t)}
      </span>
    </button>
  )
})

// ---------------------------------------------------------------------------
// Expanded Live Camera Modal (Responsive Full Screen Stream Preview)
// ---------------------------------------------------------------------------

function ExpandedCameraModal({
  camera,
  detections,
  onClose,
  onSnapshot,
  onDetections,
  zone,
  showBoxes = true,
  onToggleShowBoxes,
  showZone = true,
  onToggleShowZone,
  onContextMenu,
  hasActiveRecognition = false,
  hasRecognition = false,
  onToggleRecognition,
  onEdit,
  onCopyUrl,
  onReload,
  onCreateMonitor,
  isEditingZone = false,
  onToggleEditZone,
  onSaveZone,
  onClearZone,
  otherCameras = EMPTY_CAMERAS,
  onSelectCamera,
  isPaused = false,
  onTogglePause,
  onTogglePtz,
  isPtzOpen = false
}: {
  camera: CameraInfo | null
  detections: Record<string, Detection[]>
  onClose: () => void
  onSnapshot: (cameraId: string) => Promise<void> | void
  onDetections?: (cameraId: string, boxes: Detection[]) => void
  zone?: Point[] | null
  showBoxes?: boolean
  onToggleShowBoxes?: () => void
  showZone?: boolean
  onToggleShowZone?: () => void
  onContextMenu?: (e: React.MouseEvent, camera: CameraInfo) => void
  hasActiveRecognition?: boolean
  hasRecognition?: boolean
  onToggleRecognition?: () => void
  onEdit?: () => void
  onCopyUrl?: () => void
  onReload?: () => void
  onCreateMonitor?: () => void
  isEditingZone?: boolean
  onToggleEditZone?: () => void
  onSaveZone?: (points: Point[]) => void
  onClearZone?: () => void
  otherCameras?: CameraInfo[]
  onSelectCamera?: (camera: CameraInfo) => void
  isPaused?: boolean
  onTogglePause?: () => void
  onTogglePtz?: () => void
  isPtzOpen?: boolean
}): JSX.Element | null {
  const { t, locale } = useI18n()
  const frameCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const frameBoxRef = useRef<HTMLDivElement | null>(null)
  const [draftPoints, setDraftPoints] = useState<Point[]>([])
  const [drawMode, setDrawMode] = useState<DrawMode>('freehand')
  const [kbs, setKbs] = useState(0)

  const [cachedFrameShown, setCachedFrameShown] = useState(false)
  const cachedFrameShownRef = useRef(false)
  const hasLiveFrameRef = useRef(false)
  const [frozenFrame, setFrozenFrame] = useState<string | null>(() => (camera ? readCachedFrame(camera.id) : null))

  // Carrega e desenha o frame em cache imediatamente ao abrir ou alternar a câmera,
  // eliminando o card branco / tela em branco enquanto o stream ao vivo conecta.
  useEffect(() => {
    if (!camera) return
    hasLiveFrameRef.current = false
    const cached = readCachedFrame(camera.id)
    if (!cached) {
      setCachedFrameShown(false)
      cachedFrameShownRef.current = false
      return
    }
    cachedFrameShownRef.current = true
    setCachedFrameShown(true)
    if (isPaused) {
      setFrozenFrame(cached)
    }
    const canvas = frameCanvasRef.current
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx) return
    const img = new Image()
    img.onload = () => {
      if (hasLiveFrameRef.current) return
      try {
        canvas.width = img.naturalWidth
        canvas.height = img.naturalHeight
        ctx.drawImage(img, 0, 0)
        frameDimsRef.current = { w: img.naturalWidth, h: img.naturalHeight }
        if (!readyRef.current) {
          readyRef.current = true
          setReady(true)
        }
      } catch {
        // ignore
      }
    }
    img.src = cached
  }, [camera?.id])

  const wasEditingRef = useRef(false)
  useEffect(() => {
    if (isEditingZone && !wasEditingRef.current) {
      const initial = zone && zone.length >= 3 ? [...zone] : []
      setDraftPoints(initial.length > 20 ? simplifyPolygon(initial, 0.015) : initial)
    }
    wasEditingRef.current = isEditingZone
  }, [isEditingZone, zone])

  const handleAddDraftPoint = useCallback((pt: Point) => {
    setDraftPoints((prev) => {
      const next = [...prev, pt]
      return next.length >= 3 ? orderPointsClockwise(next) : next
    })
  }, [])

  const handleSetDraftPoints = useCallback((pts: Point[]) => {
    setDraftPoints(pts)
  }, [])

  const handleUndoDraftPoint = useCallback(() => {
    setDraftPoints((prev) => prev.slice(0, -1))
  }, [])

  const handleSaveDraftZone = useCallback((pts?: Point[]) => {
    const toSave = Array.isArray(pts) && pts.length >= 3 ? pts : draftPoints
    if (toSave.length >= 3 && onSaveZone) {
      onSaveZone(toSave)
    }
  }, [draftPoints, onSaveZone])

  const handleClearDraftZone = useCallback(() => {
    setDraftPoints([])
    onClearZone?.()
  }, [onClearZone])

  const handleCancelDraftZone = useCallback(() => {
    setDraftPoints([])
    onToggleEditZone?.()
  }, [onToggleEditZone])

  const [ready, setReady] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [flashing, setFlashing] = useState(false)
  const [printStatus, setPrintStatus] = useState<'idle' | 'capturing' | 'success'>('idle')
  const [fillMode, setFillMode] = useState<'cover' | 'contain'>(() => {
    if (typeof localStorage === 'undefined') return 'cover'
    return localStorage.getItem(EXPANDED_FILL_KEY) === 'contain' ? 'contain' : 'cover'
  })
  const toggleFillMode = useCallback(() => {
    setFillMode((prev) => {
      const next = prev === 'cover' ? 'contain' : 'cover'
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem(EXPANDED_FILL_KEY, next)
      } catch {
        // Preferência local: uma falha de storage não pode bloquear o toggle.
      }
      return next
    })
  }, [])
  const headerRef = useRef<HTMLDivElement | null>(null)
  const [openMenu, setOpenMenu] = useState<'view' | 'actions' | 'camera' | null>(null)
  const openMenuRef = useRef<'view' | 'actions' | 'camera' | null>(null)
  openMenuRef.current = openMenu

  // Fecha o menu aberto ao clicar fora do cabeçalho (os itens fecham sozinhos).
  useEffect(() => {
    if (!openMenu) return
    const handlePointerDown = (e: MouseEvent) => {
      const header = headerRef.current
      if (header && e.target instanceof Node && header.contains(e.target)) return
      setOpenMenu(null)
    }
    window.addEventListener('mousedown', handlePointerDown)
    return () => window.removeEventListener('mousedown', handlePointerDown)
  }, [openMenu])
  const pumpingRef = useRef(false)
  const frameDimsRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 })

  // Rastreadores de estado "commitado" (mesma otimização do card): setReady/
  // setError só nas transições, nunca por frame.
  const readyRef = useRef(false)
  const errorRef = useRef<string | null>(null)

  // Último frame (bytes JPEG) do preview MJPEG — o pump de detecção reusa
  // este frame local.
  const lastFrameRef = useRef<Uint8Array | null>(null)

  // Parser de preview em Web Worker (thread separada); null = fallback inline.
  const parserWorkerRef = useRef<ParserWorker | null>(null)

  // Redraw de boxes apenas quando as detecções DESTA câmera mudam.
  const myDetections = camera ? detections[camera.id] || EMPTY_DETECTIONS : EMPTY_DETECTIONS

  const streamUrl = useMemo(() => {
    if (!camera) return ''
    const deviceId = camera.id.startsWith('webcam:') ? camera.id.slice('webcam:'.length) : camera.id
    const base = (window as any).api?.getApiBaseUrl?.() || 'http://127.0.0.1:8000'
    const token = (window as any).api?.getSessionToken?.() || ''
    return `${base}/media/camera/stream/${encodeURIComponent(deviceId)}?ext=${EXT_ID}&token=${encodeURIComponent(token)}`
  }, [camera?.id])

  // Pump detection frames for expanded camera. PERFORMANCE: reusa o último
  // frame (bytes) do preview (lastFrameRef) em vez de baixar outro do
  // node-core (fetchDirectFrame re-encoda o JPEG em base64 no thread único do
  // host); fetchDirectFrame é só o fallback de cold start.
  useEffect(() => {
    if (!camera) return
    // Último estado de detecção desenhado (persiste entre ciclos do pump): se o
    // frame_pump falhar/timeout, redesenha este estado em vez de limpar o canvas.
    let lastBoxes: Detection[] = []
    const run = async () => {
      if (document.hidden || pumpingRef.current) return
      pumpingRef.current = true
      try {
        let jpegBase64: string | null = null
        // IP cameras: the worker already holds the newest stream frame, so the
        // pump carries only the camera id — no base64 JPEG round-trip.
        const useWorkerFrame = !isWebcam
        if (isWebcam && videoRef.current && (videoRef.current.readyState >= 2 || videoRef.current.videoWidth > 0)) {
          const v = videoRef.current
          const vw = v.videoWidth || 640
          const vh = v.videoHeight || 360
          frameDimsRef.current = { w: vw, h: vh }
          const tempCanvas = document.createElement('canvas')
          const scale = Math.min(640 / vw, 360 / vh, 1)
          tempCanvas.width = Math.max(1, Math.round(vw * scale))
          tempCanvas.height = Math.max(1, Math.round(vh * scale))
          const ctx = tempCanvas.getContext('2d')
          if (ctx) {
            ctx.drawImage(v, 0, 0, tempCanvas.width, tempCanvas.height)
            jpegBase64 = await canvasToBase64(tempCanvas, 0.7)
          }
        } else if (!useWorkerFrame && frameCanvasRef.current && (frameDimsRef.current.w > 0 && frameDimsRef.current.h > 0)) {
          const c = frameCanvasRef.current
          const cw = frameDimsRef.current.w || c.width || 640
          const ch = frameDimsRef.current.h || c.height || 360
          const tempCanvas = document.createElement('canvas')
          const scale = Math.min(640 / cw, 360 / ch, 1)
          tempCanvas.width = Math.max(1, Math.round(cw * scale))
          tempCanvas.height = Math.max(1, Math.round(ch * scale))
          const ctx = tempCanvas.getContext('2d')
          if (ctx) {
            ctx.drawImage(c, 0, 0, tempCanvas.width, tempCanvas.height)
            jpegBase64 = await canvasToBase64(tempCanvas, 0.7)
          }
        } else if (!useWorkerFrame) {
          const parser = parserWorkerRef.current
          if (parser) {
            const buf = await parser.getFrame()
            if (buf && buf.length > 0) {
              jpegBase64 = await blobToBase64(
                new Blob([buf as Uint8Array<ArrayBuffer>], { type: 'image/jpeg' })
              )
            }
          } else {
            const localFrame = lastFrameRef.current
            if (localFrame && localFrame.length > 0) {
              jpegBase64 = await blobToBase64(
                new Blob([localFrame as Uint8Array<ArrayBuffer>], { type: 'image/jpeg' })
              )
            }
          }
        }
        // Mesmo motivo do pump do card: frame direto do host só existe para
        // webcam; IP usa o stream mantido pelo worker.
        if (isWebcam) {
          if (!jpegBase64) {
            jpegBase64 = await fetchDirectFrame(camera.id)
          }
          if (!jpegBase64) {
            const res = await command<{ jpegBase64?: string }>('get_frame', { cameraId: camera.id })
            jpegBase64 = res?.jpegBase64 || null
          }
          if (!jpegBase64) {
            pumpingRef.current = false
            return
          }
        }
        pumpingRef.current = true
        const request = useWorkerFrame
          ? command<{ detections?: Detection[]; stale?: boolean }>('frame_pump', { cameraId: camera.id })
          : command<{ detections?: Detection[]; stale?: boolean }>('frame_pump', { cameraId: camera.id, jpegBase64 })
        void request.catch(() => { }).finally(() => { pumpingRef.current = false })
        const res = await Promise.race([
          request,
          new Promise<null>((resolve) => setTimeout(() => resolve(null), PUMP_COMMAND_TIMEOUT_MS))
        ])
        if (res?.detections && Array.isArray(res.detections)) {
          lastBoxes = res.detections
          // Atualiza o state via onDetections (React redesenha o SVG).
          onDetections?.(camera.id, res.detections)
        } else if (lastBoxes.length > 0) {
          // Timeout/falha: mantém o último estado de detecção.
          onDetections?.(camera.id, lastBoxes)
        }
      } catch {
        // transient — keep pumping; mantém o último estado de detecção
        if (lastBoxes.length > 0) {
          onDetections?.(camera.id, lastBoxes)
        }
      } finally {
        pumpingRef.current = false
      }
    }
    void run()
    const stagger = (hashCode(camera.id) % 3) * (PUMP_INTERVAL_MS / 3)
    const t0 = setTimeout(() => void run(), stagger)
    const timer = window.setInterval(() => void run(), PUMP_INTERVAL_MS)
    return () => {
      clearTimeout(t0)
      clearInterval(timer)
    }
  }, [camera?.id, camera?.source, isPaused, onDetections])

  const videoRef = useRef<HTMLVideoElement | null>(null)
  const isWebcam = Boolean(camera?.source === 'webcam' || camera?.id.startsWith('webcam:'))

  // Preview unificado (webcam e IP via MJPEG stream do node-core) — 1 getUserMedia só na hidden window.
  // Removido getUserMedia local duplicado que causava `Failed to reserve buffer` quando IP era adicionada.
  useEffect(() => {
    if (!camera || isPaused) {
      parserWorkerRef.current?.stop()
      setKbs(0)
      if (camera && isPaused) {
        if (hasLiveFrameRef.current) {
          let snap = captureOptimizedSnapshot(frameCanvasRef.current)
          if (!snap && lastFrameRef.current && lastFrameRef.current.length > 0) {
            try {
              let binary = ''
              const bytes = lastFrameRef.current
              const len = bytes.byteLength
              for (let i = 0; i < len; i++) binary += String.fromCharCode(bytes[i])
              snap = `data:image/jpeg;base64,${btoa(binary)}`
            } catch { }
          }
          if (snap && snap.length > 100) {
            setFrozenFrame(snap)
            storeCachedFrame(camera.id, snap)
          } else {
            setFrozenFrame((prev) => prev || readCachedFrame(camera.id))
          }
        } else {
          setFrozenFrame((prev) => prev || readCachedFrame(camera.id))
        }
      }
      return
    }
    let cancelled = false
    const ac = new AbortController()
    const frameCanvas = frameCanvasRef.current
    const ctx = frameCanvas?.getContext('2d')
    if (!frameCanvas || !ctx) return

    let drawing = false
    let queued: Uint8Array | null = null

    // Tamanho do canvas cacheado (sem layout read por frame).
    let canvasW = frameCanvas.clientWidth || frameCanvas.width
    let canvasH = frameCanvas.clientHeight || frameCanvas.height
    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
          canvasW = frameCanvas.clientWidth || frameCanvas.width
          canvasH = frameCanvas.clientHeight || frameCanvas.height
        })
        : null
    ro?.observe(frameCanvas)

    const drawToCanvas = (bitmap: ImageBitmap | HTMLImageElement): void => {
      hasLiveFrameRef.current = true
      if (frozenFrame) {
        setFrozenFrame(null)
      }
      if (cachedFrameShownRef.current) {
        cachedFrameShownRef.current = false
        setCachedFrameShown(false)
      }
      if (frameCanvas.width !== bitmap.width) frameCanvas.width = bitmap.width
      if (frameCanvas.height !== bitmap.height) frameCanvas.height = bitmap.height
      ctx.drawImage(bitmap, 0, 0)
      frameDimsRef.current = { w: bitmap.width, h: bitmap.height }
      if (!readyRef.current) {
        readyRef.current = true
        setReady(true)
      }
      if (errorRef.current !== null) {
        errorRef.current = null
        setError(null)
      }
      if (shouldCaptureFrameCache(camera.id)) {
        try {
          const scaled = document.createElement('canvas')
          const scale = Math.min(1, 640 / Math.max(bitmap.width, bitmap.height))
          scaled.width = Math.round(bitmap.width * scale)
          scaled.height = Math.round(bitmap.height * scale)
          const sctx = scaled.getContext('2d')
          if (sctx) {
            sctx.drawImage(bitmap, 0, 0, scaled.width, scaled.height)
            storeCachedFrame(camera.id, scaled.toDataURL('image/jpeg', 0.7))
          }
        } catch {
          // ignore
        }
      }
    }

    const drawFallback = (frame: Uint8Array): Promise<void> =>
      new Promise((resolve) => {
        const img = new Image()
        const url = URL.createObjectURL(new Blob([frame as Uint8Array<ArrayBuffer>], { type: 'image/jpeg' }))
        img.onload = () => {
          try {
            if (!cancelled) drawToCanvas(img)
          } catch {
            // ignora frame inválido
          } finally {
            URL.revokeObjectURL(url)
            resolve()
          }
        }
        img.onerror = () => {
          URL.revokeObjectURL(url)
          resolve()
        }
        img.src = url
      })

    const drawFrame = async (frame: Uint8Array): Promise<void> => {
      if (cancelled) return
      try {
        if (typeof createImageBitmap === 'function') {
          const bitmap = await createImageBitmap(frame as unknown as ImageBitmapSource)
          if (cancelled) {
            bitmap.close()
            return
          }
          drawToCanvas(bitmap)
          bitmap.close()
          return
        }
      } catch {
        // fallback
      }
      await drawFallback(frame)
    }

    const drawNext = (frame: Uint8Array): void => {
      if (cancelled) return
      if (drawing) {
        queued = frame
        return
      }
      drawing = true
      void drawFrame(frame).finally(() => {
        drawing = false
        if (queued && !cancelled) {
          const q = queued
          queued = null
          drawNext(q)
        }
      })
    }

    const parser = createParserWorker({
      // Same dev-symlink caveat as the card preview: the URL must be built in
      // page.tsx so it resolves next to src/mjpeg-worker.ts.
      workerUrl: new URL('./mjpeg-worker.js', import.meta.url),
      onBitmap: (bitmap) => {
        if (cancelled) {
          bitmap.close()
          return
        }
        drawToCanvas(bitmap)
        bitmap.close()
      },
      onFrame: (frame) => {
        if (cancelled) return
        lastFrameRef.current = frame
        drawNext(frame)
      },
      onError: () => {
        // Silent reconnect in background without intrusive overlay
      },
      onFps: () => { },
      onKbs: (measuredKbs) => {
        if (!cancelled) setKbs(measuredKbs)
      }
    })
    if (parser) {
      parserWorkerRef.current = parser
      parser.start(streamUrl)
      let inlineStarted = false
      const startInline = () => {
        if (cancelled || inlineStarted) return
        inlineStarted = true
        createMjpegReader(
          streamUrl,
          {
            onFrame: (frame) => {
              if (cancelled) return
              lastFrameRef.current = frame
              drawNext(frame)
            },
            onError: () => {
              // Silent reconnect in background without intrusive overlay
            },
            onKbs: (measuredKbs) => {
              if (!cancelled) setKbs(measuredKbs)
            }
          },
          ac.signal
        )
      }
      const fallbackTimer = setTimeout(() => {
        if (parser.isReady()) return
        parser.dispose()
        parserWorkerRef.current = null
        startInline()
      }, 8000)
      return () => {
        clearTimeout(fallbackTimer)
        cancelled = true
        ac.abort()
        parser.dispose()
        parserWorkerRef.current = null
      }
    }

    createMjpegReader(
      streamUrl,
      {
        onFrame: (frame) => {
          if (cancelled) return
          lastFrameRef.current = frame
          drawNext(frame)
        },
        onError: () => {
          // Silent reconnect in background without intrusive overlay
        },
        onKbs: (measuredKbs) => {
          if (!cancelled) setKbs(measuredKbs)
        }
      },
      ac.signal
    )

    return () => {
      cancelled = true
      ac.abort()
      ro?.disconnect()
    }
  }, [camera?.id, camera?.source, isPaused, streamUrl])

  useEffect(() => {
    if (!camera) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      // Menu aberto consome o Esc: fecha o menu sem fechar a câmera ampliada.
      if (openMenuRef.current) {
        setOpenMenu(null)
        return
      }
      onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [camera, onClose])

  if (!camera) return null

  const handleTakeSnapshot = async () => {
    setFlashing(true)
    setTimeout(() => setFlashing(false), 200)
    setPrintStatus('capturing')
    try {
      await onSnapshot(camera.id)
      setPrintStatus('success')
      setTimeout(() => setPrintStatus('idle'), 1800)
    } catch {
      setPrintStatus('idle')
    }
  }

  return (
    <div data-testid="expanded-camera" data-camera-card-id={camera?.id} className="absolute inset-0 z-50 bg-bg overflow-hidden flex flex-col animate-fadeIn">
      <div className="h-full flex flex-col min-h-0">
        <div ref={headerRef} data-testid="expanded-header" className="relative z-40 flex flex-wrap items-center gap-x-3 gap-y-2 px-3 sm:px-6 py-3 border-b border-border/40 bg-card/85 backdrop-blur-md shrink-0">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${isPaused ? 'bg-amber-400' : cachedFrameShown ? 'bg-amber-400 animate-pulse' : camera.online ? 'bg-emerald-400' : 'bg-red-500'}`} />
            <h2 className="text-sm sm:text-base font-bold text-text truncate min-w-0">{formatCameraName(camera.name, camera.source, t)}</h2>
            <span className="hidden sm:inline text-xs text-text-muted shrink-0">({isPaused ? t('cameras.pausedBadge') : isWebcam ? t('cameras.optWebcam') : t('cameras.ipSlashRtsp')})</span>
            {kbs > 0 && !isPaused ? (
              <span className="text-[11px] font-mono font-semibold bg-black/60 text-emerald-300 px-2 py-0.5 rounded border border-emerald-500/20 shrink-0">
                {kbs} KB/S
              </span>
            ) : null}
            {cachedFrameShown ? (
              <span className="text-[10px] font-medium text-amber-300 bg-amber-500/20 px-1.5 py-0.5 rounded-full border border-amber-500/30 shrink-0 animate-pulse">
                {t('cameras.connecting')}
              </span>
            ) : null}
          </div>
          {/* Botão PTZ ao lado esquerdo de VER */}
          {camera.source !== 'webcam' && onTogglePtz && (
            <button
              type="button"
              onClick={onTogglePtz}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-semibold transition-all shadow-sm active:scale-95 cursor-pointer ${isPtzOpen
                ? 'bg-card text-text border-border shadow-sm'
                : 'bg-input/80 hover:bg-card border-border/40 text-text-muted hover:text-text'
                }`}
              title={t('cameras.ptzControl')}
              aria-label={t('cameras.ptzControl')}
            >
              <svg
                className="w-3.5 h-3.5"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
              >
                <circle cx="12" cy="12" r="9.5" strokeWidth="1.6" />
                <circle cx="12" cy="12" r="3.2" strokeWidth="1.2" opacity="0.6" />
                <circle cx="12" cy="6.2" r="1.4" fill="currentColor" stroke="none" />
                <circle cx="12" cy="17.8" r="1.4" fill="currentColor" stroke="none" />
                <circle cx="6.2" cy="12" r="1.4" fill="currentColor" stroke="none" />
                <circle cx="17.8" cy="12" r="1.4" fill="currentColor" stroke="none" />
              </svg>
              <span>PTZ</span>
            </button>
          )}
          <ToolbarDropdown
            group="view"
            label={t('cameras.viewGroup')}
            isOpen={openMenu === 'view'}
            onToggle={() => setOpenMenu((prev) => (prev === 'view' ? null : 'view'))}
            icon={
              <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" />
                <circle cx="12" cy="12" r="3" />
              </svg>
            }
          >
            {onToggleShowBoxes ? (
              <ToolbarMenuItem
                label={showBoxes ? t('cameras.hideBoxes') : t('cameras.showBoxes')}
                onClick={() => {
                  setOpenMenu(null)
                  onToggleShowBoxes()
                }}
                icon={
                  showBoxes ? (
                    <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" />
                      <circle cx="12" cy="12" r="3" />
                    </svg>
                  ) : (
                    <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.127 2.29" />
                      <path d="M14.084 14.158a3 3 0 0 1-4.242-4.242" />
                      <path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143" />
                      <path d="m2 2 20 20" />
                    </svg>
                  )
                }
              />
            ) : null}
            {onToggleShowZone ? (
              <ToolbarMenuItem
                label={showZone !== false ? t('cameras.hideZone') : t('cameras.showZone')}
                onClick={() => {
                  setOpenMenu(null)
                  onToggleShowZone()
                }}
                icon={
                  <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <polygon points="4 4 19 3 20 15 13 21 3 14" strokeDasharray="3 2" fill="none" />
                    <circle cx="4" cy="4" r="1.5" fill="currentColor" />
                    <circle cx="19" cy="3" r="1.5" fill="currentColor" />
                    <circle cx="20" cy="15" r="1.5" fill="currentColor" />
                    <circle cx="13" cy="21" r="1.5" fill="currentColor" />
                    <circle cx="3" cy="14" r="1.5" fill="currentColor" />
                  </svg>
                }
              />
            ) : null}
            {onToggleRecognition ? (
              <ToolbarMenuItem
                label={hasActiveRecognition ? t('cameras.disableRecognition') : t('cameras.enableRecognition')}
                disabled={!hasRecognition}
                onClick={() => {
                  setOpenMenu(null)
                  onToggleRecognition()
                }}
                icon={
                  hasActiveRecognition ? (
                    <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
                      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
                    </svg>
                  ) : (
                    <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M8.7 3A6 6 0 0 1 18 8c0 4 .7 6.4 1.5 7.7" />
                      <path d="M6.3 6.3C6.1 6.9 6 7.4 6 8c0 7-3 9-3 9h14" />
                      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
                      <path d="m2 2 20 20" />
                    </svg>
                  )
                }
              />
            ) : null}
            <ToolbarMenuItem
              label={fillMode === 'cover' ? t('cameras.fitScreen') : t('cameras.fillScreen')}
              onClick={() => {
                setOpenMenu(null)
                toggleFillMode()
              }}
              icon={
                fillMode === 'cover' ? (
                  <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M8 3H5a2 2 0 0 0-2 2v3" />
                    <path d="M16 3h3a2 2 0 0 1 2 2v3" />
                    <path d="M8 21H5a2 2 0 0 1-2-2v-3" />
                    <path d="M16 21h3a2 2 0 0 0 2-2v-3" />
                  </svg>
                ) : (
                  <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M3 8V5a2 2 0 0 1 2-2h3" />
                    <path d="M21 8V5a2 2 0 0 0-2-2h-3" />
                    <path d="M3 16v3a2 2 0 0 0 2 2h3" />
                    <path d="M21 16v3a2 2 0 0 1-2 2h-3" />
                  </svg>
                )
              }
            />
          </ToolbarDropdown>

          <ToolbarDropdown
            group="actions"
            label={t('cameras.actionsGroup')}
            isOpen={openMenu === 'actions'}
            onToggle={() => setOpenMenu((prev) => (prev === 'actions' ? null : 'actions'))}
            icon={
              <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M13 2 3 14h7l-1 8 10-12h-7l1-8z" />
              </svg>
            }
          >
            {onTogglePause ? (
              <ToolbarMenuItem
                label={isPaused ? t('cameras.resumeVideo') : t('cameras.pauseVideo')}
                onClick={() => {
                  setOpenMenu(null)
                  onTogglePause()
                }}
                icon={
                  isPaused ? (
                    <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <polygon points="5 3 19 12 5 21 5 3" />
                    </svg>
                  ) : (
                    <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="6" y="4" width="4" height="16" />
                      <rect x="14" y="4" width="4" height="16" />
                    </svg>
                  )
                }
              />
            ) : null}
            <ToolbarMenuItem
              label={
                printStatus === 'success'
                  ? t('cameras.printSaved')
                  : printStatus === 'capturing'
                    ? t('cameras.capturing')
                    : t('cameras.takeSnapshot')
              }
              disabled={printStatus === 'capturing'}
              onClick={() => {
                setOpenMenu(null)
                void handleTakeSnapshot()
              }}
              icon={
                printStatus === 'success' ? (
                  <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M20 6L9 17l-5-5" />
                  </svg>
                ) : printStatus === 'capturing' ? (
                  <svg className="w-3.5 h-3.5 animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="12" cy="12" r="10" strokeOpacity="0.25" />
                    <path d="M12 2a10 10 0 0 1 10 10" />
                  </svg>
                ) : (
                  <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                    <circle cx="12" cy="13" r="4" />
                  </svg>
                )
              }
            />
            {onCreateMonitor ? (
              <ToolbarMenuItem
                label={t('cameras.createMonitor')}
                title={t('monitoring.addMonitor')}
                onClick={() => {
                  setOpenMenu(null)
                  onCreateMonitor()
                }}
                icon={
                  <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="12" cy="12" r="8" />
                    <circle cx="12" cy="12" r="3.5" />
                    <line x1="12" y1="2" x2="12" y2="6" />
                    <line x1="12" y1="18" x2="12" y2="22" />
                    <line x1="2" y1="12" x2="6" y2="12" />
                    <line x1="18" y1="12" x2="22" y2="12" />
                  </svg>
                }
              />
            ) : null}
            {onReload ? (
              <ToolbarMenuItem
                label={t('cameras.reloadShort')}
                title={t('cameras.reload')}
                onClick={() => {
                  setOpenMenu(null)
                  onReload()
                }}
                icon={
                  <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21.5 2v6h-6M2.5 22v-6h6" />
                    <path d="M2 11.5a10 10 0 0 1 18.8-4.3L21.5 8M2.5 16l1.2 0.8A10 10 0 0 0 22 12.5" />
                  </svg>
                }
              />
            ) : null}
          </ToolbarDropdown>

          <ToolbarDropdown
            group="camera"
            label={t('cameras.cameraGroup')}
            isOpen={openMenu === 'camera'}
            onToggle={() => setOpenMenu((prev) => (prev === 'camera' ? null : 'camera'))}
            align="right"
            icon={
              <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <line x1="4" y1="21" x2="4" y2="14" />
                <line x1="4" y1="10" x2="4" y2="3" />
                <line x1="12" y1="21" x2="12" y2="12" />
                <line x1="12" y1="8" x2="12" y2="3" />
                <line x1="20" y1="21" x2="20" y2="16" />
                <line x1="20" y1="12" x2="20" y2="3" />
                <line x1="1" y1="14" x2="7" y2="14" />
                <line x1="9" y1="8" x2="15" y2="8" />
                <line x1="17" y1="16" x2="23" y2="16" />
              </svg>
            }
          >
            {onEdit ? (
              <ToolbarMenuItem
                label={t('common.edit')}
                title={t('cameras.edit')}
                onClick={() => {
                  setOpenMenu(null)
                  onEdit()
                }}
                icon={
                  <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
                    <circle cx="12" cy="12" r="3" />
                  </svg>
                }
              />
            ) : null}
            {onCopyUrl ? (
              <ToolbarMenuItem
                label={t('cameras.copyUrl')}
                onClick={() => {
                  setOpenMenu(null)
                  onCopyUrl()
                }}
                icon={
                  <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                  </svg>
                }
              />
            ) : null}
            {onToggleEditZone ? (
              <ToolbarMenuItem
                label={
                  isEditingZone
                    ? t('monitoring.zoneEditor.editing')
                    : zone && zone.length >= 3
                      ? t('monitoring.zoneEditor.activeState')
                      : t('monitoring.zoneEditor.define')
                }
                title={
                  isEditingZone
                    ? t('cameras.zoneFinishCancel')
                    : zone && zone.length >= 3
                      ? t('cameras.zoneEditActive')
                      : t('cameras.zoneDefine')
                }
                onClick={() => {
                  setOpenMenu(null)
                  onToggleEditZone()
                }}
                icon={
                  <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.623l4.353-1.32a2 2 0 0 0 .83-.497z" />
                    <path d="m15 5 4 4" />
                  </svg>
                }
              />
            ) : null}
          </ToolbarDropdown>

          <div className="flex items-center ml-auto shrink-0">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                onClose()
              }}
              title={t('common.close')}
              aria-label={t('common.close')}
              style={{ borderRadius: 10 }}
              className="h-9 px-3 flex items-center gap-1.5 border border-border/40 bg-input/50 hover:bg-input text-text-muted hover:text-text cursor-pointer transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/40"
            >
              <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
              <span style={{ fontSize: 11 }} className="hidden md:inline whitespace-nowrap font-semibold leading-none">{t('common.close')}</span>
            </button>
          </div>
        </div>

        <div className="flex-1 min-h-0 flex flex-col">
          {/* Theme surface instead of black: with a single camera there is no
              thumbnail strip, so the letterbox area around the 16:9 stream is
              tall and black bars would dominate the view. */}
          <div className="relative flex-1 min-w-0 min-h-0 bg-bg">
            <div
              ref={frameBoxRef}
              className="absolute inset-0 overflow-hidden flex items-center justify-center cursor-pointer select-none bg-bg"
              onDoubleClick={(e) => {
                if (!isEditingZone && onClose) {
                  e.stopPropagation()
                  onClose()
                }
              }}
              onContextMenu={(e) => {
                if (!isEditingZone && onContextMenu && camera) {
                  onContextMenu(e, camera)
                }
              }}
              title={isEditingZone ? undefined : t('cameras.dblClickClose')}
            >
              <canvas
                ref={frameCanvasRef}
                data-testid="expanded-video"
                data-camera-id={camera?.id}
                className={`max-w-full max-h-full w-full h-full ${fillMode === 'cover' ? 'object-cover' : 'object-contain'} ${ready || cachedFrameShown || isPaused ? 'block' : 'opacity-0'}`}
              />

              {/* Imagem estática persistente do último frame enquanto pausada */}
              {isPaused && (frozenFrame || (camera ? readCachedFrame(camera.id) : null)) ? (
                <img
                  src={frozenFrame || (camera ? readCachedFrame(camera.id) : null) || undefined}
                  alt=""
                  aria-hidden="true"
                  className={`max-w-full max-h-full w-full h-full ${fillMode === 'cover' ? 'object-cover' : 'object-contain'} pointer-events-none select-none z-10`}
                />
              ) : null}

              {!ready && !cachedFrameShown && !isPaused && (
                <div className="absolute inset-0 flex flex-col items-center justify-center text-xs text-text-muted bg-input/60 p-4 text-center gap-2 pointer-events-none z-10">
                  <span className="w-6 h-6 rounded-full border-2 border-emerald-400/30 border-t-emerald-400 animate-spin" />
                  <span className="font-medium">{cameraPlaceholderStatus(camera, false, error, false, false, t)}</span>
                </div>
              )}
              {isPaused && (
                <div
                  className="absolute inset-0 z-30 flex flex-col items-center justify-center bg-transparent p-4 text-center cursor-pointer select-none"
                  onClick={(e) => {
                    e.stopPropagation()
                    onTogglePause?.()
                  }}
                >
                  <div
                    className="w-14 h-14 rounded-full bg-card/85 hover:bg-card border border-border/60 text-text hover:text-emerald-400 flex items-center justify-center mb-2 shadow-2xl backdrop-blur-md transition-all hover:scale-110 active:scale-95 cursor-pointer"
                    title={t('cameras.resumeVideo')}
                  >
                    <svg className="w-6 h-6 ml-0.5" viewBox="0 0 24 24" fill="currentColor">
                      <polygon points="5 3 19 12 5 21 5 3" />
                    </svg>
                  </div>
                  <div className="bg-card/85 backdrop-blur-md border border-border/50 px-3.5 py-1.5 rounded-full shadow-lg flex flex-col items-center">
                    <span className="text-sm font-semibold text-text">{t('cameras.pausedBadge')}</span>
                    <span className="text-xs text-text-muted mt-0.5">{t('cameras.pausedSubtitle')}</span>
                  </div>
                </div>
              )}

              {/* Bounding boxes — acompanha o enquadramento do vídeo (preencher/ajustar) */}
              <SvgBoxOverlay boxes={showBoxes === false ? EMPTY_DETECTIONS : myDetections} frameDims={frameDimsRef.current} fit={fillMode === 'cover' ? 'slice' : 'contain'} zone={zone} />

              {/* Camada interativa de seleção de área (polígono) */}
              <ZoneOverlay
                zone={zone}
                showZone={showZone}
                draftPoints={draftPoints}
                isEditing={isEditingZone}
                frameDims={frameDimsRef.current}
                fit={fillMode === 'cover' ? 'slice' : 'contain'}
                drawMode={drawMode}
                onDrawModeChange={setDrawMode}
                hideControls={true}
                onAddPoint={handleAddDraftPoint}
                onSetPoints={handleSetDraftPoints}
                onSave={handleSaveDraftZone}
                onClear={handleClearDraftZone}
                onCancel={handleCancelDraftZone}
                onUndo={handleUndoDraftPoint}
              />

              {/* Real-time transfer rate in KB/S (top-right corner of video) */}
              {ready && kbs > 0 && !isEditingZone ? (
                <div className="absolute top-3 right-3 z-20 text-xs font-mono font-semibold bg-black/65 text-emerald-300 px-2 py-0.5 rounded shadow-sm tracking-wide pointer-events-none">
                  {kbs} KB/S
                </div>
              ) : null}

              {/* Shutter Flash Effect */}
              {flashing ? (
                <div className="absolute inset-0 bg-white/80 z-30 transition-opacity duration-200 pointer-events-none" />
              ) : null}

              {error ? (
                <div className={`absolute z-20 p-4 pointer-events-none ${ready ? 'bottom-6 left-6 right-6 flex justify-center' : 'inset-0 flex items-center justify-center bg-black/75'}`}>
                  <div className="flex items-center gap-2.5 bg-black/85 backdrop-blur-md px-4 py-2 rounded-full border border-amber-500/40 text-sm text-amber-300 shadow-xl animate-pulse">
                    <span className="w-2.5 h-2.5 rounded-full bg-amber-400 animate-ping shrink-0" />
                    <span>{error}</span>
                  </div>
                </div>
              ) : null}
            </div>
          </div>

          {/* Barra de rodapé para edição de área: FORA da imagem do vídeo e com botões lado a lado */}
          {isEditingZone ? (
            <div
              className="shrink-0 border-t border-border/40 bg-card/95 backdrop-blur-md px-3 sm:px-6 py-2.5 flex items-center justify-center overflow-x-auto z-40 animate-fadeIn select-none"
            >
              <ZoneEditorBar
                testId="expanded-zone-dock"
                drawMode={drawMode}
                onChangeDrawMode={setDrawMode}
                draftPoints={draftPoints}
                onUndo={handleUndoDraftPoint}
                onClear={handleClearDraftZone}
                onCancel={handleCancelDraftZone}
                onSave={handleSaveDraftZone}
              />
            </div>
          ) : null}

          {otherCameras.length > 0 && onSelectCamera ? (
            <div
              role="toolbar"
              data-testid="expanded-camera-strip"
              aria-label={t('cameras.otherCameras')}
              style={{ gap: 12 }}
              className="shrink-0 border-t border-border/30 bg-card/30 px-3 sm:px-6 py-3 flex items-center overflow-x-auto"
            >
              {otherCameras.map((cam) => (
                <CameraThumb key={cam.id} camera={cam} onSelect={onSelectCamera} />
              ))}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Expanded Print Lightbox Modal
// ---------------------------------------------------------------------------

function ExpandedPrintModal({
  snap,
  onClose,
  onDelete,
  onShare,
  onContextMenu,
  busy
}: {
  snap: Snapshot | null
  onClose: () => void
  onDelete: (snapId: string) => Promise<void>
  onShare?: (snap: Snapshot) => void
  onContextMenu?: (e: React.MouseEvent, snap: Snapshot) => void
  busy: boolean
}): JSX.Element | null {
  const { t, locale } = useI18n()
  if (!snap) return null

  const imgSrc =
    snap.imageDataUri ||
    `${window.api?.getApiBaseUrl?.() || ''}${sdk.media.url(EXT_ID, `snapshots/${snap.id}.jpg`)}`

  const modalContent = (
    <div
      className="absolute inset-0 z-50 bg-bg animate-fadeIn select-none"
      onContextMenu={(e) => onContextMenu?.(e, snap)}
    >
      <div className="h-full flex flex-col">
        <div className="flex items-center justify-between gap-4 px-5 py-3 border-b border-border/40 bg-card shrink-0">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-text truncate">{t('gallery.printAlt')}</h2>
            <p className="text-xs text-text-muted tabular-nums">{formatTime(snap.ts, locale)}</p>
          </div>
          <button
            onClick={onClose}
            title={t('common.close')}
            className="text-text-muted hover:text-text rounded-md p-1.5 hover:bg-input transition-colors shrink-0 cursor-pointer"
          >
            <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <div
          onContextMenu={(e) => onContextMenu?.(e, snap)}
          className="flex-1 min-h-0 bg-bg flex items-center justify-center p-5 cursor-context-menu"
        >
          <img
            src={imgSrc}
            alt={snap.description || t('gallery.printAlt')}
            className="max-w-full max-h-full object-contain rounded-md border border-border/40"
          />
        </div>

        <div className="px-5 py-3 bg-card border-t border-border/40 flex items-center justify-between gap-4 shrink-0">
          <p className="text-xs text-text-muted min-w-0 truncate">{snap.description || t('gallery.noDescription')}</p>
          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={() => void onShare?.(snap)}
              title={t('common.share')}
              className="text-xs font-medium rounded-md bg-input hover:bg-card text-text-muted hover:text-text border border-border/40 px-3 py-1.5 transition-colors flex items-center gap-1.5 cursor-pointer"
            >
              <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="18" cy="5" r="3" />
                <circle cx="6" cy="12" r="3" />
                <circle cx="18" cy="19" r="3" />
                <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
                <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
              </svg>
              {t('common.share')}
            </button>
            <button
              disabled={busy}
              onClick={() => void onDelete(snap.id)}
              className="text-xs font-medium rounded-md bg-input hover:bg-card text-text-muted hover:text-error border border-border/40 px-3 py-1.5 transition-colors disabled:opacity-50 flex items-center gap-1.5 cursor-pointer"
            >
              <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
              </svg>
              {t('common.delete')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )

  const portalTarget = sdk.ui?.overlayRoot?.()
  return portalTarget ? createPortal(modalContent, portalTarget) : modalContent
}

// ---------------------------------------------------------------------------
// Expanded Alert Modal
// ---------------------------------------------------------------------------

function ExpandedAlertModal({
  alert,
  onClose,
  onShare,
  onContextMenu
}: {
  alert: Alert | null
  onClose: () => void
  onShare?: (alert: Alert) => void
  onContextMenu?: (e: React.MouseEvent, alert: Alert) => void
}): JSX.Element | null {
  const { t, locale } = useI18n()
  if (!alert) return null

  const imgSrc =
    alert.imageDataUri ||
    (alert.snapshotId
      ? `${window.api?.getApiBaseUrl?.() || ''}${sdk.media.url(EXT_ID, `snapshots/${alert.snapshotId}.jpg`)}`
      : '')

  // Descrição e trigger repetem a mesma informação; mostra só uma delas.
  const secondary = alert.description || (alert.triggeredBy ? localizedTriggerLabel(alert, t) : '')

  const modalContent = (
    <div
      className="absolute inset-0 z-50 bg-bg animate-fadeIn flex flex-col select-none"
      onContextMenu={(e) => onContextMenu?.(e, alert)}
    >
      <div className="flex items-center justify-between gap-4 px-5 py-3 border-b border-border/40 bg-card shrink-0">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-text truncate">
            {formatCameraName(alert.cameraName, 'webcam', t) || t('cameras.fallbackName')}
            {alert.className ? <span className="capitalize"> · {localizedClassLabel(alert.className, t)}</span> : null}
            {alert.confidence ? ` ${Math.round(alert.confidence * 100)}%` : ''}
          </h2>
          <p className="text-xs text-text-muted tabular-nums">{formatTime(alert.ts, locale)}</p>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            onClick={() => void onShare?.(alert)}
            title={t('common.share')}
            aria-label={t('common.share')}
            className="text-xs font-medium rounded-md bg-input hover:bg-card text-text-muted hover:text-text border border-border/40 px-2.5 py-1.5 transition-colors flex items-center gap-1.5 cursor-pointer"
          >
            <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="18" cy="5" r="3" />
              <circle cx="6" cy="12" r="3" />
              <circle cx="18" cy="19" r="3" />
              <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
              <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
            </svg>
            <span>{t('common.share')}</span>
          </button>
          <button
            onClick={onClose}
            className="text-text-muted hover:text-text rounded-md p-1.5 hover:bg-input transition-colors cursor-pointer"
            title={t('common.close')}
          >
            <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>
      </div>

      <div
        onContextMenu={(e) => onContextMenu?.(e, alert)}
        className="flex-1 min-h-0 bg-bg p-5 flex items-center justify-center cursor-context-menu"
      >
        {imgSrc ? (
          <AlertCanvasOverlay
            imageDataUri={imgSrc}
            boxes={alert.boxes}
            objectFit="object-contain"
            className="rounded-md border border-border/40"
          />
        ) : (
          <p className="text-sm text-text-muted">{t('alerts.noImage')}</p>
        )}
      </div>

      {secondary ? (
        <div className="px-5 py-3 bg-card border-t border-border/40 shrink-0">
          <p className="text-xs text-text-muted truncate">{secondary}</p>
        </div>
      ) : null}
    </div>
  )

  const portalTarget = sdk.ui?.overlayRoot?.()
  return portalTarget ? createPortal(modalContent, portalTarget) : modalContent
}

interface AddEditMonitorModalProps {
  isOpen: boolean
  onClose: () => void
  cameras: CameraInfo[]
  initialMonitor?: MonitorInfo | null
  onSave: (updated?: Partial<MonitorInfo>) => Promise<void> | void
}

// Campos que representam "entidades" (contato, dispositivo, câmera…) e
// merecem um seletor com busca em vez de um input livre.
const ENTITY_PARAM_KEYS = new Set(['contact', 'device_name', 'cameraId', 'camera', 'monitorId'])

/**
 * Generic action selector (MOM-115): reads the host catalog of installed
 * extensions and lets the user pick target → tool → args. Args pre-fill from
 * the tool schema defaults; the host resolves placeholders at execution time.
 *
 * UX: labels em português, campos de entidade (ex.: contato) viram seletor com
 * busca, placeholders clicáveis para pré-preencher.
 */
export function ActionEditor({
  actions,
  onChange,
  footerButton = false
}: {
  actions: MonitorActionUI[]
  onChange: (next: MonitorActionUI[]) => void
  footerButton?: boolean
}): JSX.Element {
  const { t } = useI18n()
  const [catalog, setCatalog] = useState<CatalogExt[]>([])
  const [showDraft, setShowDraft] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [target, setTarget] = useState('')
  const [tool, setTool] = useState('')
  const [draftArgs, setDraftArgs] = useState<Record<string, unknown>>({})

  useEffect(() => {
    let cancelled = false
    sdk.api
      .get<CatalogExt[]>('/extensions')
      .then((res) => {
        if (cancelled || !res.ok) return
        const installed = (res.data || []).filter(
          (e) => e.installed !== false && e.enabled !== false && Array.isArray(e.tools) && e.tools.length > 0
        )
        setCatalog(installed)
        if (installed.length > 0) setTarget((prev) => prev || installed[0].id)
      })
      .catch(() => { })
    return () => {
      cancelled = true
    }
  }, [])

  const targetExt = catalog.find((e) => e.id === target)
  const toolDef = targetExt?.tools?.find((toolItem) => toolItem.name === tool)

  function selectTarget(nextTarget: string) {
    setTarget(nextTarget)
    const ext = catalog.find((e) => e.id === nextTarget)
    const first = ext?.tools?.find((toolItem) => toolItem.name !== 'get_actions' && toolItem.name !== 'set_actions') || ext?.tools?.[0]
    setTool(first?.name || '')
    setDraftArgs(first ? defaultArgsFor(first) : {})
  }

  function selectTool(nextTool: string) {
    setTool(nextTool)
    setDraftArgs(defaultArgsFor(targetExt?.tools?.find((toolItem) => toolItem.name === nextTool) as CatalogTool))
  }

  function defaultArgsFor(def: CatalogTool | undefined): Record<string, unknown> {
    const props = def?.parameters?.properties || {}
    const out: Record<string, unknown> = {}
    for (const [key, param] of Object.entries(props)) {
      out[key] = param && param.default !== undefined ? param.default : ''
    }
    return out
  }

  function addAction() {
    if (!target || !tool) return
    const cleanArgs: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(draftArgs)) {
      if (typeof value === 'string' && !value.trim()) continue
      cleanArgs[key] = value
    }
    const nextAction: MonitorActionUI = {
      id: editingId || `act-${Date.now()}`,
      target,
      tool,
      args: Object.keys(cleanArgs).length ? cleanArgs : undefined
    }
    onChange(
      editingId
        ? actions.map((a) => (a.id === editingId ? nextAction : a))
        : [...actions, nextAction]
    )
    setShowDraft(false)
    setEditingId(null)
  }

  function startEdit(a: MonitorActionUI) {
    setEditingId(a.id || null)
    setTarget(a.target)
    setTool(a.tool)
    setDraftArgs(a.args ? { ...a.args } : {})
    setShowDraft(true)
  }

  function toggleDraft() {
    if (showDraft) {
      setEditingId(null)
      setDraftArgs({})
    }
    setShowDraft((v) => !v)
  }

  const props = toolDef?.parameters?.properties || {}

  return (
    <div className="space-y-3">
      <div className={`${footerButton ? 'flex items-center' : 'flex items-center justify-between'}`}>
        <label className="block text-xs font-semibold text-text-muted">
          {t('monitoring.actionsTitle')}
        </label>
        {!footerButton ? (
          <button
            type="button"
            onClick={toggleDraft}
            className="text-[11px] font-medium text-emerald-400 hover:opacity-80 border border-emerald-500/30 hover:border-emerald-500 px-2.5 py-1 rounded-lg transition-colors"
          >
            {showDraft ? t('common.cancel') : t('monitoring.addActionPlus')}
          </button>
        ) : null}
      </div>

      {actions.length === 0 && !showDraft ? (
        <p className="text-[11px] text-text-muted/70">
          {t('monitoring.actionsHint', { fields: eventPlaceholders(t).map((p) => p.label).join(', ') })}
        </p>
      ) : null}

      {actions.map((a, i) => (
        <div
          key={a.id || i}
          className="flex items-start justify-between gap-2 bg-input/40 border border-border/60 rounded-xl px-3 py-2"
        >
          <div className="min-w-0">
            <div className="text-xs font-medium text-text">
              {catalog.find((e) => e.id === a.target)?.name || a.target}
              <span className="text-text-muted"> / </span>
              {toolLabel(a.tool, t)}
            </div>
            {a.args && Object.keys(a.args).length > 0 ? (
              <div className="text-[11px] text-text-muted/70 truncate">{formatActionArgs(a.args, t)}</div>
            ) : null}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <label
              className="flex items-center gap-1 text-[10px] text-text-muted hover:text-text cursor-pointer select-none mr-1"
              title={t('monitoring.sendWithBoxesHint')}
            >
              <input
                type="checkbox"
                checked={Boolean(a.args?.includeBoxes)}
                onChange={(e) => {
                  const checked = e.target.checked
                  onChange(
                    actions.map((item, j) => {
                      if (j !== i) return item
                      const nextArgs = { ...(item.args || {}) }
                      if (checked) {
                        nextArgs.includeBoxes = true
                        if (!isOverlayAction(item) && 'image' in nextArgs) {
                          nextArgs.image = withBoxesImageTemplate(nextArgs.image, true)
                        } else if (!isOverlayAction(item) && !('image' in nextArgs)) {
                          nextArgs.image = withBoxesImageTemplate(undefined, true)
                        }
                      } else {
                        delete nextArgs.includeBoxes
                        if (!isOverlayAction(item) && 'image' in nextArgs) {
                          nextArgs.image = withBoxesImageTemplate(nextArgs.image, false)
                        }
                      }
                      return { ...item, args: Object.keys(nextArgs).length ? nextArgs : undefined }
                    })
                  )
                }}
                className="w-3 h-3 shrink-0"
              />
              {t('monitoring.sendWithBoxes')}
            </label>
            <button
              type="button"
              onClick={() => startEdit(a)}
              className="p-1 text-text-muted hover:text-emerald-400 hover:bg-emerald-500/10 rounded-md transition-colors"
              aria-label={t('monitoring.editAction')}
              title={t('monitoring.editAction')}
            >
              <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z" />
              </svg>
            </button>
            <button
              type="button"
              onClick={() => onChange(actions.filter((_, j) => j !== i))}
              className="text-text-muted hover:text-red-400 text-sm"
              aria-label={t('monitoring.removeAction')}
            >
              ×
            </button>
          </div>
        </div>
      ))}

      {showDraft ? (
        <div className="space-y-3 bg-input/40 border border-border/60 rounded-xl p-3">
          <div>
            <label className="block text-[11px] font-semibold text-text-muted mb-1">
              {t('monitoring.targetExt')}
            </label>            <select
              value={target}
              onChange={(e) => selectTarget(e.target.value)}
              className="w-full bg-input border border-border rounded-xl px-3 py-2 text-sm text-text focus:outline-none focus:border-emerald-500"
            >
              {catalog.length === 0 ? (
                <option value="">{t('monitoring.noActionsExt')}</option>
              ) : null}
              {catalog.map((ext) => (
                <option key={ext.id} value={ext.id}>
                  {ext.name || ext.id}
                </option>
              ))}
            </select>
          </div>

          {toolDef ? (
            <>
              <div>
                <label className="block text-[11px] font-semibold text-text-muted mb-1">{t('monitoring.actionField')}</label>
                <select
                  value={tool}
                  onChange={(e) => selectTool(e.target.value)}
                  className="w-full bg-input border border-border rounded-xl px-3 py-2 text-sm text-text focus:outline-none focus:border-emerald-500"
                >
                  {targetExt?.tools
                    ?.filter((toolItem) => toolItem.name !== 'get_actions' && toolItem.name !== 'set_actions')
                    .map((toolItem) => (
                      <option key={toolItem.name} value={toolItem.name}>
                        {toolLabel(toolItem.name, t)}
                      </option>
                    ))}
                </select>
              </div>

              <div className="space-y-2">
                {Object.entries(props).map(([key, param]) => (
                  <div key={key}>
                    <label className="block text-[11px] font-semibold text-text-muted mb-1">
                      {paramLabel(key, t)}
                      {param?.default !== undefined ? t('monitoring.prefilled') : ''}
                    </label>
                    {param?.enum ? (
                      <select
                        value={String(draftArgs[key] ?? '')}
                        onChange={(e) => setDraftArgs((d) => ({ ...d, [key]: e.target.value }))}
                        className="w-full bg-input border border-border rounded-xl px-3 py-2 text-sm text-text focus:outline-none focus:border-emerald-500"
                      >
                        {param.enum.map((opt) => (
                          <option key={opt} value={opt}>
                            {opt}
                          </option>
                        ))}
                      </select>
                    ) : ENTITY_PARAM_KEYS.has(key) ? (
                      <SearchInput
                        paramKey={key}
                        target={target}
                        tool={tool}
                        value={String(draftArgs[key] ?? '')}
                        onChange={(v) => setDraftArgs((d) => ({ ...d, [key]: v }))}
                      />
                    ) : (
                      <input
                        type="text"
                        value={String(draftArgs[key] ?? '')}
                        onChange={(e) => setDraftArgs((d) => ({ ...d, [key]: e.target.value }))}
                        placeholder={param?.description || ''}
                        className="w-full bg-input border border-border rounded-xl px-3 py-2 text-sm text-text placeholder-text-muted/60 focus:outline-none focus:border-emerald-500"
                      />
                    )}
                  </div>
                ))}
              </div>

              <div className="flex flex-wrap gap-1.5">
                {eventPlaceholders(t).map((p) => (
                  <button
                    key={p.token}
                    type="button"
                    onClick={() =>
                      setDraftArgs((d) => {
                        const firstEmpty = Object.keys(props).find(
                          (k) => !String(d[k] ?? '').trim()
                        )
                        if (!firstEmpty) return d
                        return { ...d, [firstEmpty]: p.token }
                      })
                    }
                    className="text-[10px] text-text-muted border border-border/60 hover:border-emerald-500/60 hover:text-emerald-300 rounded-lg px-2 py-0.5 transition-colors"
                  >
                    {p.label} {p.token}
                  </button>
                ))}
              </div>

              <button
                type="button"
                onClick={addAction}
                className="text-[11px] font-semibold bg-emerald-600 hover:bg-emerald-500 text-white px-3 py-1.5 rounded-lg transition-colors"
              >
                {editingId ? t('monitoring.saveChanges') : t('monitoring.useAction')}
              </button>
            </>
          ) : null}
        </div>
      ) : null}

      {footerButton ? (
        <button
          type="button"
          onClick={toggleDraft}
          className="text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white px-3.5 py-1.5 rounded-lg transition-colors shadow-md active:scale-[0.99] disabled:opacity-60"
        >
          {showDraft ? t('common.cancel') : t('monitoring.addAction')}
        </button>
      ) : null}
    </div>
  )
}

/**
 * Input com dropdown + busca para campos de entidade (ex.: contato do
 * WhatsApp). Tenta carregar sugestões da extensão-alvo quando ela expõe uma
 * tool de listagem; caso contrário vira um campo de texto simples.
 */
function SearchInput({
  paramKey,
  target,
  tool,
  value,
  onChange
}: {
  paramKey: string
  target: string
  tool: string
  value: string
  onChange: (v: string) => void
}): JSX.Element {
  const { t } = useI18n()
  const [options, setOptions] = useState<string[]>([])
  const [open, setOpen] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    let cancelled = false
    // Tool genérica de listagem por tipo de campo (contato → list_contacts,
    // que devolve contatos E grupos; device_name → list_devices).
    const listTool =
      paramKey === 'contact' || paramKey === 'device_name'
        ? paramKey === 'contact'
          ? 'list_contacts'
          : 'list_devices'
        : null
    if (!listTool) return
    sdk.api
      .post<{ ok?: boolean; contacts?: unknown[]; groups?: unknown[]; devices?: unknown[] }>(
        `/extensions/${target}/command`,
        { toolName: listTool, args: {} }
      )
      .then((res) => {
        if (cancelled || !res.ok) return
        const names: string[] = []
        if (paramKey === 'contact') {
          const contacts = (res.data?.contacts || [])
            .map((c) => {
              const cc = c as { name?: string | null; notify?: string | null; phone?: string }
              return cc.name || cc.notify || cc.phone || ''
            })
            .filter(Boolean) as string[]
          const groups = (res.data?.groups || [])
            .map((g) => {
              const gg = g as { name?: string | null; subject?: string | null; id?: string }
              return gg.name || gg.subject || ''
            })
            .filter(Boolean) as string[]
          names.push(...contacts, ...groups)
        } else if (paramKey === 'device_name') {
          names.push(
            ...((res.data?.devices || []) as Array<{ name?: string }>)
              .map((d) => String(d.name || ''))
              .filter(Boolean)
          )
        }
        setOptions(Array.from(new Set(names)))
      })
      .catch(() => { })
    return () => {
      cancelled = true
    }
  }, [paramKey, target, tool])

  const filtered = value.trim()
    ? options.filter((o) => o.toLowerCase().includes(value.toLowerCase()))
    : options

  return (
    <div className="relative">
      <input
        ref={inputRef}
        type="text"
        value={value}
        onChange={(e) => {
          onChange(e.target.value)
          setOpen(true)
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        placeholder={options.length > 0 ? t('monitoring.searchPlaceholder') : t('monitoring.typeNameOrNumber')}
        className="w-full bg-input border border-border rounded-xl px-3 py-2 text-sm text-text placeholder:text-text-muted/60 focus:outline-none focus:border-emerald-500"
      />
      {open && filtered.length > 0 ? (
        <div className="absolute z-20 mt-1 w-full max-h-40 overflow-y-auto bg-card border border-border rounded-xl shadow-xl custom-scrollbar">
          {filtered.slice(0, 30).map((opt) => (
            <button
              key={opt}
              type="button"
              onMouseDown={(e) => {
                e.preventDefault()
                onChange(opt)
                setOpen(false)
              }}
              className="block w-full text-left px-3 py-1.5 text-xs text-text hover:bg-emerald-500/10 hover:text-emerald-400 transition-colors"
            >
              {opt}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}

function AddEditMonitorModal({
  isOpen,
  onClose,
  cameras,
  initialMonitor,
  onSave
}: AddEditMonitorModalProps): JSX.Element | null {
  const { t } = useI18n()
  if (!isOpen) return null

  const [cameraId, setCameraId] = useState<string>(
    initialMonitor?.cameraId || cameras[0]?.id || ''
  )
  const [label, setLabel] = useState<string>(initialMonitor?.label || '')
  const [cooldownSec, setCooldownSec] = useState<number>(
    initialMonitor?.cooldownSec !== undefined ? initialMonitor.cooldownSec : 60
  )
  const [actions, setActions] = useState<MonitorActionUI[]>(initialMonitor?.actions || [])

  const firstTrigger = initialMonitor?.triggers?.[0]

  const getInitialTriggerType = (): string => {
    if (!firstTrigger) return 'motion'
    if (firstTrigger.type === 'object') {
      if (firstTrigger.className === 'person') return 'person'
      if (ANIMAL_KEYS.includes(firstTrigger.className || '')) return 'animal'
      return 'object'
    }
    if (['motion', 'object', 'person', 'animal', 'presence', 'absence'].includes(firstTrigger.type || '')) {
      return firstTrigger.type
    }
    return 'motion'
  }

  const [triggerType, setTriggerType] = useState<string>(getInitialTriggerType())

  const [sensitivity, setSensitivity] = useState<string>(firstTrigger?.sensitivity || 'med')
  const [objectClass, setObjectClass] = useState<string>(
    firstTrigger?.className && !ANIMAL_KEYS.includes(firstTrigger.className) && firstTrigger.className !== 'person'
      ? firstTrigger.className
      : 'car'
  )
  const [animalClass, setAnimalClass] = useState<string>(
    firstTrigger?.className && ANIMAL_KEYS.includes(firstTrigger.className) ? firstTrigger.className : 'dog'
  )
  const [presenceTargetClass, setPresenceTargetClass] = useState<string>(firstTrigger?.className || 'person')
  const [objectPresent, setObjectPresent] = useState<boolean>(firstTrigger?.present !== false)
  const [presenceEvent, setPresenceEvent] = useState<string>(firstTrigger?.event || 'entered')
  const [windowSec, setWindowSec] = useState<number>(firstTrigger?.windowSec || 10)

  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const isBackdropMouseDown = useRef(false)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!cameraId) {
      setError(t('monitoring.selectCamera'))
      return
    }

    const finalCooldown = Math.max(1, Number(cooldownSec) || 60)

    let trigger: any = {}

    if (triggerType === 'motion') {
      trigger = { type: 'motion', sensitivity }
    } else if (triggerType === 'object') {
      trigger = { type: 'object', className: objectClass, present: objectPresent }
    } else if (triggerType === 'person') {
      trigger = { type: 'object', className: 'person', present: objectPresent }
    } else if (triggerType === 'animal') {
      trigger = { type: 'object', className: animalClass, present: objectPresent }
    } else if (triggerType === 'presence') {
      trigger = { type: 'presence', className: presenceTargetClass, event: presenceEvent, windowSec: Number(windowSec) || 10 }
    } else if (triggerType === 'absence') {
      trigger = { type: 'absence', className: presenceTargetClass, event: presenceEvent, windowSec: Number(windowSec) || 10 }
    }

    setSubmitting(true)
    setError(null)
    try {
      const isAuto = initialMonitor?.isAutomation === true
      const autoBaseId = initialMonitor?.id?.startsWith('auto-') ? initialMonitor.id.replace('auto-', '') : undefined
      const existingWorkflow = initialMonitor?.automationWorkflow || null
      const automationName = (label.trim() || initialMonitor?.label || '').replace(/^⚡\s*/, '').trim() || t('monitoring.defaultName')

      if (!initialMonitor?.id || isAuto || autoBaseId || existingWorkflow?.id) {
        // === Automation Hub path ===
        const normalizedTriggerType = triggerType === 'person' ? 'object' : triggerType === 'animal' ? 'object' : triggerType
        const resolvedObjectClass =
          triggerType === 'person'
            ? 'person'
            : triggerType === 'animal'
              ? animalClass
              : objectClass
        const resolvedTargetClass =
          normalizedTriggerType === 'object' ? resolvedObjectClass : presenceTargetClass
        const camera = cameras.find((c) => c.id === cameraId)
        const camName = camera?.name || initialMonitor?.cameraName || cameraId
        const automationTriggerParams: Record<string, unknown> = {
          camera: camName,
          cameraId,
          cameraName: camName,
          ...(normalizedTriggerType === 'motion' ? { triggeredBy: 'motion', sensitivity } : {}),
          ...(normalizedTriggerType === 'object' ? { triggeredBy: 'object', className: resolvedObjectClass, present: objectPresent } : {}),
          ...(normalizedTriggerType === 'presence' ? { triggeredBy: 'presence', className: presenceTargetClass, event: presenceEvent, windowSec: Number(windowSec) || 10 } : {}),
          ...(normalizedTriggerType === 'absence' ? { triggeredBy: 'absence', className: presenceTargetClass, event: presenceEvent, windowSec: Number(windowSec) || 10 } : {})
        }
        const automationConditions: AutomationWorkflowSnapshot['globalConditions'] = [
          {
            kind: 'trigger_field',
            field: 'trigger.payload.cameraName',
            operator: 'equals',
            value: camName
          }
        ]
        if (normalizedTriggerType !== 'motion') {
          automationConditions.unshift({
            kind: 'trigger_field',
            field: 'trigger.payload.className',
            operator: 'equals',
            value: resolvedTargetClass
          })
        }

        const resolvedId = existingWorkflow?.id || autoBaseId
        // Preserve external conditions (e.g. time_window) but replace vision camera & class filters
        const existingConditions = existingWorkflow?.globalConditions || existingWorkflow?.conditions || existingWorkflow?.global_conditions || []
        const preservedConditions = existingConditions.filter(
          (c: any) => c.field !== 'trigger.payload.cameraName' && c.field !== 'trigger.payload.className'
        )

        const basePolicy: Record<string, unknown> = existingWorkflow?.policy && typeof existingWorkflow.policy === 'object'
          ? { ...existingWorkflow.policy }
          : {}
        delete basePolicy.cooldownMinutes
        basePolicy.cooldownSeconds = finalCooldown

        const rawActions = Array.isArray(actions) && actions.length > 0
          ? actions
          : (existingWorkflow?.steps || existingWorkflow?.actions || [
            {
              id: 'show_overlay',
              name: t('monitoring.overlayDefault'),
              type: 'action' as const,
              provider: 'momai-vision',
              action: 'momai-vision.show_overlay',
              action_id: 'momai-vision.show_overlay',
              params: {
                cameraId: '{{trigger.payload.cameraId}}',
                description: '{{trigger.payload.description}}',
                imageDataUri: '{{trigger.payload.imageDataUri}}'
              }
            }
          ])
        const normalizedSteps = rawActions.map((act: any, idx: number) => {
          const actionId = act.action || act.action_id || (act.target && act.tool ? `${act.target}.${act.tool}` : act.id || 'system.notify')
          const provider = act.provider || (actionId.includes('.') ? actionId.split('.')[0] : 'system')
          return {
            id: act.id || `step_${idx + 1}_${Date.now()}`,
            name: act.name || t('monitoring.actionFallback', { index: idx + 1 }),
            type: 'action' as const,
            provider,
            action: actionId,
            action_id: actionId,
            params: act.params || act.args || {}
          }
        })

        const automationPayload: AutomationWorkflowSnapshot = {
          id: resolvedId,
          name: automationName,
          description: existingWorkflow?.description || automationName,
          enabled: initialMonitor?.paused !== true,
          trigger: {
            id: 'momai-vision.vision_alert',
            type: 'momai-vision.vision_alert',
            provider: 'momai-vision',
            params: automationTriggerParams,
            config: automationTriggerParams
          },
          triggers: [
            {
              id: 'momai-vision.vision_alert',
              type: 'momai-vision.vision_alert',
              provider: 'momai-vision',
              params: automationTriggerParams
            }
          ],
          triggerMode: existingWorkflow?.triggerMode || 'any',
          globalConditions: [...preservedConditions, ...automationConditions],
          conditions: [...preservedConditions, ...automationConditions],
          policy: basePolicy,
          steps: normalizedSteps,
          actions: normalizedSteps
        }

        const saveRes = await sdk.api.post('/automations', automationPayload)
        if (saveRes && (saveRes as any).ok === false) {
          throw new Error((saveRes as any).error || t('monitoring.saveAutomationFailed'))
        }
      } else {
        // === Legacy monitor path (mon-*) ===
        let trigger: any = {}
        if (triggerType === 'motion') {
          trigger = { type: 'motion', sensitivity }
        } else if (triggerType === 'object') {
          trigger = { type: 'object', className: objectClass, present: objectPresent }
        } else if (triggerType === 'person') {
          trigger = { type: 'object', className: 'person', present: objectPresent }
        } else if (triggerType === 'animal') {
          trigger = { type: 'object', className: animalClass, present: objectPresent }
        } else if (triggerType === 'presence') {
          trigger = { type: 'presence', className: presenceTargetClass, event: presenceEvent, windowSec: Number(windowSec) || 10 }
        } else if (triggerType === 'absence') {
          trigger = { type: 'absence', className: presenceTargetClass, event: presenceEvent, windowSec: Number(windowSec) || 10 }
        }

        if (initialMonitor?.id) {
          const cmdRes = await command('update_monitoring', {
            monitorId: initialMonitor.id,
            cameraId,
            triggers: [trigger],
            cooldownSec: finalCooldown,
            label: label.trim() || undefined,
            actions: actions.length ? actions : undefined
          })
          if (cmdRes && (cmdRes as any).ok === false) {
            throw new Error((cmdRes as any).error || t('monitoring.updateFailed'))
          }
        } else {
          const cmdRes = await command('start_monitoring', {
            cameraId,
            triggers: [trigger],
            cooldownSec: finalCooldown,
            label: label.trim() || undefined,
            actions: actions.length ? actions : undefined
          })
          if (cmdRes && (cmdRes as any).ok === false) {
            throw new Error((cmdRes as any).error || t('monitoring.startFailed'))
          }
        }
      }

      const targetCam = cameras.find((c) => c.id === cameraId)
      const cleanLabel = label.trim() || initialMonitor?.label
      await onSave({
        id: initialMonitor?.id,
        cooldownSec: finalCooldown,
        label: cleanLabel ? (initialMonitor?.isAutomation && !cleanLabel.startsWith('⚡') ? `⚡ ${cleanLabel}` : cleanLabel) : undefined,
        cameraId,
        cameraName: targetCam?.name || initialMonitor?.cameraName || cameraId,
        triggers: [trigger]
      })
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <>
      <style>{`
        /* Two-col camera/name fields on wide-enough cards */
        .mv-mgrid-2 {
          display: grid;
          grid-template-columns: minmax(0, 1fr);
          gap: 1.25rem;
          width: 100%;
        }
        .mv-mgrid-2 > div {
          min-width: 0;
          max-width: 100%;
        }
        /* Footer actions: stack on narrow cards, row on wide cards */
        .mv-mmodal-actions {
          display: flex;
          flex-direction: column-reverse;
          align-items: stretch;
          gap: 0.75rem;
          width: 100%;
        }
        .mv-mmodal-actions > button {
          width: 100%;
          justify-content: center;
        }
        @media (min-width: 640px) {
          .mv-mgrid-2 {
            grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
          }
          .mv-mmodal-actions {
            flex-direction: row;
            align-items: center;
            justify-content: flex-end;
          }
          .mv-mmodal-actions > button {
            width: auto;
          }
        }
      `}</style>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="vision-edit-monitor-title"
        className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6 bg-black/75 backdrop-blur-sm animate-fadeIn overflow-y-auto"
        onMouseDown={(e) => {
          isBackdropMouseDown.current = e.target === e.currentTarget
        }}
        onClick={(e) => {
          if (e.target === e.currentTarget && isBackdropMouseDown.current) {
            onClose()
          }
          isBackdropMouseDown.current = false
        }}
      >
        <div
          className="w-full max-w-xl bg-card border border-border/50 rounded-2xl shadow-2xl flex flex-col max-h-[min(88dvh,720px)] overflow-hidden my-auto"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between px-6 py-4 border-b border-border/40 bg-sidebar shrink-0">
            <h2 id="vision-edit-monitor-title" className="text-sm font-bold text-text flex items-center gap-2.5">
              <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse shrink-0" />
              <span className="truncate">{initialMonitor ? t('monitoring.editTitle') : t('nav.newMonitor')}</span>
            </h2>
            <button
              type="button"
              onClick={onClose}
              className="text-text-muted hover:text-text rounded-lg p-1.5 hover:bg-input/60 transition-colors shrink-0"
              aria-label={t('common.close')}
            >
              <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>

          <form onSubmit={handleSubmit} className="px-5 py-6 sm:px-8 space-y-6 overflow-y-auto overflow-x-hidden custom-scrollbar flex-1 w-full max-w-full">
            {error ? (
              <div className="p-3 text-xs text-red-600 dark:text-red-400 bg-red-500/10 border border-red-500/30 rounded-xl font-medium">
                {error}
              </div>
            ) : null}

            <div className="mv-mgrid-2">
              <div>
                <label className="block text-xs font-semibold text-text-muted mb-1.5">
                  {t('monitoring.camera')}
                </label>
                <select
                  value={cameraId}
                  onChange={(e) => setCameraId(e.target.value)}
                  className="w-full max-w-full truncate bg-input border border-border rounded-xl px-3 py-2 text-sm text-text focus:outline-none focus:border-emerald-500 font-medium"
                >
                  {cameraId && !cameras.some((c) => c.id === cameraId) && (
                    <option key={cameraId} value={cameraId}>
                      {formatCameraName(initialMonitor?.cameraName || cameraId, 'webcam', t)} ({t('monitoring.cameraOfMonitor')})
                    </option>
                  )}
                  {cameras.map((cam) => (
                    <option key={cam.id} value={cam.id}>
                      {formatCameraName(cam.name, cam.source, t)} ({cam.source === 'webcam' ? t('cameras.optWebcam') : t('cameras.optIp')})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-semibold text-text-muted mb-1.5">
                  {t('cameras.addModal.nameLabel')} <span className="font-normal text-text-muted/60">{t('monitoring.nameOptional')}</span>
                </label>
                <input
                  type="text"
                  placeholder={t('monitoring.namePlaceholder')}
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  className="w-full bg-input border border-border rounded-xl px-3 py-2 text-sm text-text placeholder-text-muted/60 focus:outline-none focus:border-emerald-500"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-text-muted mb-1.5">
                {t('monitoring.triggerLabel')}
              </label>
              <select
                value={triggerType}
                onChange={(e) => setTriggerType(e.target.value)}
                className="w-full bg-input border border-border rounded-xl px-3 py-2 text-sm text-text focus:outline-none focus:border-emerald-500 font-medium"
              >
                {TRIGGER_TYPES.map((item) => (
                  <option key={item.value} value={item.value}>
                    {t(item.labelKey)}
                  </option>
                ))}
              </select>
            </div>

            {triggerType === 'motion' && (
              <div>
                <label className="block text-xs font-semibold text-text-muted mb-1.5">
                  {t('monitoring.sensitivityLabel')}
                </label>
                <select
                  value={sensitivity}
                  onChange={(e) => setSensitivity(e.target.value)}
                  className="w-full bg-input border border-border rounded-xl px-3 py-2 text-sm text-text focus:outline-none focus:border-emerald-500"
                >
                  {SENSITIVITY_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {t(opt.labelKey)}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {triggerType === 'object' && (
              <div className="space-y-4 bg-input/40 p-4 rounded-xl border border-border/60">
                <div>
                  <label className="block text-xs font-semibold text-text-muted mb-1.5">
                    {t('monitoring.objectLabel')}
                  </label>
                  <select
                    value={objectClass}
                    onChange={(e) => setObjectClass(e.target.value)}
                    className="w-full bg-input border border-border rounded-xl px-3 py-2 text-sm text-text focus:outline-none focus:border-emerald-500 font-medium"
                  >
                    {inanimateObjectOptions(t).map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-text-muted mb-1.5">
                    {t('monitoring.condition')}
                  </label>
                  <select
                    value={objectPresent ? 'true' : 'false'}
                    onChange={(e) => setObjectPresent(e.target.value === 'true')}
                    className="w-full bg-input border border-border rounded-xl px-3 py-2 text-sm text-text focus:outline-none focus:border-emerald-500"
                  >
                    <option value="true">{t('monitoring.detectPresent')}</option>
                    <option value="false">{t('monitoring.detectAbsent')}</option>
                  </select>
                </div>
              </div>
            )}

            {triggerType === 'person' && (
              <div className="space-y-4 bg-input/40 p-4 rounded-xl border border-border/60">
                <div className="text-xs text-text-muted flex items-center gap-2">
                  <span className="w-2 h-2 rounded-full bg-emerald-500" />
                  <span>{t('monitoring.personHint')}</span>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-text-muted mb-1.5">
                    {t('monitoring.condition')}
                  </label>
                  <select
                    value={objectPresent ? 'true' : 'false'}
                    onChange={(e) => setObjectPresent(e.target.value === 'true')}
                    className="w-full bg-input border border-border rounded-xl px-3 py-2 text-sm text-text focus:outline-none focus:border-emerald-500"
                  >
                    <option value="true">{t('monitoring.personPresent')}</option>
                    <option value="false">{t('monitoring.personAbsent')}</option>
                  </select>
                </div>
              </div>
            )}

            {triggerType === 'animal' && (
              <div className="space-y-4 bg-input/40 p-4 rounded-xl border border-border/60">
                <div>
                  <label className="block text-xs font-semibold text-text-muted mb-1.5">
                    {t('monitoring.animalLabel')}
                  </label>
                  <select
                    value={animalClass}
                    onChange={(e) => setAnimalClass(e.target.value)}
                    className="w-full bg-input border border-border rounded-xl px-3 py-2 text-sm text-text focus:outline-none focus:border-emerald-500 font-medium"
                  >
                    {animalObjectOptions(t).map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-text-muted mb-1.5">
                    {t('monitoring.condition')}
                  </label>
                  <select
                    value={objectPresent ? 'true' : 'false'}
                    onChange={(e) => setObjectPresent(e.target.value === 'true')}
                    className="w-full bg-input border border-border rounded-xl px-3 py-2 text-sm text-text focus:outline-none focus:border-emerald-500"
                  >
                    <option value="true">{t('monitoring.animalPresent')}</option>
                    <option value="false">{t('monitoring.animalAbsent')}</option>
                  </select>
                </div>
              </div>
            )}

            {(triggerType === 'presence' || triggerType === 'absence') && (
              <div className="space-y-4 bg-input/40 p-4 rounded-xl border border-border/60">
                <div>
                  <label className="block text-xs font-semibold text-text-muted mb-1.5">
                    {t('monitoring.targetLabel')}
                  </label>
                  <select
                    value={presenceTargetClass}
                    onChange={(e) => setPresenceTargetClass(e.target.value)}
                    className="w-full bg-input border border-border rounded-xl px-3 py-2 text-sm text-text focus:outline-none focus:border-emerald-500 font-medium"
                  >
                    {allObjectOptions(t).map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-text-muted mb-1.5">
                    {t('monitoring.eventLabel')}
                  </label>
                  <select
                    value={presenceEvent}
                    onChange={(e) => setPresenceEvent(e.target.value)}
                    className="w-full bg-input border border-border rounded-xl px-3 py-2 text-sm text-text focus:outline-none focus:border-emerald-500"
                  >
                    <option value="entered">{t('monitoring.eventEntered')}</option>
                    <option value="stayed">{t('monitoring.eventStayed')}</option>
                    <option value="left">{t('monitoring.eventLeft')}</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-text-muted mb-1.5">
                    {t('monitoring.windowLabel')}
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={3600}
                    value={windowSec}
                    onChange={(e) => setWindowSec(Number(e.target.value) || 10)}
                    className="w-full bg-input border border-border rounded-xl px-3 py-2 text-sm text-text focus:outline-none focus:border-emerald-500"
                  />
                </div>
              </div>
            )}

            <div className="w-full max-w-full">
              <label className="block text-xs font-semibold text-text mb-1.5">
                {t('monitoring.cooldownLabel')}
              </label>
              <div className="flex items-center gap-2 max-w-full flex-wrap sm:flex-nowrap">
                <input
                  type="number"
                  min={1}
                  max={86400}
                  value={cooldownSec || ''}
                  onChange={(e) => {
                    const val = parseInt(e.target.value, 10)
                    setCooldownSec(isNaN(val) ? 0 : Math.max(0, val))
                  }}
                  onBlur={() => {
                    if (!cooldownSec || cooldownSec < 1) {
                      setCooldownSec(60)
                    }
                  }}
                  className="flex-1 min-w-[90px] bg-input border border-border/40 rounded-xl px-4 py-2 text-sm text-text font-medium outline-none focus:border-accent transition-colors [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                />
                <div className="flex items-center gap-1.5 shrink-0">
                  {COOLDOWN_PRESETS.map((preset) => {
                    const isSelected = cooldownSec === preset.seconds
                    return (
                      <button
                        key={preset.seconds}
                        type="button"
                        onClick={() => setCooldownSec(preset.seconds)}
                        className={`px-3 py-2 rounded-xl text-xs transition-all cursor-pointer shrink-0 ${isSelected
                          ? 'bg-accent text-white font-bold shadow-sm'
                          : 'bg-input/60 hover:bg-input border border-border/40 text-text-muted hover:text-text font-medium'
                          }`}
                      >
                        {preset.label}
                      </button>
                    )
                  })}
                </div>
              </div>
            </div>

            <div className="mv-mmodal-actions pt-4 border-t border-border/70 shrink-0">
              <button
                type="button"
                onClick={onClose}
                className="text-xs font-medium text-text-muted hover:text-text bg-input hover:bg-input/80 px-4 py-2 rounded-xl transition-all"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white px-5 py-2 rounded-xl transition-all shadow-md active:scale-95 disabled:opacity-60 flex items-center justify-center gap-2"
              >
                {submitting ? (
                  <>
                    <svg className="w-3.5 h-3.5 animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                      <circle cx="12" cy="12" r="10" strokeOpacity="0.25" />
                      <path d="M12 2a10 10 0 0 1 10 10" />
                    </svg>
                    {t('monitoring.saving')}
                  </>
                ) : (
                  t('monitoring.saveMonitor')
                )}
              </button>
            </div>
          </form>
        </div>
      </div>
    </>
  )
}

// ---------------------------------------------------------------------------
// Main Dashboard Page
// ---------------------------------------------------------------------------

export default function VisionPage({ isActive: propIsActive = true }: { isActive?: boolean }): JSX.Element {
  const isActive = useExtensionVisibility(propIsActive, EXT_ID)
  const { t, locale } = useI18n()
  const [cameras, setCameras] = useState<CameraInfo[]>(() => {
    try {
      const saved = typeof localStorage !== 'undefined' ? localStorage.getItem(`${EXT_ID}:cameras`) : null
      return saved ? applyCameraNameAliases(JSON.parse(saved)) : []
    } catch {
      return []
    }
  })
  const [availableWebcams, setAvailableWebcams] = useState<CameraInfo[]>([])
  const [monitors, setMonitors] = useState<MonitorInfo[]>(() => {
    try {
      const saved = typeof localStorage !== 'undefined' ? localStorage.getItem(`${EXT_ID}:monitors`) : null
      return saved ? JSON.parse(saved) : []
    } catch {
      return []
    }
  })
  const [alerts, setAlerts] = useState<Alert[]>([])
  const [snapshots, setSnapshots] = useState<Snapshot[]>([])
  const [alertsPage, setAlertsPage] = useState(1)
  const [galleryPage, setGalleryPage] = useState(1)
  const ITEMS_PER_PAGE = 8
  const [config, setConfig] = useState<VisionConfig>(() => {
    try {
      const saved = typeof localStorage !== 'undefined' ? localStorage.getItem(`${EXT_ID}:config`) : null
      return saved ? JSON.parse(saved) : {}
    } catch {
      return {}
    }
  })
  const [detections, setDetections] = useState<Record<string, Detection[]>>({})

  // Smoothing temporal (anti-pisca): o YOLO é instável entre frames — um
  // objeto perto do threshold pode sumir num frame e voltar no seguinte.
  // Mantemos a última detecção por um curto intervalo (HOLD_MS) antes de
  // apagá-la, então um frame vazio não faz o box piscar. Dois produtores
  // (pump da página + monitor via vision_detections) escrevem aqui; o hold
  // estabiliza ambos. Sem tracking real (Ids), é a forma barata e estável de
  // suavizar boxes independentes.
  // HOLD_MS DEVE ser MAIOR que o intervalo do ticker do monitor (~1000ms):
  // o ticker emite a cada ~1s e frames vazios intercalados (objeto borderline
  // de confiança) chegariam com now - prevTs >= HOLD_MS e LIMPARIAM os boxes
  // antes do próximo frame com detecção — fazendo os quadrados sumirem.
  const HOLD_MS = 1500
  const detLastTs = useRef<Record<string, number>>({})
  const detHoldRef = useRef<Record<string, Detection[]>>({})
  // DIAG: throttle de logs de applyDetections (máx 1 por 2s por câmera)
  const applyDetections = useCallback((cameraId: string, boxes: Detection[]) => {
    const now = Date.now()
    const prevTs = detLastTs.current[cameraId] || 0
    if (boxes.length > 0) {
      // Resultado novo (não vazio): atualiza imediatamente e rearma o hold.
      detHoldRef.current[cameraId] = [...boxes]
      detLastTs.current[cameraId] = now
      setDetections((prev) => ({ ...prev, [cameraId]: [...boxes] }))
    } else if (now - prevTs < HOLD_MS) {
      // Frame vazio dentro do hold: mantém a última detecção visível.
      const held = detHoldRef.current[cameraId]
      if (held && held.length > 0) {
        setDetections((prev) => ({ ...prev, [cameraId]: [...held] }))
      }
    } else {
      // Fora do hold: apaga.
      detHoldRef.current[cameraId] = []
      setDetections((prev) => ({ ...prev, [cameraId]: [] }))
    }
  }, [])

  const handleDetections = applyDetections
  const [activeTab, setActiveTab] = useState<'cameras' | 'alerts' | 'gallery' | 'settings'>('cameras')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [refreshKey, setRefreshKey] = useState(0)
  const [isModalOpen, setIsModalOpen] = useState(false)
  const [addCameraInitialTab, setAddCameraInitialTab] = useState<'webcam' | 'ip'>('webcam')
  const [isMonitorModalOpen, setIsMonitorModalOpen] = useState(false)
  const [editingMonitor, setEditingMonitor] = useState<MonitorInfo | null>(null)
  const [expandedCamera, setExpandedCamera] = useState<CameraInfo | null>(null)
  const [expandedPrint, setExpandedPrint] = useState<Snapshot | null>(null)
  const [expandedAlert, setExpandedAlert] = useState<Alert | null>(null)
  const [contextMenu, setContextMenu] = useState<{
    x: number
    y: number
    target:
    | { type: 'snapshot'; snap: Snapshot; imgSrc: string }
    | { type: 'alert'; alert: Alert; imgSrc: string }
    | { type: 'camera'; camera: CameraInfo }
  } | null>(null)
  const [copyToast, setCopyToast] = useState<string | null>(null)
  const [confirmClearPrints, setConfirmClearPrints] = useState(false)
  const [confirmClearAlerts, setConfirmClearAlerts] = useState(false)
  const [editingZoneCameraId, setEditingZoneCameraId] = useState<string | null>(null)
  const [editingTarget, setEditingTarget] = useState<EditingCameraTarget | null>(null)
  // Cameras being watched after "Limpar Cache e Conexões": the reload icon
  // spins until the next poll reports the camera online again.
  const [reconnectingCameraIds, setReconnectingCameraIds] = useState<Set<string>>(() => new Set())
  const isWindowMaximized = useWindowMaximized()
  const [ptzCamera, setPtzCamera] = useState<CameraInfo | null>(null)
  const [ptzInitialPos, setPtzInitialPos] = useState<{ x: number; y: number; compact?: boolean } | undefined>(undefined)

  // Responsividade do controle PTZ:
  // Quando a janela mudar de tamanho (redimensionar, maximizar, restaurar para modo janela):
  // se o controle estiver aberto, recalcula automaticamente a posição centralizada.
  useEffect(() => {
    if (!ptzCamera) return

    let animId: number
    const updatePosition = () => {
      cancelAnimationFrame(animId)
      animId = requestAnimationFrame(() => {
        const isExp = Boolean(expandedCamera && expandedCamera.id === ptzCamera.id)
        const nextPos = getPtzDefaultPosition(ptzCamera.id, isExp)
        setPtzInitialPos(nextPos)
      })
    }

    // Atualiza imediatamente e com pequeno atraso para aguardar reflow do grid
    updatePosition()
    const timer = setTimeout(updatePosition, 100)

    window.addEventListener('resize', updatePosition)
    return () => {
      clearTimeout(timer)
      cancelAnimationFrame(animId)
      window.removeEventListener('resize', updatePosition)
    }
  }, [ptzCamera, expandedCamera, isWindowMaximized])

  const handleTogglePtz = useCallback((cam: CameraInfo) => {
    setPtzCamera((prev) => {
      if (prev?.id === cam.id) {
        return null
      }
      const isExp = Boolean(expandedCamera && expandedCamera.id === cam.id)
      const pos = getPtzDefaultPosition(cam.id, isExp)
      setPtzInitialPos(pos)
      void command('control_ptz', { cameraId: cam.id, action: 'warmup' }).catch(() => { })
      return cam
    })
  }, [expandedCamera])

  // Fecha o controle PTZ se mudar de aba interna (alerts, gallery, settings)
  // ou se o usuário mudar de aba externa no MomAI (isActive = false).
  // Ao retornar para a aba momai vision, o controle continuará fechado.
  useEffect(() => {
    if (!isActive || activeTab !== 'cameras') {
      setPtzCamera(null)
    }
  }, [isActive, activeTab])

  useEffect(() => {
    const handleVisibility = () => {
      if (document.hidden) {
        setPtzCamera(null)
      }
    }
    document.addEventListener('visibilitychange', handleVisibility)
    return () => document.removeEventListener('visibilitychange', handleVisibility)
  }, [])

  const handleCameraContextMenu = useCallback((e: React.MouseEvent, camera: CameraInfo) => {
    e.preventDefault()
    e.stopPropagation()
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      target: { type: 'camera', camera }
    })
  }, [])

  const handleSnapshotContextMenu = useCallback((e: React.MouseEvent, snap: Snapshot) => {
    e.preventDefault()
    e.stopPropagation()
    const imgSrc =
      snap.imageDataUri ||
      `${window.api?.getApiBaseUrl?.() || ''}${sdk.media.url(EXT_ID, `snapshots/${snap.id}.jpg`)}`
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      target: { type: 'snapshot', snap, imgSrc }
    })
  }, [])

  const handleAlertContextMenu = useCallback((e: React.MouseEvent, alert: Alert) => {
    e.preventDefault()
    e.stopPropagation()
    const imgSrc =
      alert.imageDataUri ||
      (alert.snapshotId
        ? `${window.api?.getApiBaseUrl?.() || ''}${sdk.media.url(EXT_ID, `snapshots/${alert.snapshotId}.jpg`)}`
        : '')
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      target: { type: 'alert', alert, imgSrc }
    })
  }, [])

  const handleCopyImage = useCallback(async (imgSrc: string) => {
    setContextMenu(null)
    if (!imgSrc) {
      setCopyToast(t('page.noImageToCopy'))
      setTimeout(() => setCopyToast(null), 2500)
      return
    }
    const ok = await copyImageToClipboard(imgSrc)
    if (ok) {
      setCopyToast(t('page.imageCopied'))
    } else {
      setCopyToast(t('page.copyFailed'))
    }
    setTimeout(() => setCopyToast(null), 2500)
  }, [])

  const showCopyToast = useCallback((message: string) => {
    setCopyToast(message)
    setTimeout(() => setCopyToast(null), 2500)
  }, [])

  const resolveCameraUrl = useCallback((camera: CameraInfo): string => {
    if (camera.source === 'ip' || camera.id.startsWith('ip:')) {
      return camera.id.startsWith('ip:') ? camera.id.slice('ip:'.length) : camera.id
    }
    return camera.id
  }, [])

  const handleCopyCameraUrl = useCallback(async (camera: CameraInfo) => {
    setContextMenu(null)
    const url = resolveCameraUrl(camera)
    if (!url) {
      showCopyToast(t('page.noUrlToCopy'))
      return
    }
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url)
        showCopyToast(t('page.urlCopied'))
      } else {
        showCopyToast(t('page.copyFailed'))
      }
    } catch {
      showCopyToast(t('page.copyFailed'))
    }
  }, [resolveCameraUrl, showCopyToast])

  const findCameraMonitors = useCallback((camera: CameraInfo, list: MonitorInfo[]) => {
    return list.filter(
      (m) =>
        m.cameraId === camera.id ||
        m.cameraName === camera.name ||
        m.cameraName === camera.id ||
        m.cameraId === camera.name
    )
  }, [])

  const handleEditCamera = useCallback(async (camera: CameraInfo) => {
    setContextMenu(null)
    if (camera.source === 'ip' || camera.id.startsWith('ip:')) {
      try {
        const configRes = await command<{ config: { ipCameras?: Array<{ id: string; name: string; url: string; transport?: 'tcp' | 'udp'; previewWidth?: number; codec?: RtspCodec; economyMode?: boolean }> } }>(
          'configure',
          {}
        )
        const entry = (configRes.config?.ipCameras || []).find((c) => c.id === camera.id)
        const url = entry?.url || resolveCameraUrl(camera)
        setEditingTarget({
          id: camera.id,
          name: entry?.name || camera.name,
          source: 'ip',
          url,
          transport: entry?.transport === 'tcp' ? 'tcp' : 'udp',
          previewWidth: resolvePreviewWidth(entry?.previewWidth),
          codec: resolveRtspCodec(entry?.codec),
          economyMode: resolveEconomyMode(entry?.economyMode)
        })
      } catch {
        setEditingTarget({
          id: camera.id,
          name: camera.name,
          source: 'ip',
          url: resolveCameraUrl(camera),
          transport: 'tcp',
          previewWidth: PREVIEW_WIDTH_DEFAULT,
          codec: RTSP_CODEC_DEFAULT
        })
      }
    } else {
      setEditingTarget({
        id: camera.id,
        name: camera.name,
        source: 'webcam',
        url: camera.id,
        transport: 'udp',
        previewWidth: PREVIEW_WIDTH_DEFAULT
      })
    }
  }, [resolveCameraUrl])

  // "Limpar Cache e Conexões" finished: leave the modal (and the expanded
  // view, when that is where the user came from) so the grid shows the card
  // reconnecting, then stop the reload spinner once the poll brings the
  // camera back online.
  const handleCameraCacheCleared = useCallback((cameraId: string) => {
    setEditingTarget(null)
    setExpandedCamera(null)
    setReconnectingCameraIds((prev) => {
      const next = new Set(prev)
      next.add(cameraId)
      return next
    })
    setCameras((prev) => prev.map((c) => (c.id === cameraId ? { ...c, online: false } : c)))
  }, [])

  useEffect(() => {
    setReconnectingCameraIds((prev) => {
      if (prev.size === 0) return prev
      let changed = false
      const next = new Set(prev)
      for (const id of prev) {
        if (cameras.find((c) => c.id === id)?.online) {
          next.delete(id)
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [cameras])

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setContextMenu(null)
    }
    if (contextMenu) {
      window.addEventListener('keydown', handleKeyDown)
    }
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [contextMenu])

  const fetchActiveAutomationTriggers = useCallback(async (): Promise<any[]> => {
    const base =
      (window as any).api?.getApiBaseUrl?.() ||
      (window.parent as any)?.api?.getApiBaseUrl?.()
    if (!base) return []

    try {
      const cleanBase = base.endsWith('/') ? base.slice(0, -1) : base
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 600)
      const res = await fetch(`${cleanBase}/automations/active-triggers?provider=vision&include_disabled=true`, {
        signal: ctrl.signal
      }).finally(() => clearTimeout(timer))
      if (res.ok) {
        const data = await res.json()
        if (Array.isArray(data)) return data
      }
    } catch { }
    return []
  }, [])

  // Silent poll — only updates camera/monitor data, no card reset or animation.
  // Guarda de reentrância (M6): o poll dispara 4 comandos e roda no interval de
  // Timestamp da última alteração de seleção feita pelo usuário na tela.
  // Evita que um list_cameras que já estava em trânsito no backend com o
  // selectedCameras antigo reverta a exclusão ou adição do card.
  const lastSelectionChangeAtRef = useRef(0)
  const pollInFlightRef = useRef(false)
  const poll = useCallback(async () => {
    if (pollInFlightRef.current) return
    pollInFlightRef.current = true
    try {
      const [camRes, statusRes, alertsRes, activeTriggersRes] = await Promise.all([
        command<{ cameras: CameraInfo[]; availableWebcams?: CameraInfo[]; selectedCameras?: string[] | null }>('list_cameras', { includeDiscovered: true }),
        command<{ monitors: MonitorInfo[]; detectionZones?: Record<string, Point[]>; showBoxes?: Record<string, boolean>; showZones?: Record<string, boolean>; pausedCameras?: string[] }>('get_status'),
        command<{ alerts: Alert[] }>('list_alerts').catch(() => null),
        fetchActiveAutomationTriggers()
      ])
      if (statusRes?.detectionZones) {
        setConfig((prev) => {
          const currentStr = JSON.stringify(prev.detectionZones || {})
          const newStr = JSON.stringify(statusRes.detectionZones || {})
          if (currentStr === newStr) return prev
          const next = { ...prev, detectionZones: statusRes.detectionZones }
          try {
            if (typeof localStorage !== 'undefined') {
              localStorage.setItem(`${EXT_ID}:config`, JSON.stringify(next))
            }
          } catch { }
          return next
        })
      }
      if (statusRes?.showBoxes) {
        setConfig((prev) => {
          const currentStr = JSON.stringify(prev.showBoxes || {})
          const newStr = JSON.stringify(statusRes.showBoxes || {})
          if (currentStr === newStr) return prev
          const next = { ...prev, showBoxes: statusRes.showBoxes }
          try {
            if (typeof localStorage !== 'undefined') {
              localStorage.setItem(`${EXT_ID}:config`, JSON.stringify(next))
            }
          } catch { }
          return next
        })
      }
      if (statusRes?.showZones) {
        setConfig((prev) => {
          const currentStr = JSON.stringify(prev.showZones || {})
          const newStr = JSON.stringify(statusRes.showZones || {})
          if (currentStr === newStr) return prev
          const next = { ...prev, showZones: statusRes.showZones }
          try {
            if (typeof localStorage !== 'undefined') {
              localStorage.setItem(`${EXT_ID}:config`, JSON.stringify(next))
            }
          } catch { }
          return next
        })
      }
      if (Array.isArray(statusRes?.pausedCameras)) {
        setConfig((prev) => {
          const currentStr = JSON.stringify(prev.pausedCameras || [])
          const newStr = JSON.stringify(statusRes.pausedCameras || [])
          if (currentStr === newStr) return prev
          const next = { ...prev, pausedCameras: statusRes.pausedCameras }
          try {
            if (typeof localStorage !== 'undefined') {
              localStorage.setItem(`${EXT_ID}:config`, JSON.stringify(next))
            }
          } catch { }
          return next
        })
      }
      const fetchedCams: CameraInfo[] = applyCameraNameAliases(camRes?.cameras || cameras)
      if (Date.now() - lastSelectionChangeAtRef.current > 3000) {
        if (Array.isArray(camRes?.availableWebcams)) {
          setAvailableWebcams(applyCameraNameAliases(camRes.availableWebcams))
        }
        setCameras((prev) => mergeCameraList(prev, fetchedCams))
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(`${EXT_ID}:cameras`, JSON.stringify(fetchedCams))
        }
      }

      let combinedMonitors: MonitorInfo[] = statusRes.monitors || []
      if (Array.isArray(activeTriggersRes) && activeTriggersRes.length > 0) {
        const autoMons: MonitorInfo[] = activeTriggersRes.map((auto: any) => {
          const trig = auto.trigger || {}
          const trigParams = trig.params || trig.config || {}
          const camCond = (auto.global_conditions || []).find((c: any) => c.field?.toLowerCase().includes('camera'))
          const rawCam = trigParams.camera || trigParams.cameraName || trig.trigger_config?.camera || trig.camera || camCond?.value || ''
          const cam = rawCam
            ? fetchedCams.find(
              (c) =>
                c.id === rawCam ||
                c.name === rawCam ||
                (rawCam.length >= 3 &&
                  (c.id.toLowerCase().includes(rawCam.toLowerCase()) ||
                    c.name.toLowerCase().includes(rawCam.toLowerCase())))
            )
            : null
          const camId = cam ? cam.id : (rawCam || fetchedCams[0]?.id || 'webcam:0')
          const camName = cam ? cam.name : (rawCam || camId)
          const labelName = auto.automationName || t('monitoring.hubFallback')

          // Parse trigger type from automation params for the modal
          const rawType = String(trigParams.triggeredBy || trig.id || trig.type || '').toLowerCase()
          const parsedClassName = trigParams.className || ''
          let parsedTriggerType = 'motion'
          if (rawType === 'object' || rawType.includes('object')) {
            if (parsedClassName === 'person') parsedTriggerType = 'person'
            else if (ANIMAL_KEYS.includes(parsedClassName)) parsedTriggerType = 'animal'
            else parsedTriggerType = 'object'
          } else if (rawType === 'presence' || rawType.includes('presence')) {
            parsedTriggerType = 'presence'
          } else if (rawType === 'absence' || rawType.includes('absence')) {
            parsedTriggerType = 'absence'
          } else {
            parsedTriggerType = 'motion'
          }

          // Extract cooldown from policy
          const policy = auto.policy && typeof auto.policy === 'object' ? auto.policy : {}
          const cooldownFromPolicy = policy.cooldownSeconds !== undefined && policy.cooldownSeconds !== null
            ? Number(policy.cooldownSeconds)
            : policy.cooldownMinutes !== undefined && policy.cooldownMinutes !== null
              ? Number(policy.cooldownMinutes) * 60
              : 300

          const automationWorkflow: AutomationWorkflowSnapshot = {
            id: auto.automationId,
            name: auto.automationName || labelName,
            description: auto.description || '',
            enabled: Boolean(auto.enabled),
            trigger: trig,
            triggers: Array.isArray(auto.triggers) ? auto.triggers : [],
            triggerMode: auto.triggerMode || 'any',
            globalConditions: Array.isArray(auto.global_conditions) ? auto.global_conditions : [],
            conditions: Array.isArray(auto.conditions) ? auto.conditions : undefined,
            global_conditions: Array.isArray(auto.global_conditions) ? auto.global_conditions : undefined,
            policy: Object.keys(policy).length > 0 ? policy : undefined,
            steps: Array.isArray(auto.actions) ? auto.actions : [],
            actions: Array.isArray(auto.actions) ? auto.actions : undefined
          }
          return {
            id: `auto-${auto.automationId}`,
            cameraId: camId,
            cameraName: camName,
            triggers: [{
              type: parsedTriggerType,
              className: parsedClassName || undefined,
              sensitivity: trigParams.sensitivity || undefined,
              present: trigParams.present !== undefined ? trigParams.present : undefined,
              event: trigParams.event || undefined,
              windowSec: trigParams.windowSec || undefined
            }],
            cooldownSec: cooldownFromPolicy,
            label: `⚡ ${labelName}`,
            createdAt: Date.now(),
            paused: !auto.enabled,
            isAutomation: true,
            actions: auto.actions || [],
            automationWorkflow
          }
        })
        const autoMonsMap = new Map<string, MonitorInfo>()
        for (const am of autoMons) {
          autoMonsMap.set(am.id, am)
        }
        combinedMonitors = combinedMonitors.map((m) => {
          if (autoMonsMap.has(m.id)) {
            const enriched = autoMonsMap.get(m.id)!
            autoMonsMap.delete(m.id)
            return enriched
          }
          return m
        })
        for (const am of autoMonsMap.values()) {
          combinedMonitors.push(am)
        }
      }

      setMonitors(combinedMonitors)
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(`${EXT_ID}:monitors`, JSON.stringify(combinedMonitors))
      }
      if (Array.isArray(alertsRes?.alerts)) {
        // Merge, nunca substituição: alertas recém-chegados via SSE que ainda
        // não foram persistidos pelo backend não podem sumir da tela.
        setAlerts((prev) => mergeAlerts(prev, alertsRes.alerts as Alert[]))
      }
      if (camRes.selectedCameras !== undefined) {
        const sel = camRes.selectedCameras ?? []
        // Só aceita o selectedCameras do backend se não houver mutação recente pendente
        if (Date.now() - lastSelectionChangeAtRef.current > 3000) {
          setConfig((prev) => {
            const next = { ...prev, selectedCameras: sel }
            if (typeof localStorage !== 'undefined') {
              localStorage.setItem(`${EXT_ID}:config`, JSON.stringify(next))
            }
            return next
          })
        }
      }
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      pollInFlightRef.current = false
    }
  }, [])

  // Manual refresh — resets cards, triggers animation, re-syncs streams
  const refresh = useCallback(async () => {
    setIsRefreshing(true)
    setRefreshKey((k) => k + 1)
    await poll()
    setTimeout(() => setIsRefreshing(false), 500)
  }, [poll])

  const refreshGallery = useCallback(async () => {
    try {
      const res = await command<{ snapshots: Snapshot[] }>('list_snapshots', { limit: 60 })
      setSnapshots(res.snapshots || [])
    } catch { }
  }, [])

  const handleDeletePrint = useCallback(
    async (snapshotId: string) => {
      setBusy(true)
      try {
        await command('delete_snapshot', { snapshotId })
        if (expandedPrint?.id === snapshotId) {
          setExpandedPrint(null)
        }
        await refreshGallery()
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setBusy(false)
      }
    },
    [expandedPrint, refreshGallery]
  )

  const handleClearAllPrints = useCallback(async () => {
    if (snapshots.length === 0) return
    setConfirmClearPrints(false)
    setBusy(true)
    try {
      await command('clear_snapshots', {})
      setExpandedPrint(null)
      await refreshGallery()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }, [snapshots.length, refreshGallery])

  const handleClearAlerts = useCallback(async () => {
    if (alerts.length === 0) return
    setConfirmClearAlerts(false)
    setBusy(true)
    try {
      await command('clear_alerts', {})
      setAlerts([])
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }, [alerts.length])

  const handleDeleteAlert = useCallback(
    async (alert: Alert) => {
      const key = alertKey(alert)
      setAlerts((prev) => prev.filter((a) => alertKey(a) !== key))
      try {
        await command('delete_alert', { alertId: key, ts: alert.ts, cameraId: alert.cameraId })
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      }
    },
    []
  )

  const handleSharePrint = useCallback(
    async (snap: Snapshot) => {
      const ok = await sharePrint(snap, t, locale)
      if (!ok) {
        showCopyToast(t('page.copyFailed'))
      }
    },
    [t, locale, showCopyToast]
  )

  const handleShareAlert = useCallback(
    async (alert: Alert) => {
      const ok = await shareAlert(alert, t, locale)
      if (!ok) {
        showCopyToast(t('page.copyFailed'))
      }
    },
    [t, locale, showCopyToast]
  )

  const handleDeleteFromContextMenu = useCallback(
    async (target: { type: 'snapshot'; snap: Snapshot; imgSrc: string } | { type: 'alert'; alert: Alert; imgSrc: string }) => {
      setContextMenu(null)
      if (target.type === 'snapshot') {
        if (expandedPrint?.id === target.snap.id) {
          setExpandedPrint(null)
        }
        await handleDeletePrint(target.snap.id)
      } else {
        if (expandedAlert && alertKey(expandedAlert) === alertKey(target.alert)) {
          setExpandedAlert(null)
        }
        await handleDeleteAlert(target.alert)
      }
    },
    [expandedPrint, expandedAlert, handleDeletePrint, handleDeleteAlert]
  )

  useEffect(() => {
    const handleCloseModals = () => {
      setIsModalOpen(false)
      setEditingTarget(null)
      const pendingExpand =
        typeof localStorage !== 'undefined' ? localStorage.getItem(`${EXT_ID}:auto-expand`) : null
      if (!pendingExpand) {
        setExpandedCamera(null)
      }
      setIsMonitorModalOpen(false)
      setExpandedAlert(null)
      setExpandedPrint(null)
    }
    window.addEventListener('momai:close_automation_modal', handleCloseModals)
    return () => {
      window.removeEventListener('momai:close_automation_modal', handleCloseModals)
    }
  }, [])

  useEffect(() => {
    if (!isActive) {
      setIsModalOpen(false)
      setEditingTarget(null)
      const pendingExpand =
        typeof localStorage !== 'undefined' ? localStorage.getItem(`${EXT_ID}:auto-expand`) : null
      if (!pendingExpand) {
        setExpandedCamera(null)
      }
      setIsMonitorModalOpen(false)
      setExpandedAlert(null)
      setExpandedPrint(null)
    }
    void poll()
    if (isActive) void refreshGallery()
    const timer = setInterval(() => void poll(), pollIntervalMs(isActive))
    return () => clearInterval(timer)
  }, [poll, refreshGallery, isActive])

  useEffect(() => {
    const unsubAlert = sdk.events.subscribe<Alert>('vision_alert', (alert: Alert) => {
      setAlerts((prev) => mergeAlerts(prev, [alert]))
    })
    const unsubDetections = sdk.events.subscribe<{
      cameraId: string
      detections: Detection[]
    }>('vision_detections', (data: { cameraId: string; detections: Detection[] }) => {
      if (data?.cameraId && Array.isArray(data.detections)) {
        applyDetections(data.cameraId, data.detections)
      }
    })
    const unsubStatus = sdk.events.subscribe('vision_status', () => {
      // Monitor config changed elsewhere (pause/resume/delete via overlay or
      // chat) — refresh the list right away instead of waiting for the poll.
      void poll()
    })
    return () => {
      unsubAlert()
      unsubDetections()
      unsubStatus()
    }
  }, [poll, applyDetections])

  // Returns to the main page (closes expanded camera, modals, and resets tab)
  // when the user clicks the MomAI Vision icon on the lateral sidebar.
  useEffect(() => {
    const handleNavClick = (data?: { extensionId?: string }) => {
      if (data?.extensionId && data.extensionId !== EXT_ID) return
      setExpandedCamera(null)
      setEditingZoneCameraId(null)
      setExpandedPrint(null)
      setExpandedAlert(null)
      setIsModalOpen(false)
      setIsMonitorModalOpen(false)
      setEditingMonitor(null)
      setActiveTab('cameras')
    }

    const unsub = sdk.events.subscribe<{ extensionId?: string }>('extension_nav_click', handleNavClick)

    const handleWindowClick = (e: Event) => {
      const customEv = e as CustomEvent<{ extensionId?: string }>
      handleNavClick(customEv.detail)
    }
    window.addEventListener('momai:extension-nav-click', handleWindowClick)

    return () => {
      unsub()
      window.removeEventListener('momai:extension-nav-click', handleWindowClick)
    }
  }, [])

  const takeSnapshot = useCallback(
    async (cameraId: string) => {
      setBusy(true)
      try {
        await command('capture_snapshot', { cameraId })
        await refreshGallery()
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setBusy(false)
      }
    },
    [refreshGallery]
  )

  const saveSettings = useCallback(
    async (next: Partial<Record<string, unknown>>) => {
      try {
        await command('configure', next)
        setConfig((prev) => ({ ...prev, ...(next as VisionConfig) }))
        void refresh()
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      }
    },
    [refresh]
  )

  const handleToggleEditZone = useCallback((cameraId: string) => {
    setEditingZoneCameraId((prev) => (prev === cameraId ? null : cameraId))
  }, [])

  const handleSaveCameraZone = useCallback(
    async (cameraId: string, points: Point[]) => {
      const current = config.detectionZones || {}
      const updated = { ...current, [cameraId]: points }
      setConfig((prev) => {
        const next = { ...prev, detectionZones: updated }
        try {
          if (typeof localStorage !== 'undefined') {
            localStorage.setItem(`${EXT_ID}:config`, JSON.stringify(next))
          }
        } catch { }
        return next
      })
      setEditingZoneCameraId(null)
      try {
        await command('configure', { detectionZones: updated })
      } catch (err) {
        console.error('[Vision] Failed to save detection zone:', err)
        setError(err instanceof Error ? err.message : String(err))
      }
    },
    [config.detectionZones]
  )

  const handleClearCameraZone = useCallback(
    async (cameraId: string) => {
      const current = { ...(config.detectionZones || {}) }
      delete current[cameraId]
      setConfig((prev) => {
        const next = { ...prev, detectionZones: current }
        try {
          if (typeof localStorage !== 'undefined') {
            localStorage.setItem(`${EXT_ID}:config`, JSON.stringify(next))
          }
        } catch { }
        return next
      })
      setEditingZoneCameraId(null)
      try {
        await command('configure', { detectionZones: current })
      } catch (err) {
        console.error('[Vision] Failed to clear detection zone:', err)
        setError(err instanceof Error ? err.message : String(err))
      }
    },
    [config.detectionZones]
  )

  const toggleCameraSelection = useCallback(
    async (cameraId: string) => {
      lastSelectionChangeAtRef.current = Date.now()
      const targetCam = cameras.find((c) => c.id === cameraId || isSameCameraId(c.id, cameraId))
      const currentSelected = config.selectedCameras ?? []
      const isIpCamera = cameraId.startsWith('ip:') || targetCam?.source === 'ip' || /^(rtsp|https?):\/\//i.test(cameraId.replace(/^ip:/, ''))
      const rawUrl = (targetCam?.url || cameraId).replace(/^ip:/, '')
      const cleanUrl = parseCameraAuth(rawUrl).cleanUrl
      const cleanKey = cleanUrl ? credentialKey(cleanUrl) : ''
      const targetIp = cleanUrl ? extractRtspHost(cleanUrl) : ''

      const isMatch = (idOrUrl: string | undefined): boolean => {
        if (!idOrUrl) return false
        if (idOrUrl === cameraId || isSameCameraId(idOrUrl, cameraId)) return true
        if (targetCam && (idOrUrl === targetCam.id || isSameCameraId(idOrUrl, targetCam.id))) return true
        if (cleanUrl) {
          if (idOrUrl === cleanUrl || idOrUrl === `ip:${cleanUrl}` || idOrUrl.replace(/^ip:/, '') === cleanUrl) return true
          const parsed = parseCameraAuth(idOrUrl.replace(/^ip:/, '')).cleanUrl
          if (parsed === cleanUrl) return true
          if (cleanKey && credentialKey(parsed) === cleanKey) return true
          if (targetIp && (parsed.includes(`://${targetIp}:`) || parsed.includes(`://${targetIp}/`))) return true
        }
        return false
      }

      // Removal: remove all matching IDs and variants from selectedCameras
      const nextSelected = currentSelected.filter((id) => !isMatch(id))

      // Atualização otimista imediata na UI
      setConfig((prev) => {
        const next = { ...prev, selectedCameras: nextSelected }
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(`${EXT_ID}:config`, JSON.stringify(next))
        }
        return next
      })

      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('momai-vision:cameras-updated', {
            detail: { selectedCameras: nextSelected, removedCameraId: cameraId }
          })
        )
      }

      clearCachedFrame(cameraId)
      if (cleanUrl) {
        clearCachedFrame(cleanUrl)
        clearCachedFrame(`ip:${cleanUrl}`)
      }

      // Se for remoção de câmera IP, remove também da lista de câmeras da tela imediatamente
      if (isIpCamera) {
        setCameras((prev) => {
          const next = prev.filter((c) => !isMatch(c.id) && (!c.url || !isMatch(c.url)))
          try {
            if (typeof localStorage !== 'undefined') {
              localStorage.setItem(`${EXT_ID}:cameras`, JSON.stringify(next))
            }
          } catch { }
          return next
        })
        delete knownCamerasRef.current[cameraId]
        delete knownCamerasRef.current[cleanUrl]
        delete knownCamerasRef.current[`ip:${cleanUrl}`]
        if (targetCam?.id) delete knownCamerasRef.current[targetCam.id]
      }

      // Se a câmera foi fechada/removida, pausa automaticamente os monitoramentos ativos associados a ela
      const camName = targetCam?.name || cameraId
      const monitorsToPause = monitors.filter(
        (m) =>
          !m.paused &&
          (isMatch(m.cameraId) ||
            m.cameraName === camName ||
            m.cameraName === cameraId ||
            m.cameraId === camName)
      )

      if (monitorsToPause.length > 0) {
        setMonitors((prev) =>
          prev.map((m) =>
            monitorsToPause.some((p) => p.id === m.id) ? { ...m, paused: true } : m
          )
        )
        for (const m of monitorsToPause) {
          void command('pause_monitoring', { monitorId: m.id }).catch(() => { })
        }
      }

      try {
        if (isIpCamera) {
          const configRes = await command<{ config: { ipCameras?: Array<{ id?: string; name?: string; url: string }> } }>(
            'configure',
            {}
          )
          const current = configRes.config || {}
          const ipCamerasList = Array.isArray(current.ipCameras) ? current.ipCameras : []

          const updatedIp = ipCamerasList.filter((c) => {
            if (!c || !c.url) return false
            if (c.id && isMatch(c.id)) return false
            if (isMatch(c.url)) return false
            return true
          })
          await command('configure', { ipCameras: updatedIp, selectedCameras: nextSelected })
          setConfig((prev) => {
            const next = { ...prev, ipCameras: updatedIp, selectedCameras: nextSelected }
            if (typeof localStorage !== 'undefined') {
              localStorage.setItem(`${EXT_ID}:config`, JSON.stringify(next))
            }
            return next
          })
        } else {
          await command('configure', { selectedCameras: nextSelected })
        }
        void poll()
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      }
    },
    [config.selectedCameras, cameras, monitors, poll]
  )

  const handleRemoveCamera = useCallback(
    (id: string) => {
      void toggleCameraSelection(id)
    },
    [toggleCameraSelection]
  )

  const handleExpandCamera = useCallback((cam: CameraInfo) => {
    setActiveTab('cameras')
    setExpandedCamera(cam)
    if (ptzCamera) {
      if (ptzCamera.id === cam.id && cam.source === 'ip') {
        setPtzInitialPos(getPtzDefaultPosition(cam.id, true))
      } else {
        setPtzCamera(null)
      }
    }
  }, [ptzCamera])

  // Suporte a abrir automaticamente a câmera em modo ampliado vindo de widgets
  useEffect(() => {
    const tryExpandCamera = (targetId: string) => {
      let list = cameras
      if (list.length === 0) {
        try {
          const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(`${EXT_ID}:cameras`) : null
          if (raw) list = JSON.parse(raw)
        } catch { }
      }

      if (!list || list.length === 0) return false

      let targetCam: CameraInfo | null = null
      if (targetId && targetId !== 'first') {
        targetCam = list.find((c) => c.id === targetId) || null
        if (!targetCam) {
          targetCam = list.find((c) => isSameCameraId(c.id, targetId)) || null
        }
        if (!targetCam) {
          const cleanTarget = targetId.replace(/^(ip|webcam):/, '')
          targetCam =
            list.find((c) => {
              const cleanC = c.id.replace(/^(ip|webcam):/, '')
              return isSameCameraId(cleanC, cleanTarget) || cleanC === cleanTarget
            }) || null
        }
        if (!targetCam) {
          targetCam =
            list.find((c) => c.name && c.name.toLowerCase() === targetId.toLowerCase()) || null
        }
        if (!targetCam) {
          targetCam =
            list.find(
              (c) =>
                c.id.toLowerCase().includes(targetId.toLowerCase()) ||
                targetId.toLowerCase().includes(c.id.toLowerCase())
            ) || null
        }
      }

      if (!targetCam && list.length > 0) {
        targetCam = list[0]
      }

      if (targetCam) {
        handleExpandCamera(targetCam)
        return true
      }
      return false
    }

    let t1: any
    let t2: any

    if (isActive) {
      const checkAndExpand = () => {
        try {
          const savedId =
            typeof localStorage !== 'undefined' ? localStorage.getItem(`${EXT_ID}:auto-expand`) : null
          if (savedId) {
            const found = tryExpandCamera(savedId)
            if (found) {
              localStorage.removeItem(`${EXT_ID}:auto-expand`)
            }
          }
        } catch { }
      }

      const checkAutoAddCamera = () => {
        try {
          const savedTab =
            typeof localStorage !== 'undefined' ? localStorage.getItem(`${EXT_ID}:auto-add-camera`) : null
          if (savedTab) {
            localStorage.removeItem(`${EXT_ID}:auto-add-camera`)
            const tab = savedTab === 'ip' ? 'ip' : 'webcam'
            setActiveTab('cameras')
            setExpandedCamera(null)
            setAddCameraInitialTab(tab)
            setIsModalOpen(true)
          }
        } catch { }
      }

      checkAndExpand()
      checkAutoAddCamera()
      t1 = setTimeout(() => {
        checkAndExpand()
        checkAutoAddCamera()
      }, 120)
      t2 = setTimeout(() => {
        checkAndExpand()
        checkAutoAddCamera()
      }, 450)
    }

    const handleOpenAddCamera = (e?: Event) => {
      const detail = (e as CustomEvent<{ initialTab?: 'webcam' | 'ip' }>)?.detail
      const tab = detail?.initialTab === 'ip' ? 'ip' : 'webcam'
      setActiveTab('cameras')
      setExpandedCamera(null)
      setAddCameraInitialTab(tab)
      setIsModalOpen(true)
    }

    const handleExpandEvent = (e: Event) => {
      const detail = (e as CustomEvent<{ cameraId?: string }>)?.detail
      const id = detail?.cameraId || 'first'
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(`${EXT_ID}:auto-expand`, id)
        }
      } catch { }
      if (isActive) {
        const found = tryExpandCamera(id)
        if (found) {
          try {
            localStorage.removeItem(`${EXT_ID}:auto-expand`)
          } catch { }
        }
      }
    }

    window.addEventListener('momai-vision:open-add-camera', handleOpenAddCamera)
    window.addEventListener('momai-vision:expand-camera', handleExpandEvent)
    return () => {
      clearTimeout(t1)
      clearTimeout(t2)
      window.removeEventListener('momai-vision:open-add-camera', handleOpenAddCamera)
      window.removeEventListener('momai-vision:expand-camera', handleExpandEvent)
    }
  }, [isActive, cameras, handleExpandCamera])

  const handleSelectExpandedCamera = useCallback((cam: CameraInfo) => {
    // Trocar de câmera na lateral cancela qualquer edição de área em andamento:
    // o estado de edição é por câmera e não deve vazar para a próxima.
    setEditingZoneCameraId(null)
    setExpandedCamera(cam)
    if (ptzCamera) {
      if (cam.source === 'ip' && ptzCamera.id === cam.id) {
        setPtzInitialPos(getPtzDefaultPosition(cam.id, true))
      } else {
        setPtzCamera(null)
      }
    }
  }, [ptzCamera])

  const handleReloadCamera = useCallback(() => {
    void poll()
  }, [poll])

  const handleToggleShowBoxes = useCallback(async (cameraId: string) => {
    setContextMenu(null)
    const next = { ...(config.showBoxes || {}) }
    if (next[cameraId] === false) {
      delete next[cameraId]
    } else {
      next[cameraId] = false
    }
    setConfig((prev) => {
      const updated = { ...prev, showBoxes: next }
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(`${EXT_ID}:config`, JSON.stringify(updated))
        }
      } catch { }
      return updated
    })
    try {
      await command('configure', { showBoxes: next })
    } catch {
      // Optimistic update stays; the next poll converges with the backend.
    }
    void poll()
  }, [config.showBoxes, poll])

  const handleToggleShowZones = useCallback(async (cameraId: string) => {
    setContextMenu(null)
    const next = { ...(config.showZones || {}) }
    if (next[cameraId] === false) {
      delete next[cameraId]
    } else {
      next[cameraId] = false
    }
    setConfig((prev) => {
      const updated = { ...prev, showZones: next }
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(`${EXT_ID}:config`, JSON.stringify(updated))
        }
      } catch { }
      return updated
    })
    try {
      await command('configure', { showZones: next })
    } catch {
      // Optimistic update stays; the next poll converges with the backend.
    }
    void poll()
  }, [config.showZones, poll])

  const handleTogglePauseCamera = useCallback(async (cameraId: string) => {
    setContextMenu(null)
    const currentPaused = config.pausedCameras ?? []
    const isPaused = isCameraPaused(cameraId, currentPaused)
    const nextPaused = isPaused
      ? currentPaused.filter((id) => !isSameCameraId(id, cameraId))
      : [...currentPaused, cameraId]

    if (!isPaused && typeof document !== 'undefined') {
      try {
        const canvases = Array.from(document.querySelectorAll<HTMLCanvasElement>('canvas[data-camera-id]'))
        const cardCanvas = canvases.find((c) => isSameCameraId(c.getAttribute('data-camera-id') || '', cameraId)) || null
        const snap = captureOptimizedSnapshot(cardCanvas)
        if (snap && snap.length > 100) {
          storeCachedFrame(cameraId, snap)
        }
      } catch { }
    }

    setConfig((prev) => {
      const updated = { ...prev, pausedCameras: nextPaused }
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(`${EXT_ID}:config`, JSON.stringify(updated))
        }
      } catch { }
      return updated
    })

    try {
      await command('configure', { pausedCameras: nextPaused })
    } catch {
      // Optimistic update stays; the next poll converges with the backend.
    }
    void poll()
  }, [config.pausedCameras, poll])

  const handleToggleRecognition = useCallback(async (camera: CameraInfo) => {
    setContextMenu(null)
    const targets = findCameraMonitors(camera, monitors)
    if (targets.length === 0) return
    const hasActive = targets.some((m) => !m.paused)
    const toToggle = targets.filter((m) => (hasActive ? !m.paused : m.paused))
    if (toToggle.length === 0) return
    setMonitors((prev) =>
      prev.map((m) =>
        toToggle.some((item) => item.id === m.id) ? { ...m, paused: hasActive } : m
      )
    )
    for (const m of toToggle) {
      try {
        await command(hasActive ? 'pause_monitoring' : 'resume_monitoring', { monitorId: m.id })
      } catch {
        // Optimistic update stays; the next poll converges with the backend.
      }
    }
    void poll()
  }, [findCameraMonitors, monitors, poll])

  const handleSaveEdit = useCallback(async (
    oldId: string,
    payload: { name: string; url: string; username?: string; password?: string; transport: 'tcp' | 'udp'; previewWidth: number; codec?: RtspCodec; economyMode?: boolean }
  ) => {
    const target = cameras.find((c) => c.id === oldId)
    if (!target) throw new Error('Camera not found')
    const isIp = target.source === 'ip' || oldId.startsWith('ip:')
    if (!isIp) {
      const alias = payload.name.trim()
      if (!alias) throw new Error('Name required')
      try {
        if (typeof localStorage !== 'undefined') {
          const raw = localStorage.getItem(`${EXT_ID}:camera-names`)
          const parsed = raw ? JSON.parse(raw) as Record<string, string> : {}
          parsed[oldId] = alias
          localStorage.setItem(`${EXT_ID}:camera-names`, JSON.stringify(parsed))
        }
      } catch {
        // Alias is a display-only nicety; a storage failure must not block the save.
      }
      setCameras((prev) => prev.map((c) => (c.id === oldId ? { ...c, name: alias } : c)))
      if (ptzCamera && ptzCamera.id === oldId) {
        setPtzCamera((prev) => (prev ? { ...prev, name: alias } : null))
      }
      if (expandedCamera && expandedCamera.id === oldId) {
        setExpandedCamera((prev) => (prev ? { ...prev, name: alias } : null))
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('momai-vision:cameras-updated', {
            detail: { cameraId: oldId, oldId, name: alias }
          })
        )
      }
      return
    }
    const nextUrl = payload.url.trim()
    if (!/^(https?:\/\/|rtsp:\/\/).+/i.test(nextUrl)) {
      throw new Error(t('cameras.addModal.invalidUrl'))
    }
    const nextId = `ip:${nextUrl}`
    // A changed URL is a different stream: the old cached frame must not show
    // under the new camera id.
    if (nextId !== oldId) clearCachedFrame(oldId)
    const configRes = await command<{ config: { ipCameras?: Array<{ id: string; name: string; url: string; transport?: 'tcp' | 'udp'; previewWidth?: number; codec?: RtspCodec; economyMode?: boolean }>; selectedCameras?: string[] } }>(
      'configure',
      {}
    )
    const current = configRes.config || {}
    const ipList = Array.isArray(current.ipCameras) ? [...current.ipCameras] : []
    if (nextId !== oldId && ipList.some((c) => c.id === nextId)) {
      throw new Error(t('cameras.addModal.alreadyRegistered'))
    }
    const nextEntry = {
      id: nextId,
      name: payload.name.trim() || t('cameras.defaultIpName'),
      url: nextUrl,
      ...(payload.username ? { username: payload.username } : {}),
      ...(payload.password ? { password: payload.password } : {}),
      transport: payload.transport,
      previewWidth: resolvePreviewWidth(payload.previewWidth),
      ...(payload.codec && payload.codec !== 'h264' ? { codec: payload.codec } : {}),
      ...(payload.economyMode === false ? { economyMode: false } : {})
    }
    const updatedIp = ipList.some((c) => c.id === oldId)
      ? ipList.map((c) => (c.id === oldId ? nextEntry : c))
      : [...ipList, nextEntry]
    const currentSelected = config.selectedCameras ?? []
    const nextSelected = nextId !== oldId
      ? currentSelected.map((id) => (id === oldId ? nextId : id))
      : currentSelected
    const currentZones = config.detectionZones || {}
    const nextZones = { ...currentZones }
    if (nextId !== oldId && nextZones[oldId]) {
      nextZones[nextId] = nextZones[oldId]
      delete nextZones[oldId]
    }
    await command('configure', { ipCameras: updatedIp, selectedCameras: nextSelected, detectionZones: nextZones })
    setCameras((prev) => prev.map((c) => (c.id === oldId ? { ...c, id: nextId, name: nextEntry.name } : c)))
    if (ptzCamera && (ptzCamera.id === oldId || ptzCamera.id === nextId)) {
      setPtzCamera((prev) => (prev ? { ...prev, id: nextId, name: nextEntry.name } : null))
    }
    if (expandedCamera && (expandedCamera.id === oldId || expandedCamera.id === nextId)) {
      setExpandedCamera((prev) => (prev ? { ...prev, id: nextId, name: nextEntry.name } : null))
    }
    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem(`${EXT_ID}:camera-names`)
        const parsed = raw ? (JSON.parse(raw) as Record<string, string>) : {}
        parsed[oldId] = nextEntry.name
        parsed[nextId] = nextEntry.name
        localStorage.setItem(`${EXT_ID}:camera-names`, JSON.stringify(parsed))
      }
    } catch { }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('momai-vision:cameras-updated', {
          detail: { cameraId: nextId, oldId, name: nextEntry.name }
        })
      )
    }
    setConfig((prev) => {
      const next = { ...prev, selectedCameras: nextSelected, detectionZones: nextZones }
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(`${EXT_ID}:config`, JSON.stringify(next))
        }
      } catch { }
      return next
    })
    if (nextId !== oldId) {
      const affected = findCameraMonitors(target, monitors).filter((m) => !m.paused)
      if (affected.length > 0) {
        setMonitors((prev) =>
          prev.map((m) => (affected.some((item) => item.id === m.id) ? { ...m, paused: true } : m))
        )
        for (const m of affected) {
          void command('pause_monitoring', { monitorId: m.id }).catch(() => { })
        }
      }
    }
    void poll()
  }, [cameras, config.selectedCameras, config.detectionZones, findCameraMonitors, monitors, poll])

  // Applies the whole pending selection in one configure call: registers new
  // IP cameras and selects webcams/IPs together. Only called on confirm.
  //
  // Confirmação OTIMISTA: o modal fecha IMEDIATAMENTE ao confirmar e a
  // persistência (configure) + ativação do monitor rodam em BACKGROUND. Sob
  // carga (várias câmeras / reaquisição de webcam USB), o round-trip do
  // configure no node-core pode ser lento — o usuário não deve ficar preso em
  // "Adicionando...". A câmera já entra na grade otimisticamente e o status
  // "Conectado" converge via poll (5s) / waitForWebcamOnline (background). Em
  // caso de erro na persistência, um banner claro é exibido e o usuário pode
  // reabrir o modal e tentar de novo.
  const confirmAddCameras = useCallback(
    async (webcamIds: string[], ipDrafts: IpCameraDraft[]) => {
      lastSelectionChangeAtRef.current = Date.now()
      setBusy(true)
      setIsModalOpen(false)

      // 1) OTIMISTA — a câmera entra na grade AGORA, sem esperar o round-trip
      //    do configure (que, sob carga com várias câmeras, pode demorar e
      //    fazer o configure/list_cameras estourar o timeout). Assim a câmera
      //    aparece imediatamente; a persistência roda em background e o status
      //    "Conectado" converge via poll (5s).
      const currentSelected = config.selectedCameras ?? []
      const ipIds = ipDrafts.map((d) => `ip:${d.url}`)
      const nextSelected = [...new Set([...currentSelected, ...webcamIds, ...ipIds])]

      // Persistir nomes no armazenamento de apelidos local (usado pelo widget e applyCameraNameAliases)
      try {
        if (typeof localStorage !== 'undefined') {
          const raw = localStorage.getItem(`${EXT_ID}:camera-names`)
          const parsed = raw ? (JSON.parse(raw) as Record<string, string>) : {}
          for (const draft of ipDrafts) {
            const cleanUrl = draft.url.replace(/^ip:/, '').trim()
            const id = `ip:${cleanUrl}`
            const nameToSave = draft.name?.trim() || t('cameras.defaultIpName')
            parsed[id] = nameToSave
            parsed[cleanUrl] = nameToSave
          }
          localStorage.setItem(`${EXT_ID}:camera-names`, JSON.stringify(parsed))
        }
      } catch { }

      // Atualiza knownCamerasRef imediatamente para evitar fallback de nome na grade
      for (const draft of ipDrafts) {
        const cleanUrl = draft.url.replace(/^ip:/, '').trim()
        const id = `ip:${cleanUrl}`
        const nameToSave = draft.name?.trim() || t('cameras.defaultIpName')
        const camEntry: CameraInfo = {
          id,
          name: nameToSave,
          source: 'ip',
          online: false,
          monitors: 0
        }
        knownCamerasRef.current[id] = camEntry
        knownCamerasRef.current[cleanUrl] = camEntry
      }

      setConfig((prev) => {
        const next = { ...prev, selectedCameras: nextSelected }
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(`${EXT_ID}:config`, JSON.stringify(next))
        }
        return next
      })

      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('momai-vision:cameras-updated', {
            detail: { selectedCameras: nextSelected, addedCameraIds: [...webcamIds, ...ipIds] }
          })
        )
        for (const draft of ipDrafts) {
          const cleanUrl = draft.url.replace(/^ip:/, '').trim()
          const id = `ip:${cleanUrl}`
          const nameToSave = draft.name?.trim() || t('cameras.defaultIpName')
          window.dispatchEvent(
            new CustomEvent('momai-vision:cameras-updated', {
              detail: { cameraId: id, oldId: id, name: nameToSave, selectedCameras: nextSelected }
            })
          )
        }
      }

      setCameras((prev) => {
        const map = new Map<string, CameraInfo>()
        for (const c of prev) {
          map.set(c.id, c)
        }
        for (const draft of ipDrafts) {
          const cleanUrl = draft.url.replace(/^ip:/, '').trim()
          const id = `ip:${cleanUrl}`
          const nameToSet = draft.name?.trim() || t('cameras.defaultIpName')
          const existing = map.get(id) || map.get(cleanUrl)
          if (existing) {
            map.set(id, { ...existing, id, name: nameToSet })
          } else {
            map.set(id, {
              id,
              name: nameToSet,
              source: 'ip',
              online: false,
              monitors: 0
            })
          }
        }
        for (const id of webcamIds) {
          if (!map.has(id)) {
            map.set(
              id,
              knownCamerasRef.current[id] ?? {
                id,
                name: id.replace(/^webcam:/, '') || 'Webcam',
                source: 'webcam',
                online: false,
                monitors: 0
              }
            )
          }
        }
        return Array.from(map.values())
      })

      // 2) Persistência em background; erros vão para o banner (não travam a UI).
      void (async () => {
        try {
          const configRes = await command<{ config: { ipCameras?: Array<{ id: string; name: string; url: string }> } }>(
            'configure',
            {}
          )
          const current = configRes.config || {}
          const ipCamerasList = Array.isArray(current.ipCameras) ? [...current.ipCameras] : []

          const updatedIp = [...ipCamerasList]
          for (const draft of ipDrafts) {
            const cleanUrl = draft.url.replace(/^ip:/, '').trim()
            const id = `ip:${cleanUrl}`
            const name = draft.name?.trim() || t('cameras.defaultIpName')
            const nextEntry = {
              id,
              name,
              url: cleanUrl,
              ...(draft.username ? { username: draft.username } : {}),
              ...(draft.password ? { password: draft.password } : {}),
              transport: draft.transport,
              previewWidth: resolvePreviewWidth(draft.previewWidth),
              ...(draft.codec && draft.codec !== 'h264' ? { codec: draft.codec } : {}),
              ...(draft.economyMode === false ? { economyMode: false } : {})
            }
            const existingIndex = updatedIp.findIndex((c) => c.id === id || c.url === cleanUrl || c.url === draft.url)
            if (existingIndex >= 0) {
              updatedIp[existingIndex] = {
                ...updatedIp[existingIndex],
                ...nextEntry
              }
            } else {
              updatedIp.push(nextEntry)
            }
          }

          await command('configure', { ipCameras: updatedIp, selectedCameras: nextSelected })
          void (async () => {
            try {
              // Refresh (atualiza a grade) em paralelo com a espera pelo status:
              // a webcam recém-adicionada vira "Conectado" assim que o watch
              // subir, sem esperar o poll de 5s (que sob carga demora).
              const refreshP = refresh().catch(() => { })
              if (webcamIds.length > 0) {
                await waitForWebcamOnline(webcamIds, (cams) => {
                  setCameras((prev) =>
                    prev.map((c) => (c.id in cams ? { ...c, online: !!cams[c.id]?.online } : c))
                  )
                }).catch(() => { })
              }
              await refreshP
              if (typeof window !== 'undefined') {
                window.dispatchEvent(
                  new CustomEvent('momai-vision:cameras-updated', {
                    detail: { selectedCameras: nextSelected }
                  })
                )
              }
            } catch { }
          })()
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err))
        } finally {
          setBusy(false)
        }
      })()
    },
    [command, config.selectedCameras, refresh, t]
  )

  const [draggedIndex, setDraggedIndex] = useState<number | null>(null)
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null)

  const activeSelectedIds = config.selectedCameras ?? []

  // Keep the last known info per camera so a selected camera that temporarily
  // drops out of the enumerated list still renders its card (with its real
  // name) in an offline/reconnecting state instead of disappearing.
  const knownCamerasRef = useRef<Record<string, CameraInfo>>({})
  useEffect(() => {
    for (const c of cameras) {
      knownCamerasRef.current[c.id] = c
    }
  }, [cameras])

  const displayedCameras = useMemo(() => {
    const ordered: CameraInfo[] = []
    for (const id of activeSelectedIds) {
      const found = cameras.find((c) => c.id === id)
      if (found) {
        ordered.push(found)
      } else {
        const known = knownCamerasRef.current[id]
        ordered.push(
          known
            ? { ...known, online: false }
            : { id, name: t('cameras.fallbackName'), source: id.startsWith('ip:') ? 'ip' : 'webcam', online: false, monitors: 0 }
        )
      }
    }
    return ordered
  }, [cameras, activeSelectedIds])

  const allCamerasForModal = useMemo(() => {
    const map = new Map<string, CameraInfo>()
    for (const c of cameras) {
      map.set(c.id, c)
    }
    for (const w of availableWebcams) {
      if (!map.has(w.id)) map.set(w.id, w)
    }
    return Array.from(map.values())
  }, [cameras, availableWebcams])

  const handleDragStart = useCallback((e: React.DragEvent, index: number) => {
    setDraggedIndex(index)
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', String(index))
  }, [])

  const handleDragOver = useCallback((e: React.DragEvent, index: number) => {
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    setDragOverIndex((prev) => (prev !== index ? index : prev))
  }, [])

  const handleDragLeave = useCallback(() => { }, [])

  const handleDrop = useCallback(
    (e: React.DragEvent, dropIndex: number) => {
      e.preventDefault()
      if (draggedIndex === null || draggedIndex === dropIndex) {
        setDraggedIndex(null)
        setDragOverIndex(null)
        return
      }

      const nextDisplayed = [...displayedCameras]
      const [removed] = nextDisplayed.splice(draggedIndex, 1)
      nextDisplayed.splice(dropIndex, 0, removed)

      const nextSelectedIds = nextDisplayed.map((c) => c.id)

      setConfig((prev) => {
        const next = { ...prev, selectedCameras: nextSelectedIds }
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(`${EXT_ID}:config`, JSON.stringify(next))
        }
        return next
      })

      void command('configure', { selectedCameras: nextSelectedIds }).catch((err) => {
        setError(err instanceof Error ? err.message : String(err))
      })

      setDraggedIndex(null)
      setDragOverIndex(null)
    },
    [draggedIndex, displayedCameras]
  )

  const handleDragEnd = useCallback(() => {
    setDraggedIndex(null)
    setDragOverIndex(null)
  }, [])

  const activeMonitors = monitors.filter((m) => !m.paused)
  const pausedMonitors = monitors.filter((m) => m.paused)

  const tabClass = (tab: string) =>
    `px-3.5 py-1.5 text-xs font-medium rounded-md transition-all border ${activeTab === tab
      ? 'bg-card text-text border-border/60 shadow-sm'
      : 'bg-input text-text-muted border-border/30 hover:text-text hover:bg-card'
    }`

  /** Nome amigável da câmera do monitor, sem vazar ids internos (`webcam:…`). */
  const monitorCameraLabel = (m: MonitorInfo): string | null => {
    for (const candidate of [m.cameraName, m.cameraId]) {
      if (!candidate) continue
      const found = cameras.find((c) => c.id === candidate || c.name === candidate)
      if (found?.name) return formatCameraName(found.name, found.source, t)
      if (!/^(webcam|ip):/i.test(candidate)) return formatCameraName(candidate, 'webcam', t)
    }
    return null
  }

  const monitorTitle = (m: MonitorInfo): string =>
    m.label || monitorCameraLabel(m) || t('monitoring.defaultName')

  const setMonitorPausedState = async (m: MonitorInfo, paused: boolean) => {
    const prevMonitors = monitors
    const updated = prevMonitors.map((item) => (item.id === m.id ? { ...item, paused } : item))
    setMonitors(updated)
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(`${EXT_ID}:monitors`, JSON.stringify(updated))
      }
    } catch { }
    try {
      await command(paused ? 'pause_monitoring' : 'resume_monitoring', { monitorId: m.id })
      void refresh()
    } catch (err) {
      setMonitors(prevMonitors)
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(`${EXT_ID}:monitors`, JSON.stringify(prevMonitors))
        }
      } catch { }
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const removeMonitor = async (m: MonitorInfo) => {
    const prevMonitors = monitors
    const updated = prevMonitors.filter((item) => item.id !== m.id)
    setMonitors(updated)
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(`${EXT_ID}:monitors`, JSON.stringify(updated))
      }
    } catch { }
    try {
      await command('stop_monitoring', { monitorId: m.id })
      void refresh()
    } catch (err) {
      setMonitors(prevMonitors)
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(`${EXT_ID}:monitors`, JSON.stringify(prevMonitors))
        }
      } catch { }
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const renderMonitorCard = (m: MonitorInfo, isPaused: boolean) => {
    const cameraLabel = monitorCameraLabel(m)
    const meta = [cameraLabel, m.cooldownSec ? t('monitoring.interval', { value: formatCooldown(m.cooldownSec) }) : null]
      .filter(Boolean)
      .join(' · ')

    return (
      <div
        key={m.id}
        className={`flex items-center gap-3 rounded-lg border border-border/40 px-4 py-3 transition-colors hover:border-border/60 ${isPaused ? 'bg-card/60' : 'bg-card'
          }`}
      >
        <span
          className={`w-1.5 h-1.5 rounded-full shrink-0 ${isPaused ? 'bg-text-muted/50' : 'bg-emerald-400'
            }`}
        />
        <div className="min-w-0 flex-1">
          <p className={`text-sm truncate ${isPaused ? 'font-medium text-text-muted' : 'font-medium text-text'}`}>
            {monitorTitle(m)}
          </p>
          {meta ? (
            <p className="text-xs text-text-muted truncate mt-0.5">{meta}</p>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            onClick={() => void setMonitorPausedState(m, !isPaused)}
            className="text-xs font-medium text-text-muted hover:text-text px-2.5 py-1.5 rounded-md bg-input hover:bg-card border border-border/30 transition-colors cursor-pointer"
          >
            {isPaused ? t('monitoring.resume') : t('common.pause')}
          </button>
          <button
            onClick={() => {
              setEditingMonitor(m)
              setIsMonitorModalOpen(true)
            }}
            className="text-xs font-medium text-text-muted hover:text-text px-2.5 py-1.5 rounded-md bg-input hover:bg-card border border-border/30 transition-colors cursor-pointer"
          >
            {t('common.edit')}
          </button>
          <button
            onClick={() => void removeMonitor(m)}
            title={t('monitoring.deleteMonitor')}
            aria-label={t('monitoring.deleteMonitorName', { name: monitorTitle(m) })}
            className="p-1.5 rounded-md text-text-muted hover:text-red-500 hover:bg-red-500/10 transition-colors cursor-pointer"
          >
            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2 2v2" />
            </svg>
          </button>
        </div>
      </div>
    )
  }

  const openAutomationModal = () => {
    const evt = new CustomEvent('momai:open_automation_modal', {
      detail: { triggerProvider: 'momai-vision' }
    })
    window.dispatchEvent(evt)
    if (window.parent && window.parent !== window) {
      window.parent.dispatchEvent(evt)
    }
  }

  return (
    <div className="relative w-full h-full min-h-screen max-h-screen overflow-y-auto p-4 md:p-6 text-text custom-scrollbar">
      {/* Content owns the vertical rhythm; overlays stay siblings of this
          wrapper so space-y margins never offset their absolute inset-0. */}
      <div className="space-y-5">
        <header className="flex items-center justify-between mb-5">
          <div>
            <h1 className="text-xl font-bold flex items-center gap-2 text-text">
              <span className="text-text-muted">
                <VisionIcon />
              </span>{' '}
              MomAI Vision
            </h1>
          </div>
          <div className="flex items-center gap-2 ml-auto">
            <button
              disabled={isRefreshing}
              onClick={() => void refresh()}
              className="text-xs rounded-md bg-input hover:bg-card border border-border/40 text-text-muted hover:text-text px-3 py-1.5 transition-all flex items-center gap-1.5 active:scale-95 disabled:opacity-60"
              title={t('page.refreshCameras')}
            >
              <svg
                className={`w-3.5 h-3.5 transition-transform ${isRefreshing ? 'animate-spin' : ''}`}
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M21.5 2v6h-6M2.5 22v-6h6" />
                <path d="M2 11.5a10 10 0 0 1 18.8-4.3L21.5 8M2.5 16l1.2 0.8A10 10 0 0 0 22 12.5" />
              </svg>
              <span>{isRefreshing ? t('page.refreshing') : t('common.refresh')}</span>
            </button>
          </div>
        </header>

        <nav className="flex gap-2 mb-5">
          <button className={tabClass('cameras')} onClick={() => setActiveTab('cameras')}>
            {t('nav.cameras')}
          </button>
          <button className={tabClass('alerts')} onClick={() => setActiveTab('alerts')}>
            {t('nav.alerts')} {alerts.length > 0 ? `(${alerts.length})` : ''}
          </button>
          <button className={tabClass('gallery')} onClick={() => setActiveTab('gallery')}>
            {t('page.printsTab')}
          </button>
          <button className={tabClass('settings')} onClick={() => setActiveTab('settings')}>
            {t('nav.settings')}
          </button>
        </nav>

        {/* Avisos de erro são redirecionados silenciosamente para o console (logs do dev) */}

        {/* Tab: Cameras Grid */}
        {activeTab === 'cameras' ? (
          <section>
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5 md:gap-6 items-stretch">
              {displayedCameras.map((camera, idx) => (
                <CameraCard
                  key={camera.id}
                  camera={camera}
                  boxes={detections[camera.id] || EMPTY_DETECTIONS}
                  zone={config.detectionZones?.[camera.id]}
                  showBoxes={config.showBoxes?.[camera.id] !== false}
                  onToggleShowBoxes={() => void handleToggleShowBoxes(camera.id)}
                  showZone={config.showZones?.[camera.id] !== false}
                  onToggleShowZone={() => void handleToggleShowZones(camera.id)}
                  isEditingZone={editingZoneCameraId === camera.id}
                  onToggleEditZone={() => handleToggleEditZone(camera.id)}
                  onSaveZone={(points) => void handleSaveCameraZone(camera.id, points)}
                  onClearZone={() => void handleClearCameraZone(camera.id)}
                  onDetections={handleDetections}
                  onSnapshot={takeSnapshot}
                  onRemove={handleRemoveCamera}
                  onExpand={handleExpandCamera}
                  onReload={handleReloadCamera}
                  onTogglePtz={handleTogglePtz}
                  isPtzOpen={ptzCamera?.id === camera.id}
                  onContextMenu={handleCameraContextMenu}
                  reconnecting={reconnectingCameraIds.has(camera.id)}
                  refreshKey={refreshKey}
                  isActive={isActive && !expandedCamera}
                  index={idx}
                  isDragging={draggedIndex === idx}
                  isDragOver={dragOverIndex === idx}
                  onDragStart={handleDragStart}
                  onDragOver={handleDragOver}
                  onDragLeave={handleDragLeave}
                  onDrop={handleDrop}
                  onDragEnd={handleDragEnd}
                  hasMonitor={monitors.some((m) => m.cameraId === camera.id && !m.paused)}
                  suppressPump={expandedCamera?.id === camera.id}
                  isPaused={isCameraPaused(camera.id, config.pausedCameras)}
                  onTogglePause={() => void handleTogglePauseCamera(camera.id)}
                />
              ))}
              <AddCameraCard onClick={() => setIsModalOpen(true)} />
            </div>

            {!expandedCamera && (
              <div className="mt-6">
                <div className="flex items-center justify-between gap-3 mb-3">
                  <h3 className="text-sm font-semibold text-text">
                    {activeMonitors.length > 0 ? t('monitoring.sectionActive') : t('monitoring.sectionIdle')}
                  </h3>
                  {monitors.length > 0 && (
                    <button
                      type="button"
                      onClick={openAutomationModal}
                      className="text-xs font-medium text-text-muted hover:text-text px-2.5 py-1.5 rounded-md bg-input hover:bg-card border border-border/30 transition-colors flex items-center gap-1.5 shrink-0 cursor-pointer"
                    >
                      <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                        <path d="M12 5v14M5 12h14" />
                      </svg>
                      {t('monitoring.addMonitor')}
                    </button>
                  )}
                </div>

                {monitors.length === 0 ? (
                  <div className="rounded-lg border border-border/40 bg-card/40 px-6 py-8 text-center">
                    <p className="text-sm font-medium text-text">{t('monitoring.emptyConfig')}</p>
                    <p className="text-xs text-text-muted mt-1 max-w-md mx-auto">
                      {t('monitoring.emptyConfigHint')}
                    </p>
                    <button
                      type="button"
                      onClick={openAutomationModal}
                      className="mt-4 text-xs font-medium text-text-muted hover:text-text px-3 py-1.5 rounded-md bg-input hover:bg-card border border-border/30 transition-colors inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                        <path d="M12 5v14M5 12h14" />
                      </svg>
                      <span>{t('monitoring.addMonitor')}</span>
                    </button>
                  </div>
                ) : (
                  <div className="space-y-4">
                    <div className="space-y-2">
                      {activeMonitors.map((m) => renderMonitorCard(m, false))}
                    </div>

                    {pausedMonitors.length > 0 && (
                      <div>
                        <h4 className="text-xs font-medium text-text-muted mb-2">
                          {t('monitoring.pausedHeader', { count: pausedMonitors.length })}
                        </h4>
                        <div className="space-y-2">
                          {pausedMonitors.map((m) => renderMonitorCard(m, true))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </section>
        ) : null}

        {/* Tab: Alerts Feed */}
        {activeTab === 'alerts' ? (
          <section className="space-y-2.5">
            <div className="flex items-center justify-between gap-3 mb-3">
              <h3 className="text-sm font-semibold text-text">{t('alerts.title')}</h3>
              {alerts.length > 0 ? (
                confirmClearAlerts ? (
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-text-muted">{t('alerts.clearPrompt')}</span>
                    <button
                      onClick={() => void handleClearAlerts()}
                      className="text-xs px-2.5 py-1 rounded-md bg-error hover:bg-error/80 text-text font-medium transition-colors cursor-pointer"
                    >
                      {t('alerts.confirmYes')}
                    </button>
                    <button
                      onClick={() => setConfirmClearAlerts(false)}
                      className="text-xs px-2.5 py-1 rounded-md bg-input text-text-muted hover:text-text border border-border/40 transition-colors font-medium cursor-pointer"
                    >
                      {t('common.cancel')}
                    </button>
                  </div>
                ) : (
                  <button
                    onClick={() => setConfirmClearAlerts(true)}
                    className="text-xs text-text-muted hover:text-text transition-colors flex items-center gap-1 font-medium cursor-pointer"
                  >
                    <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                    </svg>
                    {t('alerts.clearLink')}
                  </button>
                )
              ) : null}
            </div>
            {alerts.length === 0 ? (
              <div className="rounded-lg border border-border/40 bg-card/40 px-6 py-8 text-center text-xs text-text-muted">
                {t('alerts.emptyFeed')}
              </div>
            ) : (
              <>
                {alerts
                  .slice((alertsPage - 1) * ITEMS_PER_PAGE, alertsPage * ITEMS_PER_PAGE)
                  .map((alert: Alert) => {
                    const imgSrc =
                      alert.imageDataUri ||
                      (alert.snapshotId
                        ? `${window.api?.getApiBaseUrl?.() || ''}${sdk.media.url(EXT_ID, `snapshots/${alert.snapshotId}.jpg`)}`
                        : '')
                    const cameraLabel = formatCameraName(alert.cameraName, 'webcam', t) || t('cameras.fallbackName')
                    const classLabel = alert.className ? localizedClassLabel(alert.className, t) : ''
                    const confidence = alert.confidence ? `${Math.round(alert.confidence * 100)}%` : ''
                    // Descrição e trigger repetem a mesma informação ("Detectei pessoa" /
                    // "Pessoa"); mostra só uma delas.
                    const secondary = alert.description || (alert.triggeredBy ? localizedTriggerLabel(alert, t) : '')
                    return (
                      <div
                        key={alertKey(alert)}
                        onContextMenu={(e) => handleAlertContextMenu(e, alert)}
                        className="flex items-center gap-3 rounded-lg border border-border/40 bg-card p-2.5 hover:border-border/70 transition-colors select-none"
                      >
                        {imgSrc ? (
                          <div
                            className="group relative w-24 h-16 rounded-md bg-black shrink-0 overflow-hidden cursor-pointer border border-border/40"
                            onClick={() => setExpandedAlert(alert)}
                            onContextMenu={(e) => handleAlertContextMenu(e, alert)}
                            title={t('alerts.expandHint')}
                          >
                            <AlertCanvasOverlay
                              imageDataUri={imgSrc}
                              boxes={alert.boxes}
                              objectFit="object-cover"
                            />
                            <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center z-20">
                              <span className="p-1.5 rounded-md bg-card/90 text-text border border-border/40">
                                <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                                  <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
                                </svg>
                              </span>
                            </div>
                          </div>
                        ) : null}
                        <div className="min-w-0 flex-1">
                          <div className="flex items-baseline gap-2">
                            <p className="text-sm font-medium text-text truncate">
                              {cameraLabel}
                              {classLabel ? <span className="capitalize"> · {classLabel}</span> : null}
                            </p>
                            {confidence ? (
                              <span className="text-xs text-text-muted shrink-0 tabular-nums">{confidence}</span>
                            ) : null}
                          </div>
                          {secondary ? (
                            <p className="text-xs text-text-muted truncate mt-0.5">{secondary}</p>
                          ) : null}
                        </div>
                        {alert.ts ? (
                          <span className="text-xs text-text-muted shrink-0 tabular-nums">
                            {formatTime(alert.ts, locale)}
                          </span>
                        ) : null}
                        <div className="flex items-center gap-0.5 shrink-0">
                          <button
                            onClick={(e) => {
                              e.stopPropagation()
                              void handleShareAlert(alert)
                            }}
                            title={t('common.share')}
                            aria-label={t('common.share')}
                            className="p-1.5 text-text-muted hover:text-text hover:bg-input rounded-md transition-colors cursor-pointer"
                          >
                            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                              <circle cx="18" cy="5" r="3" />
                              <circle cx="6" cy="12" r="3" />
                              <circle cx="18" cy="19" r="3" />
                              <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
                              <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
                            </svg>
                          </button>
                          <button
                            onClick={(e) => {
                              e.stopPropagation()
                              void handleDeleteAlert(alert)
                            }}
                            title={t('alerts.deleteOne')}
                            className="p-1.5 text-text-muted hover:text-text hover:bg-input rounded-md transition-colors cursor-pointer"
                          >
                            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                              <path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                            </svg>
                          </button>
                        </div>
                      </div>
                    )
                  })}
                <Pagination
                  page={alertsPage}
                  pageSize={ITEMS_PER_PAGE}
                  totalItems={alerts.length}
                  onPageChange={setAlertsPage}
                />
              </>
            )}
          </section>
        ) : null}

        {/* Tab: Prints Gallery */}
        {activeTab === 'gallery' ? (
          <section className="space-y-2.5">
            <div className="flex items-center justify-between gap-3 mb-3">
              <h3 className="text-sm font-semibold text-text">{t('gallery.cameraPrints')}</h3>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => void refreshGallery()}
                  className="text-xs text-text-muted hover:text-text transition-colors cursor-pointer"
                >
                  {t('gallery.refreshLink')}
                </button>
                {snapshots.length > 0 ? (
                  confirmClearPrints ? (
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-text-muted">{t('gallery.deleteAllPrompt')}</span>
                      <button
                        onClick={() => void handleClearAllPrints()}
                        className="text-xs px-2.5 py-1 rounded-md bg-error hover:bg-error/80 text-text font-medium transition-colors cursor-pointer"
                      >
                        {t('gallery.confirmDeleteYes')}
                      </button>
                      <button
                        onClick={() => setConfirmClearPrints(false)}
                        className="text-xs px-2.5 py-1 rounded-md bg-input text-text-muted hover:text-text border border-border/40 transition-colors font-medium cursor-pointer"
                      >
                        {t('common.cancel')}
                      </button>
                    </div>
                  ) : (
                    <button
                      onClick={() => setConfirmClearPrints(true)}
                      className="text-xs text-text-muted hover:text-text transition-colors flex items-center gap-1 font-medium cursor-pointer"
                    >
                      <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                      </svg>
                      {t('gallery.deleteAllLink')}
                    </button>
                  )
                ) : null}
              </div>
            </div>
            {snapshots.length === 0 ? (
              <div className="rounded-lg border border-border/40 bg-card/40 px-6 py-8 text-center text-xs text-text-muted">
                {t('gallery.emptyHint')}
              </div>
            ) : (
              <>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3 auto-rows-fr">
                  {snapshots
                    .slice((galleryPage - 1) * ITEMS_PER_PAGE, galleryPage * ITEMS_PER_PAGE)
                    .map((snap: Snapshot) => (
                      <figure
                        key={snap.id}
                        onClick={() => setExpandedPrint(snap)}
                        onContextMenu={(e) => handleSnapshotContextMenu(e, snap)}
                        className="group rounded-lg overflow-hidden border border-border/40 bg-card cursor-pointer hover:border-border/70 transition-colors flex flex-col h-full select-none"
                      >
                        <div className="relative w-full bg-black overflow-hidden shrink-0" style={{ aspectRatio: '16 / 9' }}>
                          <img
                            src={
                              snap.imageDataUri ||
                              `${window.api?.getApiBaseUrl?.() || ''}${sdk.media.url(EXT_ID, `snapshots/${snap.id}.jpg`)}`
                            }
                            alt={snap.description || t('gallery.printAlt')}
                            loading="lazy"
                            className="absolute inset-0 w-full h-full object-cover"
                          />
                          <div className="absolute inset-0 bg-black/30 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                            <span className="text-xs font-medium text-text bg-card/90 border border-border/40 px-2 py-1 rounded-md backdrop-blur-sm">
                              {t('gallery.enlargePrint')}
                            </span>
                          </div>
                        </div>
                        <figcaption className="px-3 py-2 flex items-center justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            {snap.description ? (
                              <p className="text-[11px] text-text truncate">{snap.description}</p>
                            ) : null}
                            <p className="text-[10px] text-text-muted truncate tabular-nums">
                              {formatTime(snap.ts, locale)}
                            </p>
                          </div>
                          <div className="flex items-center gap-0.5 shrink-0">
                            <button
                              onClick={(e) => {
                                e.stopPropagation()
                                void handleSharePrint(snap)
                              }}
                              title={t('common.share')}
                              aria-label={t('common.share')}
                              className="p-1 text-text-muted hover:text-text hover:bg-input rounded-md transition-colors cursor-pointer"
                            >
                              <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                <circle cx="18" cy="5" r="3" />
                                <circle cx="6" cy="12" r="3" />
                                <circle cx="18" cy="19" r="3" />
                                <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
                                <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
                              </svg>
                            </button>
                            <button
                              onClick={(e) => {
                                e.stopPropagation()
                                void handleDeletePrint(snap.id)
                              }}
                              title={t('gallery.deletePrint')}
                              className="p-1 text-text-muted hover:text-text hover:bg-input rounded-md transition-colors cursor-pointer"
                            >
                              <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                <path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                              </svg>
                            </button>
                          </div>
                        </figcaption>
                      </figure>
                    ))}
                </div>
                <Pagination
                  page={galleryPage}
                  pageSize={ITEMS_PER_PAGE}
                  totalItems={snapshots.length}
                  onPageChange={setGalleryPage}
                />
              </>
            )}
          </section>
        ) : null}

        {/* Tab: Settings */}
        {activeTab === 'settings' ? (
          <section className="w-full pb-12 animate-fadeIn">
            <div className="mb-4">
              <h2 className="text-sm font-semibold text-text">
                {t('settings.title')}
              </h2>
              <p className="text-xs text-text-muted mt-0.5">
                {t('settings.subtitle')}
              </p>
            </div>

            <div className="w-full rounded-lg border border-border/40 bg-card px-6 py-5">
              <div>
                <h3 className="text-sm font-semibold text-text">
                  {t('settings.retention')}
                </h3>
                <p className="text-xs text-text-muted mt-0.5">
                  {t('settings.retentionDesc')}
                </p>
              </div>

              <div className="mt-5 space-y-4">
                <div className="flex items-center justify-between gap-6">
                  <span className="text-xs text-text">{t('settings.daysLabel')}</span>
                  <input
                    type="number"
                    min={1}
                    max={90}
                    value={config.retentionDays ?? 7}
                    onChange={(e) => void saveSettings({ retentionDays: Number(e.target.value) || 7 })}
                    className="w-24 bg-input border border-border/50 rounded-md px-2.5 py-1.5 text-sm text-right text-text focus:outline-none focus:border-text-muted/60"
                  />
                </div>
                <div className="flex items-center justify-between gap-6">
                  <span className="text-xs text-text">{t('settings.maxFilesLabel')}</span>
                  <input
                    type="number"
                    min={20}
                    max={1000}
                    value={config.maxSnapshots ?? 200}
                    onChange={(e) => void saveSettings({ maxSnapshots: Number(e.target.value) || 200 })}
                    className="w-24 bg-input border border-border/50 rounded-md px-2.5 py-1.5 text-sm text-right text-text focus:outline-none focus:border-text-muted/60"
                  />
                </div>
              </div>

              <p className="mt-5 text-[11px] text-text-muted">
                {t('settings.localNote')}
              </p>
            </div>
          </section>
        ) : null}
      </div>

      {/* Modals */}
      <AddEditMonitorModal
        key={isMonitorModalOpen ? (editingMonitor?.id || 'new') : 'monitor-modal-closed'}
        isOpen={isMonitorModalOpen}
        onClose={() => {
          setIsMonitorModalOpen(false)
          setEditingMonitor(null)
        }}
        cameras={displayedCameras}
        initialMonitor={editingMonitor}
        onSave={(updated) => {
          if (updated?.id) {
            setMonitors((prev) =>
              prev.map((m) => (m.id === updated.id ? { ...m, ...updated } : m))
            )
          }
          void poll()
        }}
      />

      <AddCameraModal
        isOpen={isModalOpen && isActive}
        isActive={isActive}
        initialTab={addCameraInitialTab}
        onClose={() => setIsModalOpen(false)}
        allCameras={allCamerasForModal}
        selectedCameraIds={activeSelectedIds}
        onConfirm={confirmAddCameras}
      />

      <EditCameraModal
        target={isActive ? editingTarget : null}
        onClose={() => setEditingTarget(null)}
        onSave={handleSaveEdit}
        onCacheCleared={handleCameraCacheCleared}
      />

      <ExpandedCameraModal
        key={expandedCamera ? expandedCamera.id : 'expanded-camera-closed'}
        camera={isActive ? expandedCamera : null}
        detections={detections}
        onDetections={handleDetections}
        onClose={() => {
          setExpandedCamera(null)
          setEditingZoneCameraId(null)
          if (ptzCamera) {
            setTimeout(() => {
              setPtzInitialPos(getPtzDefaultPosition(ptzCamera.id, false))
            }, 50)
          }
        }}
        onSnapshot={takeSnapshot}
        zone={expandedCamera ? config.detectionZones?.[expandedCamera.id] : null}
        showBoxes={expandedCamera ? config.showBoxes?.[expandedCamera.id] !== false : true}
        onToggleShowBoxes={expandedCamera ? () => void handleToggleShowBoxes(expandedCamera.id) : undefined}
        showZone={expandedCamera ? config.showZones?.[expandedCamera.id] !== false : true}
        onToggleShowZone={expandedCamera ? () => void handleToggleShowZones(expandedCamera.id) : undefined}
        onContextMenu={handleCameraContextMenu}
        hasActiveRecognition={expandedCamera ? findCameraMonitors(expandedCamera, monitors).some((m) => !m.paused) : false}
        hasRecognition={expandedCamera ? findCameraMonitors(expandedCamera, monitors).length > 0 : false}
        onToggleRecognition={expandedCamera ? () => void handleToggleRecognition(expandedCamera) : undefined}
        onEdit={expandedCamera ? () => void handleEditCamera(expandedCamera) : undefined}
        onCopyUrl={expandedCamera ? () => void handleCopyCameraUrl(expandedCamera) : undefined}
        onReload={expandedCamera ? () => handleReloadCamera() : undefined}
        onTogglePtz={expandedCamera ? () => handleTogglePtz(expandedCamera) : undefined}
        isPtzOpen={Boolean(ptzCamera && expandedCamera && ptzCamera.id === expandedCamera.id)}
        onCreateMonitor={expandedCamera ? () => {
          setEditingMonitor({
            id: '',
            cameraId: expandedCamera.id,
            cameraName: expandedCamera.name,
            triggers: []
          })
          setIsMonitorModalOpen(true)
        } : undefined}
        isEditingZone={expandedCamera ? editingZoneCameraId === expandedCamera.id : false}
        onToggleEditZone={() => expandedCamera && handleToggleEditZone(expandedCamera.id)}
        onSaveZone={(points) => expandedCamera && void handleSaveCameraZone(expandedCamera.id, points)}
        onClearZone={() => expandedCamera && void handleClearCameraZone(expandedCamera.id)}
        otherCameras={expandedCamera ? displayedCameras.filter((c) => c.id !== expandedCamera.id) : EMPTY_CAMERAS}
        onSelectCamera={handleSelectExpandedCamera}
        isPaused={expandedCamera ? isCameraPaused(expandedCamera.id, config.pausedCameras) : false}
        onTogglePause={expandedCamera ? () => void handleTogglePauseCamera(expandedCamera.id) : undefined}
      />

      <ExpandedPrintModal
        snap={expandedPrint}
        onClose={() => setExpandedPrint(null)}
        onDelete={handleDeletePrint}
        onShare={handleSharePrint}
        onContextMenu={handleSnapshotContextMenu}
        busy={busy}
      />

      {/* Standardized Context Menu */}
      {contextMenu ? (() => {
        const target = contextMenu.target
        const items = target.type === 'camera'
          ? (() => {
            const cameraMonitors = findCameraMonitors(target.camera, monitors)
            const hasActiveRecognition = cameraMonitors.some((m) => !m.paused)
            const isPausedCam = isCameraPaused(target.camera.id, config.pausedCameras)
            const viewItems: ContextMenuOption[] = [
              {
                id: 'boxes',
                label: config.showBoxes?.[target.camera.id] === false ? t('cameras.showBoxes') : t('cameras.hideBoxes'),
                onClick: () => void handleToggleShowBoxes(target.camera.id)
              },
              {
                id: 'zones',
                label: config.showZones?.[target.camera.id] === false ? t('cameras.showZone') : t('cameras.hideZone'),
                onClick: () => void handleToggleShowZones(target.camera.id)
              },
              {
                id: 'expand',
                label: expandedCamera?.id === target.camera.id ? t('cameras.restoreSize') : t('cameras.enlargeImage'),
                onClick: () => {
                  if (expandedCamera?.id === target.camera.id) {
                    setExpandedCamera(null)
                    setEditingZoneCameraId(null)
                  } else {
                    handleExpandCamera(target.camera)
                  }
                }
              },
              {
                id: 'recognition',
                label: hasActiveRecognition ? t('cameras.disableRecognition') : t('cameras.enableRecognition'),
                disabled: cameraMonitors.length === 0,
                onClick: () => void handleToggleRecognition(target.camera)
              }
            ]
            const actionsItems: ContextMenuOption[] = [
              {
                id: 'snapshot',
                label: t('cameras.takeSnapshot'),
                onClick: () => void takeSnapshot(target.camera.id)
              },
              {
                id: 'monitor',
                label: t('monitoring.addMonitor'),
                onClick: () => {
                  setEditingMonitor({
                    id: '',
                    cameraId: target.camera.id,
                    cameraName: target.camera.name,
                    triggers: []
                  })
                  setIsMonitorModalOpen(true)
                }
              },
              {
                id: 'reload',
                label: t('cameras.reload'),
                onClick: () => void handleReloadCamera()
              }
            ]
            const cameraItems: ContextMenuOption[] = [
              {
                id: 'edit',
                label: t('cameras.edit'),
                onClick: () => void handleEditCamera(target.camera)
              },
              {
                id: 'pause-video',
                label: isPausedCam ? t('cameras.resumeVideo') : t('cameras.pauseVideo'),
                onClick: () => void handleTogglePauseCamera(target.camera.id)
              },
              {
                id: 'zone',
                label:
                  config.detectionZones?.[target.camera.id] &&
                    config.detectionZones[target.camera.id].length >= 3
                    ? t('cameras.zoneEditActive')
                    : t('cameras.zoneDefine'),
                onClick: () => handleToggleEditZone(target.camera.id)
              },
              {
                id: 'copy-url',
                label: t('cameras.copyUrl'),
                onClick: () => void handleCopyCameraUrl(target.camera)
              },
              {
                id: 'remove',
                label: target.camera.source === 'ip' ? t('cameras.removeIpShort') : t('cameras.removeFromView'),
                danger: true,
                onClick: () => {
                  if (expandedCamera?.id === target.camera.id) {
                    setExpandedCamera(null)
                    setEditingZoneCameraId(null)
                  }
                  void handleRemoveCamera(target.camera.id)
                }
              }
            ]
            return [
              {
                id: 'group-camera',
                label: t('cameras.cameraGroup'),
                children: cameraItems
              },
              {
                id: 'group-view',
                label: t('cameras.viewGroup'),
                children: viewItems
              },
              {
                id: 'group-actions',
                label: t('cameras.actionsGroup'),
                children: actionsItems
              }
            ]
          })()
          : [
            {
              id: 'share',
              label: t('common.share'),
              shortcut: '',
              onClick: () => {
                setContextMenu(null)
                if (target.type === 'snapshot') {
                  void handleSharePrint(target.snap)
                } else {
                  void handleShareAlert(target.alert)
                }
              }
            },
            {
              id: 'copy',
              label: t('common.copy'),
              shortcut: 'Ctrl+C',
              onClick: () => void handleCopyImage(target.imgSrc)
            },
            {
              id: 'delete',
              label: t('common.delete'),
              shortcut: 'Del',
              danger: true,
              onClick: () => {
                void handleDeleteFromContextMenu(target)
              }
            }
          ]
        return (
          <ContextMenu
            x={contextMenu.x}
            y={contextMenu.y}
            onClose={() => setContextMenu(null)}
            items={items}
            minWidth={170}
          />
        )
      })() : null}

      {/* Expanded Alert Lightbox Modal */}
      {expandedAlert ? (
        <ExpandedAlertModal
          alert={expandedAlert}
          onClose={() => setExpandedAlert(null)}
          onShare={handleShareAlert}
          onContextMenu={handleAlertContextMenu}
        />
      ) : null}

      {/* Draggable PTZ Floating Overlay */}
      {ptzCamera && (
        <PtzControlCard
          cameraId={ptzCamera.id}
          cameraName={ptzCamera.name}
          initialPosition={ptzInitialPos}
          compact={ptzInitialPos?.compact}
          onClose={() => setPtzCamera(null)}
          t={t}
          sendCommand={command}
        />
      )}

      {/* Windows Style Notification Pill */}
      {copyToast ? (
        <div className="fixed bottom-6 right-6 z-[9999] bg-card text-text text-[12px] px-3 py-1.5 rounded-lg shadow-xl border border-border/60 animate-in fade-in slide-in-from-bottom-2 duration-150 flex items-center gap-2 select-none font-sans">
          <svg className="w-3.5 h-3.5 text-accent" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="20 6 9 17 4 12" />
          </svg>
          <span>{copyToast}</span>
        </div>
      ) : null}
    </div>
  )
}
