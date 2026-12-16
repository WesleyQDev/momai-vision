/**
 * Integration test: YOLO11n detection runs headless through the CV engine
 * subprocess (dist/cv/engine.cjs). Requires `pnpm build` first.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { encode } from 'jpeg-js'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const ENGINE_PATH = path.join(root, 'dist', 'cv', 'engine.cjs')

/**
 * Fail-fast prerequisite check (QA-03): without a prior `pnpm build` the
 * suite used to hang until the 90s engine-ready timeout with an opaque
 * message. Report every missing build output up front instead.
 */
const REQUIRED_BUILD_OUTPUTS = [
  ENGINE_PATH,
  path.join(root, 'dist', 'cv', 'ort-wasm-simd-threaded.wasm'),
  path.join(root, 'dist', 'cv', 'ort-wasm-simd-threaded.mjs'),
  path.join(root, 'dist', 'models', 'yolo11s.onnx')
]

function assertBuildOutputsPresent(): void {
  const missing = REQUIRED_BUILD_OUTPUTS.filter((file) => !existsSync(file))
  if (missing.length > 0) {
    const relative = missing.map((file) => `  - ${path.relative(root, file)}`)
    throw new Error(
      `CV engine integration prerequisites are missing; run \`pnpm build\` first.\nMissing:\n${relative.join('\n')}`
    )
  }
}

function makeFixtureJpeg(): string {
  const width = 320
  const height = 240
  const data = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      const gradient = (x / width) * 255
      data[i] = gradient
      data[i + 1] = 128
      data[i + 2] = 255 - gradient
      data[i + 3] = 255
    }
  }
  const jpeg = encode({ data, width, height }, 85)
  return Buffer.from(jpeg.data).toString('base64')
}

describe('CV engine (YOLO11n headless)', () => {
  let child: ChildProcess
  let nextId = 1
  const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()

  function send(type: string, payload: Record<string, unknown> = {}): Promise<unknown> {
    const id = `t${nextId++}`
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      child.send({ type, id, ...payload })
    })
  }

  beforeAll(async () => {
    assertBuildOutputsPresent()
    child = spawn(process.execPath, [ENGINE_PATH], { stdio: ['pipe', 'pipe', 'pipe', 'ipc'] })
    child.on('message', (msg: unknown) => {
      const m = msg as { id?: string }
      if (m.id && pending.has(m.id)) {
        const entry = pending.get(m.id)!
        pending.delete(m.id)
        entry.resolve(msg)
      }
    })
    await new Promise<void>((resolve, reject) => {
      // O 'ready' só é enviado APÓS o load do WASM+modelo (ver src/engine.ts) —
      // pode levar ~10-60s em máquinas lentas.
      const timer = setTimeout(() => reject(new Error('engine ready timeout')), 90000)
      child.on('message', (msg: unknown) => {
        if ((msg as { type?: string }).type === 'ready') {
          clearTimeout(timer)
          resolve()
        }
      })
    })
  }, 120000)

  afterAll(() => {
    try {
      child.send({ type: 'shutdown' })
    } catch {}
  })

  it(
    'detects on a synthetic frame and returns normalized COCO boxes',
    async () => {
      type DetectResult = {
        boxes: Array<{ className: string; confidence: number; x1: number; y1: number; x2: number; y2: number }>
        ms?: number
        error?: string
      }
      const fixture = makeFixtureJpeg()
      const result = (await send('detect', { jpegBase64: fixture })) as DetectResult
      expect(result.error).toBeUndefined()
      expect(Array.isArray(result.boxes)).toBe(true)
      // The engine always reports inference time on success — assert it
      // unconditionally instead of only when present (QA-04: a conditional
      // assert passes vacuously when the field disappears).
      expect(typeof result.ms).toBe('number')
      expect(result.ms).toBeGreaterThan(0)
      for (const box of result.boxes) {
        expect(typeof box.className).toBe('string')
        expect(box.className).toBeTruthy()
        expect(box.confidence).toBeGreaterThan(0)
        expect(box.confidence).toBeLessThanOrEqual(1)
        expect(box.x1).toBeGreaterThanOrEqual(0)
        expect(box.y1).toBeGreaterThanOrEqual(0)
        expect(box.x1).toBeLessThanOrEqual(1)
        expect(box.y1).toBeLessThanOrEqual(1)
        expect(box.x2).toBeGreaterThanOrEqual(box.x1)
        expect(box.y2).toBeGreaterThanOrEqual(box.y1)
        expect(box.x2).toBeLessThanOrEqual(1)
        expect(box.y2).toBeLessThanOrEqual(1)
      }
      // Repeatability: the same frame through the loaded session must yield
      // identical boxes. The gradient fixture legitimately produces zero
      // detections, so "some box exists" cannot be asserted — an identical
      // second inference proves the WASM session really ran twice.
      const again = (await send('detect', { jpegBase64: fixture })) as DetectResult
      expect(again.error).toBeUndefined()
      expect(typeof again.ms).toBe('number')
      expect(again.ms).toBeGreaterThan(0)
      expect(again.boxes).toEqual(result.boxes)
    },
    60000
  )

  it(
    'errors clearly on invalid input',
    async () => {
      const result = (await send('detect', { jpegBase64: 'not-a-jpeg' })) as { error?: string }
      expect(result.error).toBeTruthy()
    },
    60000
  )
})
