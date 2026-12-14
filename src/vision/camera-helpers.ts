import { credentialKey } from './rtsp-auth'
import type { MonitorTriggerInfo, TranslateFn } from '../monitoring-format'

export interface CameraInfo {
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

export interface AutomationWorkflowSnapshot {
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

export interface MonitorActionUI {
  id?: string
  target: string
  tool: string
  args?: Record<string, unknown>
}

export interface MonitorInfo {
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

/**
 * Compares two camera IDs, normalizing prefixes (`ip:` / `webcam:`) and
 * stripping embedded credentials before falling back to credential-key matching.
 */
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

/**
 * Formats a display label for a camera, shortening noisy USB device strings
 * (e.g. "USB2.0 PC CAMERA (1bcf:28c1)" -> "USB 2.0") and applying fallback text.
 */
export function formatCameraName(name?: string | null, source?: string, translate?: TranslateFn): string {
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
