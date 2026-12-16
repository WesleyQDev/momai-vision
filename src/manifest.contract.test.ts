/**
 * Contract tests for manifest.json (QA-02).
 *
 * These tests pin the manifest against the real runtime/UI contract without
 * importing runtime.ts (which has process-level side effects):
 * - tool names are extracted statically from the `const tools = { ... }` map
 *   in src/runtime.ts (single source of truth for dispatch names);
 * - tool/permission/argument schemas are validated recursively;
 * - assets, READMEs and locale files referenced or shipped by the extension
 *   must exist locally;
 * - event payload fields and the show_overlay action mirror the runtime.
 */
import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

function readJson(relativePath: string): any {
  return JSON.parse(readFileSync(resolve(root, relativePath), 'utf8'))
}

function exists(relativePath: string): boolean {
  return existsSync(resolve(root, relativePath))
}

const manifest = readJson('manifest.json')
const pkg = readJson('package.json')
const runtimeSource = readFileSync(resolve(root, 'src/runtime.ts'), 'utf8')

const tools: any[] = manifest.tools
const toolsByName = new Map<string, any>(tools.map((tool) => [tool.name, tool]))

const VALID_JSON_TYPES = new Set([
  'string',
  'number',
  'integer',
  'boolean',
  'array',
  'object'
])

function validateParameterSchema(schema: any, path: string, errors: string[]): void {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    errors.push(`${path}: schema must be an object`)
    return
  }
  const types: string[] = Array.isArray(schema.type) ? schema.type : [schema.type]
  if (types.length === 0 || types.some((type) => typeof type !== 'string' || !VALID_JSON_TYPES.has(type))) {
    errors.push(`${path}: invalid type ${JSON.stringify(schema.type)}`)
    return
  }
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.length === 0)) {
    errors.push(`${path}: enum must be a non-empty array`)
  }
  const hasArray = types.includes('array')
  const hasObject = types.includes('object')
  if (hasArray) {
    if (!schema.items || typeof schema.items !== 'object' || Array.isArray(schema.items)) {
      errors.push(`${path}: array schema must declare items`)
    } else {
      validateParameterSchema(schema.items, `${path}[]`, errors)
    }
  }
  if (hasObject) {
    const properties = schema.properties
    if (properties !== undefined && (!properties || typeof properties !== 'object' || Array.isArray(properties))) {
      errors.push(`${path}: properties must be an object map`)
    }
    if (properties && typeof properties === 'object' && !Array.isArray(properties)) {
      for (const [key, child] of Object.entries(properties)) {
        validateParameterSchema(child, `${path}.${key}`, errors)
      }
      if (Array.isArray(schema.required)) {
        for (const requiredKey of schema.required) {
          if (!Object.prototype.hasOwnProperty.call(properties, requiredKey)) {
            errors.push(`${path}: required field "${requiredKey}" is not declared in properties`)
          }
        }
      }
    } else if (Array.isArray(schema.required) && schema.required.length > 0) {
      errors.push(`${path}: required fields declared without properties`)
    }
    if (
      schema.additionalProperties !== undefined &&
      typeof schema.additionalProperties === 'object' &&
      schema.additionalProperties !== null &&
      !Array.isArray(schema.additionalProperties)
    ) {
      validateParameterSchema(schema.additionalProperties, `${path}.*`, errors)
    }
  }
}

function extractRuntimeToolNames(): string[] {
  // Static extraction avoids executing the worker bundle (top-level process
  // listeners and hardware/network side effects). The tools map is a flat
  // object whose entries are `name: handler` pairs.
  const mapMatch = runtimeSource.match(/^const tools\s*:\s*Record<.*>\s*=\s*\{([\s\S]*?)^\}/m)
  if (!mapMatch) return []
  return [...mapMatch[1].matchAll(/^\s*([a-z][a-z0-9_]*)\s*:\s*(tool[A-Za-z0-9_]+)\s*,?\s*$/gm)].map(
    (match) => match[1]
  )
}

describe('manifest contract: tools and permissions', () => {
  it('matches the runtime tools map name-for-name', () => {
    const runtimeTools = extractRuntimeToolNames()
    expect(runtimeTools.length).toBeGreaterThan(0)
    expect(new Set(runtimeTools).size).toBe(runtimeTools.length)
    const manifestTools = tools.map((tool) => tool.name)
    expect(new Set(manifestTools).size).toBe(manifestTools.length)
    expect([...manifestTools].sort()).toEqual([...runtimeTools].sort())
    expect(runtimeTools).toContain('get_ptz_presets')
  })

  it('declares valid permissions for every tool with sensitive tools asking', () => {
    const askTools = new Set([
      'control_ptz',
      'capture_snapshot',
      'update_monitoring',
      'pause_monitoring',
      'resume_monitoring',
      'stop_monitoring'
    ])
    const allowReadTools = new Set([
      'list_cameras',
      'show_snapshot',
      'list_snapshots',
      'show_overlay',
      'get_status'
    ])

    for (const tool of tools) {
      expect(typeof tool.name, 'tool name').toBe('string')
      expect(tool.name, `tool name format: ${tool.name}`).toMatch(/^[a-z][a-z0-9_]{1,63}$/)
      expect(typeof tool.description, `description of ${tool.name}`).toBe('string')
      expect(tool.description.trim().length, `description of ${tool.name}`).toBeGreaterThan(0)
      expect(['allow', 'ask', 'deny'], `permission of ${tool.name}`).toContain(tool.permission)
      expect(tool.parameters?.type, `parameters type of ${tool.name}`).toBe('object')
      expect(Array.isArray(Object.keys(tool.parameters?.properties || {})), `properties of ${tool.name}`).toBe(
        true
      )

      if (tool.uiOnly) {
        expect(tool.permission, `uiOnly tool ${tool.name} must allow`).toBe('allow')
      } else if (askTools.has(tool.name)) {
        expect(tool.permission, `sensitive tool ${tool.name} must ask`).toBe('ask')
      } else if (allowReadTools.has(tool.name)) {
        expect(tool.permission, `read/overlay tool ${tool.name} must allow`).toBe('allow')
      } else {
        throw new Error(`unclassified non-uiOnly tool: ${tool.name}`)
      }
    }

    const nonUiOnly = tools.filter((tool) => !tool.uiOnly).map((tool) => tool.name).sort()
    expect(nonUiOnly).toEqual([...askTools, ...allowReadTools].sort())
  })

  it('validates every tool argument schema recursively', () => {
    const errors: string[] = []
    for (const tool of tools) {
      validateParameterSchema(tool.parameters, `${tool.name}.parameters`, errors)
    }
    expect(errors).toEqual([])
  })

  it('uses allow + uiOnly and real argument schemas for internal UI tools', () => {
    const expectedUiOnly: Record<string, string[]> = {
      configure: [
        'retentionDays',
        'maxSnapshots',
        'ipCameras',
        'selectedCameras',
        'pausedCameras',
        'sendActions',
        'detectionZones',
        'showBoxes',
        'showZones'
      ],
      frame_pump: ['cameraId', 'jpegBase64'],
      clear_alerts: [],
      clear_camera_cache: ['cameraId', 'cameraName', 'url', 'resetAll'],
      clear_snapshots: [],
      delete_alert: ['alertId', 'ts', 'cameraId'],
      delete_snapshot: ['snapshotId', 'id'],
      discover_cameras: ['timeoutMs'],
      get_camera_credentials: ['url'],
      get_frame: ['cameraId'],
      list_alerts: ['limit'],
      reload_camera: ['cameraId', 'cameraName'],
      start_monitoring: [
        'cameraId',
        'camera',
        'name',
        'triggers',
        'schedule',
        'cooldownSec',
        'notify',
        'label',
        'actions'
      ],
      warm_webcam: ['cameraId'],
      get_ptz_presets: ['cameraId', 'camera', 'name']
    }

    const uiOnlyTools = tools.filter((tool) => tool.uiOnly)
    expect(uiOnlyTools.map((tool) => tool.name).sort()).toEqual(Object.keys(expectedUiOnly).sort())

    for (const tool of uiOnlyTools) {
      expect(tool.permission, `${tool.name} permission`).toBe('allow')
      expect(tool.uiOnly, `${tool.name} uiOnly`).toBe(true)
      expect(tool.parameters?.type, `${tool.name} parameters.type`).toBe('object')
      const properties = tool.parameters?.properties
      expect(properties && typeof properties === 'object' && !Array.isArray(properties), `${tool.name} properties`).toBe(
        true
      )
      const expectedKeys = expectedUiOnly[tool.name]
      for (const key of expectedKeys) {
        expect(properties, `${tool.name} must declare "${key}"`).toHaveProperty(key)
      }
      if (expectedKeys.length > 0) {
        expect(Object.keys(properties).length, `${tool.name} should expose real properties`).toBeGreaterThan(0)
      } else {
        expect(Object.keys(properties), `${tool.name} is a no-arg command`).toHaveLength(0)
      }
      for (const required of tool.parameters.required || []) {
        expect(properties, `${tool.name} required "${required}" must be declared`).toHaveProperty(required)
      }
    }
  })

  it('declares warmup/move and camera aliases on control_ptz', () => {
    const tool = toolsByName.get('control_ptz')
    expect(tool).toBeTruthy()
    const action = tool.parameters.properties.action
    expect(action.type).toBe('string')
    expect(action.enum).toContain('warmup')
    expect(action.enum).toContain('move')
    expect(action.enum).toContain('step')
    expect(tool.parameters.properties.camera?.type).toBe('string')
    expect(tool.parameters.properties.name?.type).toBe('string')
    expect(tool.parameters.required || []).not.toContain('camera')
    expect(tool.parameters.required || []).not.toContain('name')
  })

  it('declares list_cameras flags and get_ptz_presets as a uiOnly tool', () => {
    const listCameras = toolsByName.get('list_cameras')
    expect(listCameras.parameters.properties.all?.type).toBe('boolean')
    expect(listCameras.parameters.properties.includeDiscovered?.type).toBe('boolean')
    expect(listCameras.parameters.required || []).not.toContain('all')
    expect(listCameras.parameters.required || []).not.toContain('includeDiscovered')

    const presets = toolsByName.get('get_ptz_presets')
    expect(presets.uiOnly).toBe(true)
    expect(presets.permission).toBe('allow')
    expect(presets.parameters.properties.cameraId?.type).toBe('string')
    expect(presets.parameters.properties.camera?.type).toBe('string')
    expect(presets.parameters.properties.name?.type).toBe('string')
    expect(presets.parameters.required || []).toEqual([])
  })
})

describe('manifest contract: events, actions and runtime permissions', () => {
  it('declares every runtime vision_alert field', () => {
    const fields = manifest.eventTypes?.vision_alert?.fields
    expect(fields && typeof fields === 'object').toBe(true)
    const expectedFields = [
      'cameraId',
      'canonicalCameraId',
      'camera',
      'cameraName',
      'monitorId',
      'monitorLabel',
      'className',
      'triggeredBy',
      'triggeredByDetail',
      'confidence',
      'boxes',
      'snapshotId',
      'description',
      'ts',
      'actions',
      'imageDataUri',
      'annotatedImageDataUri',
      'tts'
    ]
    for (const field of expectedFields) {
      expect(fields, `vision_alert must declare "${field}"`).toHaveProperty(field)
    }
    expect(fields.cameraId.type).toBe('string')
    expect(fields.canonicalCameraId.type).toBe('string')
    expect(fields.camera.type).toBe('string')
    expect(fields.triggeredByDetail.type).toBe('string')
    expect(fields.monitorId.type).toBe('string')
    expect(fields.monitorLabel.type).toBe('string')
    expect(fields.confidence.type).toBe('number')
    expect(fields.boxes.type).toBe('array')
    expect(fields.boxes.items?.type).toBe('object')
    expect(fields.snapshotId.type).toBe('string')
    for (const [name, field] of Object.entries<any>(fields)) {
      expect(typeof field.label, `field ${name} label`).toBe('string')
      expect(field.label.trim().length, `field ${name} label`).toBeGreaterThan(0)
      expect(typeof field.type, `field ${name} type`).toBe('string')
    }
  })

  it('aligns the show_overlay action inputSchema with the show_overlay tool', () => {
    const action = manifest.capabilities?.actions?.find((item: any) => item.id === 'show_overlay')
    const tool = toolsByName.get('show_overlay')
    expect(action).toBeTruthy()
    expect(tool).toBeTruthy()
    expect(action.inputSchema).toEqual(tool.parameters)
    for (const key of [
      'cameraId',
      'cameraName',
      'description',
      'imageDataUri',
      'boxes',
      'includeBoxes',
      'showBoxes',
      'tts'
    ]) {
      expect(action.inputSchema.properties, `action show_overlay must expose "${key}"`).toHaveProperty(key)
    }
  })

  it('declares the permissions used by the worker runtime', () => {
    const permissions: string[] = manifest.permissions || []
    for (const permission of [
      'camera',
      'network',
      'process',
      'shell',
      'filesystem:read',
      'filesystem:write'
    ]) {
      expect(permissions, `manifest.permissions must include ${permission}`).toContain(permission)
    }
  })
})

describe('manifest contract: storage and retention', () => {
  it('declares snapshots 7 days and alerts 90 days with real storage keys', () => {
    const storage = manifest.storage
    expect(storage && typeof storage === 'object' && !Array.isArray(storage)).toBe(true)
    const collections: any[] = storage.collections || []
    expect(collections.find((entry) => entry.name === 'snapshots')?.retentionDays).toBe(7)
    expect(collections.find((entry) => entry.name === 'alerts')?.retentionDays).toBe(90)

    const locations: string[] = storage.locations || []
    const joined = locations.join('\n')
    for (const expected of [
      'snapshots/*.jpg',
      'extension.db',
      'config',
      'monitors',
      'camera_credentials',
      'camera_credentials_key',
      'ptz_endpoints',
      'rtsp_cooldown'
    ]) {
      expect(locations.some((location) => location.includes(expected)), `storage.locations must mention ${expected}`).toBe(
        true
      )
    }
    expect(joined).not.toContain('cameras.json')
  })
})

describe('manifest contract: local references and versions', () => {
  it('keeps package and manifest version/sdk metadata consistent', () => {
    expect(manifest.id).toBe('momai-vision')
    expect(manifest.id).toBe(pkg.name)
    expect(manifest.version).toBe(pkg.version)
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+(?:[-+].+)?$/)
    expect(manifest.sdkVersion).toBe(1)
    expect(manifest.sdkVersion).toBe(pkg.momai?.sdkVersion)
    expect(pkg.momai?.sdk).toBe('momai:sdk')
  })

  it('has all referenced READMEs, locale files and local icons/assets', () => {
    const expectedLocales = ['pt-BR', 'en-US', 'es', 'fr', 'de', 'it']
    expect(Object.keys(manifest.locales || {}).sort()).toEqual([...expectedLocales].sort())
    expect(Object.keys(manifest.readme || {}).sort()).toEqual([...expectedLocales].sort())

    for (const locale of expectedLocales) {
      const copy = manifest.locales[locale]
      expect(typeof copy?.name, `${locale} name`).toBe('string')
      expect(typeof copy?.description, `${locale} description`).toBe('string')
      expect(typeof copy?.category, `${locale} category`).toBe('string')
      expect(Array.isArray(copy?.tags) && copy.tags.length > 0, `${locale} tags`).toBe(true)
      expect(exists(`locales/${locale}.json`), `locales/${locale}.json must exist`).toBe(true)
      expect(() => readJson(`locales/${locale}.json`)).not.toThrow()
    }

    for (const [locale, file] of Object.entries<string>(manifest.readme || {})) {
      expect(file, `${locale} readme must be local`).not.toMatch(/^https?:/i)
      expect(exists(file), `${locale} readme ${file} must exist`).toBe(true)
    }
    for (const file of [
      'README.md',
      'README.pt-BR.md',
      'README.es.md',
      'README.fr.md',
      'README.de.md',
      'README.it.md'
    ]) {
      expect(exists(file), `${file} must exist`).toBe(true)
    }
    expect(Object.values<string>(manifest.readme || {})).not.toContain('README.en-US.md')

    const localFileFields = ['icon', 'app_icon', 'sidebar_icon', 'sidebar_icon_essential']
    for (const key of localFileFields) {
      const value = manifest[key]
      if (typeof value !== 'string' || !value.trim()) continue
      if (value.trim().startsWith('<svg')) continue
      expect(value, `${key} must not be a remote URL`).not.toMatch(/^https?:/i)
      expect(exists(value), `${key} file ${value} must exist`).toBe(true)
    }
    if (typeof manifest.icon_bg === 'string') {
      const bg = manifest.icon_bg.trim()
      const isColorOrGradient = bg.startsWith('#') || /^(?:linear|radial|conic)-gradient\(/.test(bg)
      if (!isColorOrGradient) {
        expect(bg, 'icon_bg must not be a remote URL').not.toMatch(/^https?:/i)
        expect(exists(bg), `icon_bg file ${bg} must exist`).toBe(true)
      }
    }

    for (const widget of manifest.ui?.widgets || []) {
      for (const preview of widget.galleryPreview || []) {
        if (preview.type !== 'image' || !preview.src) continue
        expect(preview.src, 'widget preview must not be remote').not.toMatch(/^https?:/i)
        expect(exists(preview.src), `widget preview ${preview.src} must exist`).toBe(true)
      }
    }
  })
})
