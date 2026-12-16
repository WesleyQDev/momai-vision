import { postCommand } from './widgetStream'

// Canonical implementation lives in widgetStream (shared typed postCommand);
// re-exported here so existing callers/tests keep importing from this module.
export { captureWidgetFrame } from './widgetStream'

export interface WidgetSnapshot {
  cameraName: string
  className: string
  triggeredBy: string
  timestamp: number
  image: string
}

export async function fetchLastWidgetSnapshot(): Promise<WidgetSnapshot | null> {
  const data = await postCommand('list_snapshots', { limit: 1 })
  const list: any[] = data?.snapshots ?? []
  if (list.length === 0) return null
  const top = list[0]
  return {
    cameraName: String(top.cameraName ?? top.camera ?? 'Camera'),
    className: String(top.className ?? top.label ?? 'detection'),
    triggeredBy: String(top.triggeredBy ?? top.trigger ?? ''),
    timestamp: Number(top.ts ?? top.timestamp ?? Date.now()),
    image: String(top.imageDataUri ?? top.annotatedImageDataUri ?? '')
  }
}
