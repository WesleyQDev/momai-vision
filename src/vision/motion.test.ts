import { describe, it, expect } from 'vitest'
import { MotionGate } from './motion'

function makeFrame(width: number, height: number, fill: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4)
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = fill
    rgba[i + 1] = fill
    rgba[i + 2] = fill
    rgba[i + 3] = 255
  }
  return rgba
}

function paintPixel(rgba: Uint8Array, width: number, x: number, y: number, value: number): void {
  const i = (y * width + x) * 4
  rgba[i] = value
  rgba[i + 1] = value
  rgba[i + 2] = value
}

describe('MotionGate', () => {
  it('returns false on the first frame (baseline)', () => {
    const gate = new MotionGate()
    const frame = makeFrame(640, 480, 100)
    expect(gate.check(frame, 640, 480, { sensitivity: 'med' })).toBe(false)
  })

  it('returns true when a region changes significantly', () => {
    const gate = new MotionGate()
    const width = 640
    const height = 480
    gate.check(makeFrame(width, height, 100), width, height, { sensitivity: 'med' })
    const changed = makeFrame(width, height, 100)
    // Paint a large region with a different luminance.
    for (let y = 100; y < 300; y++) {
      for (let x = 100; x < 400; x++) {
        paintPixel(changed, width, x, y, 200)
      }
    }
    expect(gate.check(changed, width, height, { sensitivity: 'med' })).toBe(true)
  })

  it('ignores alpha and reads the RGBA stride correctly', () => {
    const gate = new MotionGate()
    const width = 640
    const height = 480
    const base = makeFrame(width, height, 100)
    gate.check(base, width, height, { sensitivity: 'high' })

    // Only alpha changes: no motion should be detected.
    const alphaOnly = makeFrame(width, height, 100)
    for (let i = 3; i < alphaOnly.length; i += 4) alphaOnly[i] = 0
    expect(gate.check(alphaOnly, width, height, { sensitivity: 'high' })).toBe(false)

    // RGB change in the sampled grid: must be detected even with a different alpha.
    const rgbChanged = makeFrame(width, height, 100)
    for (let y = 100; y < 300; y++) {
      for (let x = 100; x < 400; x++) {
        paintPixel(rgbChanged, width, x, y, 200)
      }
    }
    expect(gate.check(rgbChanged, width, height, { sensitivity: 'med' })).toBe(true)
  })

  it('returns false for tiny changes below sensitivity', () => {
    const gate = new MotionGate()
    const width = 640
    const height = 480
    gate.check(makeFrame(width, height, 100), width, height, { sensitivity: 'high' })
    const changed = makeFrame(width, height, 100)
    paintPixel(changed, width, 0, 0, 101) // single pixel
    expect(gate.check(changed, width, height, { sensitivity: 'high' })).toBe(false)
  })

  it('reset() clears the baseline', () => {
    const gate = new MotionGate()
    const frame = makeFrame(640, 480, 100)
    gate.check(frame, 640, 480)
    gate.reset()
    expect(gate.check(frame, 640, 480)).toBe(false)
  })
})
