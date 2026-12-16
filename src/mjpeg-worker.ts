/**
 * MomAI Vision — MJPEG parser & decoder worker.
 *
 * Faz o fetch + parse do stream MJPEG (scan de boundaries) e a decodificação
 * JPEG (`createImageBitmap`) numa THREAD SEPARADA (Web Worker), fora da UI thread.
 *
 * O `ImageBitmap` decodificado é transferido com zero-cópia para o thread principal,
 * onde o canvas apenas executa um blit instantâneo (<0.1ms).
 */

import { extractJpegFrame, indexOfSeq } from './vision/mjpeg-parse'

type WorkerIncomingMessage =
  | { type: 'start'; url?: string }
  | { type: 'reset' }
  | { type: 'abort' }
  | { type: 'get_frame' }

type WorkerOutgoingMessage =
  | { type: 'bitmap'; bitmap: ImageBitmap; origW: number; origH: number }
  | { type: 'frame'; buffer: ArrayBuffer }
  | { type: 'get_frame_response'; buffer: ArrayBuffer | null }
  | { type: 'fps'; fps: number; kbs?: number }
  | { type: 'error'; message: string }
  | { type: 'ready' }

interface WorkerScope {
  postMessage(message: WorkerOutgoingMessage, transfer?: Transferable[]): void
  onmessage: ((e: MessageEvent<WorkerIncomingMessage>) => void) | null
}

const scope = self as unknown as WorkerScope

const MAX_EMIT_INTERVAL = 33 // ~30fps estável (cadência VSync contra rajadas de rede)
const BOUNDARY = new TextEncoder().encode('--frame\r\n')
const HEADER_END = new TextEncoder().encode('\r\n\r\n')
const DECODER = new TextDecoder('latin1')

let ac: AbortController | null = null
let isResetRequested = false
let currentFrame: Uint8Array | null = null // último frame do stream (para get_frame)
let lastFrame: Uint8Array | null = null // frame aguardando emissão (latest-wins)
let emitScheduled = false
let lastEmit = 0
let frameCount = 0
let bytesReceived = 0
let fpsTs = 0
let isDecoding = false
let hasEmittedFirstFrame = false
// Geração ativa do loop de stream. `start`/`abort` incrementam este token;
// qualquer callback/fetch/parse de uma geração antiga é descartado para que
// um start concorrente nunca deixe dois loops emitindo no mesmo worker.
let runGeneration = 0

function isCurrentGeneration(generation: number): boolean {
  return generation === runGeneration
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

async function emitLatest(generation: number): Promise<void> {
  if (!isCurrentGeneration(generation)) return
  emitScheduled = false
  if (!lastFrame) return
  const now = Date.now()
  if (hasEmittedFirstFrame) {
    const wait = lastEmit + MAX_EMIT_INTERVAL - now
    if (wait > 0) {
      emitScheduled = true
      setTimeout(() => void emitLatest(generation), wait)
      return
    }
  }
  hasEmittedFirstFrame = true
  lastEmit = now
  const frame = lastFrame
  lastFrame = null

  frameCount++
  const fpsNow = Date.now()
  if (fpsNow - fpsTs >= 1000) {
    const elapsedSec = Math.max(0.5, (fpsNow - fpsTs) / 1000)
    const measuredFps = Math.min(30, Math.round(frameCount / elapsedSec))
    const measuredKbs = Math.round((bytesReceived / elapsedSec) / 1024)
    scope.postMessage({ type: 'fps', fps: measuredFps, kbs: measuredKbs })
    frameCount = 0
    bytesReceived = 0
    fpsTs = fpsNow
  }

  if (typeof createImageBitmap === 'function') {
    isDecoding = true
    try {
      const blob = new Blob([frame as Uint8Array<ArrayBuffer>], { type: 'image/jpeg' })
      const bitmap = await createImageBitmap(blob)
      if (!isCurrentGeneration(generation)) {
        try { bitmap.close?.() } catch { }
        return
      }
      const origW = bitmap.width
      const origH = bitmap.height
      scope.postMessage({ type: 'bitmap', bitmap, origW, origH }, [bitmap])
      return
    } catch {
      // fallback para buffer transferable
    } finally {
      if (isCurrentGeneration(generation)) isDecoding = false
    }
  }

  if (!isCurrentGeneration(generation)) return
  const copy = frame.slice().buffer
  scope.postMessage({ type: 'frame', buffer: copy }, [copy])
}

function parse(buf: Uint8Array, generation: number): Uint8Array {
  let idx = indexOfSeq(buf, BOUNDARY)
  while (idx !== -1) {
    if (!isCurrentGeneration(generation)) return buf
    const after = idx + BOUNDARY.length
    const range = extractJpegFrame(buf, BOUNDARY, HEADER_END, (bytes) => DECODER.decode(bytes), after)
    if (!range) break
    if (range.end <= range.start) {
      buf = buf.subarray(range.end)
      idx = indexOfSeq(buf, BOUNDARY)
      continue
    }
    const frame = buf.subarray(range.start, range.end)
    lastFrame = frame
    currentFrame = frame
    if (!emitScheduled && !isDecoding) {
      const now = Date.now()
      if (!hasEmittedFirstFrame || now - lastEmit >= MAX_EMIT_INTERVAL) {
        void emitLatest(generation)
      } else {
        emitScheduled = true
        setTimeout(() => void emitLatest(generation), MAX_EMIT_INTERVAL - (now - lastEmit))
      }
    }
    buf = buf.subarray(range.end)
    idx = indexOfSeq(buf, BOUNDARY)
  }
  return buf
}

async function run(url: string, generation: number): Promise<void> {
  if (!isCurrentGeneration(generation)) return
  const activeUrl = url
  let failCount = 0

  while (isCurrentGeneration(generation)) {
    const controller = new AbortController()
    ac = controller
    let sessionActive = true
    let lastFrameTs = Date.now()

    let hasFirstFrame = false
    // Watchdog de inatividade: concede até 12s para o primeiro keyframe da câmera IP
    // (essencial em streams H.265 / HEVC), e 5s entre frames subsequentes.
    const watchdogTimer = setInterval(() => {
      if (!sessionActive || !isCurrentGeneration(generation)) {
        clearInterval(watchdogTimer)
        return
      }
      const timeoutMs = hasFirstFrame ? 5000 : 12000
      if (Date.now() - lastFrameTs > timeoutMs) {
        clearInterval(watchdogTimer)
        try { controller.abort() } catch { }
      }
    }, 1500)

    try {
      const res = await fetch(activeUrl, { signal: controller.signal, headers: { Accept: 'image/jpeg' } })
      if (!isCurrentGeneration(generation)) break
      if (!res.ok || !res.body) throw new Error(`Mjpeg stream HTTP ${res.status}`)
      const reader = res.body.getReader()
      const chunks: Uint8Array[] = []
      let pending: Uint8Array = new Uint8Array(0)
      const flushToU8 = (): Uint8Array => {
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

      failCount = 0

      for (;;) {
        const { done, value } = await reader.read()
        if (done || !isCurrentGeneration(generation)) break
        hasFirstFrame = true
        lastFrameTs = Date.now()
        if (value) {
          bytesReceived += value.byteLength
        }
        chunks.push(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))
        let joined: Uint8Array
        if (chunks.length === 1 && pending.length === 0) {
          joined = chunks[0]
          chunks.length = 0
        } else {
          joined = pending.length ? concatBytes(pending, flushToU8()) : flushToU8()
        }
        pending = parse(joined, generation)
        if (pending.length > 5 * 1024 * 1024) {
          pending = new Uint8Array(0)
        }
      }
    } catch (err) {
      if (!isCurrentGeneration(generation)) break
      const wasReset = isResetRequested
      isResetRequested = false
      if (!wasReset) {
        failCount++
        if (isCurrentGeneration(generation)) {
          scope.postMessage({
            type: 'error',
            message: `Reconectando câmera... (${err instanceof Error ? err.message : String(err)})`
          })
        }
      }
    } finally {
      sessionActive = false
      clearInterval(watchdogTimer)
    }

    if (!isCurrentGeneration(generation)) break

    // Backoff de reconexão suave (instantâneo se foi pedido de reset intencional)
    const delay = isResetRequested ? 0 : Math.min(2500, 600 * Math.pow(1.4, Math.min(failCount, 4)))
    isResetRequested = false
    if (delay > 0) {
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
}

scope.onmessage = (e: MessageEvent<WorkerIncomingMessage>) => {
  const msg = e.data
  if (msg.type === 'start') {
    runGeneration++
    const generation = runGeneration
    isResetRequested = false
    if (ac) {
      try { ac.abort() } catch { }
    }
    lastFrame = null
    currentFrame = null
    emitScheduled = false
    isDecoding = false
    lastEmit = 0
    frameCount = 0
    bytesReceived = 0
    fpsTs = 0
    hasEmittedFirstFrame = false
    void run(String(msg.url || ''), generation)
  } else if (msg.type === 'reset') {
    isResetRequested = true
    if (ac) {
      try { ac.abort() } catch { }
    }
  } else if (msg.type === 'abort') {
    runGeneration++
    isResetRequested = false
    if (ac) {
      try { ac.abort() } catch { }
    }
  } else if (msg.type === 'get_frame') {
    if (currentFrame) {
      const copy = currentFrame.slice().buffer
      scope.postMessage({ type: 'get_frame_response', buffer: copy }, [copy])
    } else {
      scope.postMessage({ type: 'get_frame_response', buffer: null })
    }
  }
}

scope.postMessage({ type: 'ready' })
