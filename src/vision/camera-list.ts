export interface CameraListEntry {
  id: string
  name: string
  source: string
  online: boolean
  monitors: number
  connecting?: boolean
  lastError?: string
  url?: string
  fmp4Url?: string
  fmp4Mime?: string
}

function sameCameraEntry(a: CameraListEntry, b: CameraListEntry): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.source === b.source &&
    a.online === b.online &&
    a.monitors === b.monitors &&
    a.connecting === b.connecting &&
    a.lastError === b.lastError &&
    a.url === b.url &&
    a.fmp4Url === b.fmp4Url &&
    a.fmp4Mime === b.fmp4Mime
  )
}

/**
 * Reuses the previous camera objects (and array) when the poll returned the
 * same data. Camera cards and live-stream effects depend on object identity,
 * so replacing every camera on each 5s poll restarts streams and workers even
 * when nothing changed.
 */
export function mergeCameraList<T extends CameraListEntry>(
  prev: readonly T[],
  next: readonly T[]
): T[] {
  if (prev.length !== next.length) return next as T[]

  const byId = new Map(prev.map((camera) => [camera.id, camera]))
  let changed = false
  const merged = next.map((camera, index) => {
    const previous = byId.get(camera.id)
    if (previous && sameCameraEntry(previous, camera)) {
      if (prev[index] !== previous) changed = true
      return previous as T
    }
    changed = true
    return camera
  })

  return changed ? merged : (prev as T[])
}
