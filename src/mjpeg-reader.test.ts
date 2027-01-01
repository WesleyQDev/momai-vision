// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMjpegReader } from './page'

function makeMjpegChunk(jpegBytes: number[]): Uint8Array {
  const header = new TextEncoder().encode(
    `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpegBytes.length}\r\n\r\n`
  )
  const footer = new TextEncoder().encode('\r\n--frame\r\n')
  const out = new Uint8Array(header.length + jpegBytes.length + footer.length)
  out.set(header, 0)
  out.set(jpegBytes, header.length)
  out.set(footer, header.length + jpegBytes.length)
  return out
}

describe('createMjpegReader', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('removes the abort listener after each reconnect attempt (no leak)', async () => {
    const ac = new AbortController()
    const addSpy = vi.spyOn(ac.signal, 'addEventListener')
    const removeSpy = vi.spyOn(ac.signal, 'removeEventListener')

    let attempts = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      attempts++
      if (attempts >= 2) {
        ac.abort()
      }
      throw new Error('temporary network failure')
    }))

    const onError = vi.fn()
    createMjpegReader('http://127.0.0.1/stream', { onFrame: vi.fn(), onError }, ac.signal)

    await new Promise((r) => setTimeout(r, 1200))

    expect(attempts).toBeGreaterThanOrEqual(2)
    expect(onError).toHaveBeenCalled()
    expect(removeSpy.mock.calls.length).toBe(addSpy.mock.calls.length)
  })

  it('emits complete JPEG frames parsed from multipart chunks', async () => {
    const ac = new AbortController()
    const jpeg = [0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]
    const chunk = makeMjpegChunk(jpeg)

    let delivered = false
    vi.stubGlobal('fetch', vi.fn(async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!delivered) {
            delivered = true
            controller.enqueue(chunk)
          }
        }
      })
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'multipart/x-mixed-replace; boundary=frame' }
      })
    }))

    const received: Uint8Array[] = []
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        ac.abort()
        reject(new Error('timed out waiting for MJPEG frame'))
      }, 2000)
      createMjpegReader(
        'http://127.0.0.1/stream',
        {
          onFrame: (frame) => {
            received.push(new Uint8Array(frame))
            clearTimeout(timer)
            ac.abort()
            resolve()
          },
          onError: (err) => {
            clearTimeout(timer)
            ac.abort()
            reject(err)
          }
        },
        ac.signal
      )
    })

    expect(received.length).toBe(1)
    expect(Array.from(received[0])).toEqual(jpeg)
  })
})
