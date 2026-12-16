import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface FakeScope {
  postMessage: (message: any, transfer?: Transferable[]) => void
  onmessage: ((e: MessageEvent<any>) => void) | null
}

const encoder = new TextEncoder()

function makePart(payload: Uint8Array): Uint8Array {
  const boundary = encoder.encode('--frame\r\n')
  const header = encoder.encode(
    `Content-Type: image/jpeg\r\nContent-Length: ${payload.length}\r\n\r\n`
  )
  const out = new Uint8Array(boundary.length + header.length + payload.length)
  out.set(boundary, 0)
  out.set(header, boundary.length)
  out.set(payload, boundary.length + header.length)
  return out
}

function openStreamResponse(part: Uint8Array): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(part)
    }
  })
  return new Response(body, { status: 200 })
}

function abortablePendingFetch(init?: RequestInit): Promise<Response> {
  return new Promise((_, reject) => {
    const signal = init?.signal
    const fail = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    if (!signal) return
    if (signal.aborted) fail()
    else signal.addEventListener('abort', fail, { once: true })
  })
}

describe('mjpeg-worker generation token (RT-03)', () => {
  let scope: FakeScope
  let messages: any[]
  let originalSelf: any

  beforeEach(() => {
    vi.resetModules()
    messages = []
    scope = {
      postMessage: (message) => {
        messages.push(message)
      },
      onmessage: null
    }
    originalSelf = (globalThis as any).self
    ;(globalThis as any).self = scope
  })

  afterEach(() => {
    if (typeof originalSelf === 'undefined') delete (globalThis as any).self
    else (globalThis as any).self = originalSelf
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('only the latest start generation emits frames and old loops stop cleanly', async () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0x00, 0x11, 0xff, 0xd9])
    const fetchCalls: Array<{ url: string; init?: RequestInit }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        fetchCalls.push({ url, init })
        if (fetchCalls.length === 1) return abortablePendingFetch(init)
        return Promise.resolve(openStreamResponse(makePart(jpeg)))
      })
    )

    await import('./mjpeg-worker')
    expect(scope.onmessage).toBeTypeOf('function')

    scope.onmessage!({ data: { type: 'start', url: 'http://cam/one' } } as any)
    await Promise.resolve()
    scope.onmessage!({ data: { type: 'start', url: 'http://cam/two' } } as any)
    await new Promise((resolve) => setTimeout(resolve, 30))

    const frames = messages.filter((m) => m.type === 'frame')
    expect(frames).toHaveLength(1)
    expect(new Uint8Array(frames[0].buffer)).toEqual(jpeg)
    // Old generation must not report reconnect errors or open another fetch loop.
    expect(messages.filter((m) => m.type === 'error')).toHaveLength(0)
    expect(fetchCalls).toHaveLength(2)
    expect(fetchCalls[0].init?.signal?.aborted).toBe(true)

    messages = []
    scope.onmessage!({ data: { type: 'get_frame' } } as any)
    const getResp = messages.find((m) => m.type === 'get_frame_response')
    expect(getResp).toBeTruthy()
    expect(new Uint8Array(getResp.buffer)).toEqual(jpeg)

    scope.onmessage!({ data: { type: 'abort' } } as any)
  })
})
