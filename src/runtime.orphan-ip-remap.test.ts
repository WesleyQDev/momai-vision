/**
 * Orphan IP camera reconciliation (QA-04).
 *
 * Scenario: the user configured exactly one IP camera and it was selected;
 * later the camera's address changed (DHCP), so `config.ipCameras` holds the
 * new URL while `selectedCameras` still references the old `ip:<old-url>` id.
 * Two runtime behaviors must rescue that orphan:
 *
 * 1. `remapOrphanIpCameraIds` (run during restore) rewrites the stale id in
 *    `selectedCameras` to the single unselected configured IP camera.
 * 2. `findCamera(oldId)` falls back to the single configured IP camera when
 *    the requested `ip:...` id matches nothing directly or by name.
 *
 * The test drives the real runtime through its public `init` entry point with
 * an in-memory fake bridge seeded with that config. No camera is contacted:
 * the host API URL points at a dead port and the periodic sync intervals are
 * stubbed out below.
 */
import { describe, it, expect, vi, afterAll } from 'vitest'

// Point host HTTP calls at a closed port BEFORE importing the runtime (its
// API base URL is read from the env at module load) so background sync fails
// fast instead of probing a real host.
process.env.MOMAI_API_URL = 'http://127.0.0.1:1'

const OLD_IP_ID = 'ip:http://192.168.0.99:8080/video'
const NEW_IP_URL = 'http://192.168.0.20:8080/video'
const NEW_IP_ID = `ip:${NEW_IP_URL}`

function makeFakeBridge() {
  const storage = new Map<string, unknown>([
    [
      'config',
      {
        ipCameras: [{ id: NEW_IP_ID, name: 'Portão', url: NEW_IP_URL }],
        selectedCameras: [OLD_IP_ID]
      }
    ],
    ['monitors', null],
    ['ptz_endpoints', null]
  ])
  return {
    storage,
    bridge: {
      log: () => {},
      sendEvent: () => {},
      sendStructuredResponse: () => {},
      storage: {
        get: async (key: string) => (storage.has(key) ? storage.get(key) : null),
        set: async (key: string, value: unknown) => {
          storage.set(key, value)
        },
        delete: async (key: string) => {
          storage.delete(key)
        }
      },
      loadAsset: async () => ({ bytes: new Uint8Array(), text: '' }),
      saveFile: async (relativePath: string) => ({ ok: true, path: relativePath })
    }
  }
}

describe('Orphan IP camera reconciliation', () => {
  // `init` starts 5s/10s periodic sync intervals inside ensureInitialized;
  // stub them out so this in-process test does not keep the runner alive or
  // fire host syncs against the dead API URL.
  const intervalSpy = vi.spyOn(globalThis, 'setInterval').mockReturnValue(0 as unknown as ReturnType<typeof setInterval>)

  afterAll(() => {
    intervalSpy.mockRestore()
  })

  it('remaps the orphan selected id and falls back to the single configured IP camera', async () => {
    const { findCamera, init } = await import('./runtime')
    const { storage, bridge } = makeFakeBridge()

    await init(bridge as unknown as Parameters<typeof init>[0])

    // (1) Restore reconciles selectedCameras: old DHCP id -> configured id.
    await vi.waitFor(
      () => {
        const config = storage.get('config') as { selectedCameras?: string[] }
        expect(config.selectedCameras).toEqual([NEW_IP_ID])
      },
      { timeout: 5000, interval: 25 }
    )

    // (2) findCamera resolves the stale ip: id to the only IP camera.
    const fallback = findCamera(OLD_IP_ID)
    expect(fallback?.id).toBe(NEW_IP_ID)
    expect(fallback?.source).toBe('ip')

    // Direct hits still work, and non-IP unknowns never fall back.
    expect(findCamera(NEW_IP_ID)?.id).toBe(NEW_IP_ID)
    expect(findCamera('')).toBeUndefined()
    expect(findCamera('webcam:missing-device')).toBeUndefined()
  }, 15000)
})
