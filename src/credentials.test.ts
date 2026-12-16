import { describe, it, expect, vi } from 'vitest'
import { scryptSync } from 'node:crypto'
import {
  credentialKey,
  decryptCredential,
  getCredential,
  loadCredentialMap,
  putCredential,
  removeCredential,
  type CredentialMap,
  type CredentialStorageBridge,
  type SecureStorageBridge
} from './credentials'

vi.mock('node:crypto', async () => {
  const actual = await vi.importActual<typeof import('node:crypto')>('node:crypto')
  return { ...actual, scryptSync: vi.fn(actual.scryptSync) }
})

const scryptMock = vi.mocked(scryptSync)

function memoryStorage(): CredentialStorageBridge & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>()
  return {
    data,
    get: async (key: string) => data.get(key) ?? null,
    set: async (key: string, value: unknown) => {
      data.set(key, value)
    }
  }
}

function fakeVault(): SecureStorageBridge & { secrets: Map<string, string> } {
  const secrets = new Map<string, string>()
  let seq = 0
  return {
    secrets,
    encrypt: async (plain: string) => {
      const id = `vault-${seq++}`
      secrets.set(id, plain)
      return id
    },
    decrypt: async (encryptedBase64: string) => secrets.get(encryptedBase64) ?? null
  }
}

describe('camera credentials', () => {
  it('strips credentials from the storage key', () => {
    expect(credentialKey('rtsp://admin:secret@192.168.0.4:554/onvif1')).toBe(
      'rtsp://192.168.0.4:554/onvif1'
    )
  })

  it('encrypts with the OS vault when available', async () => {
    const storage = memoryStorage()
    const vault = fakeVault()
    const map: CredentialMap = {}
    await putCredential(storage, vault, map, 'rtsp://cam.local/live', 'admin', 's3cret')

    const entry = map['rtsp://cam.local/live']
    expect(entry.vault).toBe(true)
    expect(entry.username).toBe('admin')
    expect(entry.payload.startsWith('vault-')).toBe(true)
    expect(entry.payload).not.toContain('s3cret')

    const restored = await getCredential(storage, vault, map, 'rtsp://cam.local/live')
    expect(restored).toEqual({ username: 'admin', password: 's3cret' })
  })

  it('falls back to AES-GCM with a per-installation key when the vault is absent', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const storage = memoryStorage()
    const map: CredentialMap = {}
    await putCredential(storage, undefined, map, 'rtsp://cam.local/live', 'admin', 's3cret')
    warn.mockRestore()

    const entry = map['rtsp://cam.local/live']
    expect(entry.vault).toBe(false)
    expect(entry.payload).not.toContain('s3cret')
    expect(typeof storage.data.get('camera_credentials_key')).toBe('string')

    const reloaded = await loadCredentialMap(storage)
    const restored = await getCredential(storage, undefined, reloaded, 'rtsp://cam.local/live')
    expect(restored).toEqual({ username: 'admin', password: 's3cret' })
  })

  it('caches the derived fallback key in memory across encrypt/decrypt operations', async () => {
    scryptMock.mockClear()
    const storage = memoryStorage()
    const map: CredentialMap = {}
    await putCredential(storage, undefined, map, 'rtsp://cam.local/live', 'admin', 's3cret')
    expect(scryptMock).toHaveBeenCalledTimes(1)

    const entry = map['rtsp://cam.local/live']
    const first = await decryptCredential(storage, undefined, entry)
    const second = await decryptCredential(storage, undefined, entry)
    expect(first).toBe('s3cret')
    expect(second).toBe('s3cret')
    expect(scryptMock).toHaveBeenCalledTimes(1)
  })

  it('returns null when the payload was tampered with', async () => {
    const storage = memoryStorage()
    const map: CredentialMap = {}
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await putCredential(storage, undefined, map, 'rtsp://cam.local/live', 'admin', 's3cret')
    warn.mockClear()
    const entry = { ...map['rtsp://cam.local/live'], payload: 'AAAA' }
    expect(await decryptCredential(storage, undefined, entry)).toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0].join(' '))).not.toContain('s3cret')
    warn.mockRestore()
  })

  it('removes a stored credential', async () => {
    const storage = memoryStorage()
    const map: CredentialMap = {}
    await putCredential(storage, undefined, map, 'rtsp://cam.local/live', 'admin', 's3cret')
    await removeCredential(storage, map, 'rtsp://cam.local/live')
    expect(await getCredential(storage, undefined, map, 'rtsp://cam.local/live')).toBeNull()
  })

  it('warns once when falling back to AES because the OS vault is absent or fails', async () => {
    vi.resetModules()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fresh = await import('./credentials')

    const storage = memoryStorage()
    const map: CredentialMap = {}
    await fresh.putCredential(storage, undefined, map, 'rtsp://cam.local/live', 'admin', 's3cret')
    await fresh.putCredential(storage, undefined, map, 'rtsp://cam2.local/live', 'admin', 'outro')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toMatch(/fallback/i)
    expect(String(warn.mock.calls[0].join(' '))).not.toContain('s3cret')

    const failingVault: SecureStorageBridge = {
      encrypt: async () => {
        throw new Error('vault indisponível')
      },
      decrypt: async () => null
    }
    await fresh.putCredential(memoryStorage(), failingVault, {}, 'rtsp://cam3.local/live', 'admin', 'segredo')
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('warns once on decrypt failure without leaking payload or password', async () => {
    vi.resetModules()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fresh = await import('./credentials')

    const storage = memoryStorage()
    expect(
      await fresh.decryptCredential(storage, undefined, {
        username: 'admin',
        payload: 'AAAA',
        vault: false
      })
    ).toBeNull()
    expect(
      await fresh.decryptCredential(storage, undefined, {
        username: 'admin',
        payload: 'BBBB',
        vault: true
      })
    ).toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
    const logged = warn.mock.calls.flat().join(' ')
    expect(logged).toMatch(/decryption failed/i)
    expect(logged).not.toContain('AAAA')
    expect(logged).not.toContain('admin')
    warn.mockRestore()
  })
})
