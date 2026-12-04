import { describe, expect, it } from 'vitest'
import { mergeCameraList, type CameraListEntry } from './camera-list'

const camera = (overrides: Partial<CameraListEntry> = {}): CameraListEntry => ({
  id: 'ip:cam-1',
  name: 'Camera 1',
  source: 'ip',
  online: true,
  monitors: 0,
  ...overrides
})

describe('mergeCameraList', () => {
  it('keeps the previous array when every camera is unchanged', () => {
    const previous = [camera()]
    const next = [camera()]

    expect(mergeCameraList(previous, next)).toBe(previous)
  })

  it('reuses unchanged objects when another camera changes', () => {
    const first = camera({ id: 'ip:a' })
    const second = camera({ id: 'ip:b' })
    const previous = [first, second]
    const next = [camera({ id: 'ip:a' }), camera({ id: 'ip:b', online: false })]

    const merged = mergeCameraList(previous, next)

    expect(merged).not.toBe(previous)
    expect(merged[0]).toBe(first)
    expect(merged[1]).not.toBe(second)
    expect(merged[1].online).toBe(false)
  })

  it('returns the next list when its length changes', () => {
    const previous = [camera()]
    const next = [camera(), camera({ id: 'ip:cam-2' })]

    expect(mergeCameraList(previous, next)).toBe(next)
  })

  it('returns a new array when the order changes', () => {
    const first = camera({ id: 'ip:a' })
    const second = camera({ id: 'ip:b' })
    const previous = [first, second]
    const next = [second, first]

    const merged = mergeCameraList(previous, next)

    expect(merged).not.toBe(previous)
    expect(merged[0]).toBe(second)
    expect(merged[1]).toBe(first)
  })
})
