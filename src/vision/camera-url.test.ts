import { describe, it, expect } from 'vitest'
import {
  validateCameraUrl,
  assertCameraUrlSafe,
  fetchCameraUrlSafe,
  readResponseBytesWithLimit,
  ResponseBodyLimitError,
  MAX_SNAPSHOT_BODY_BYTES,
  type LookupFn
} from './camera-url'

describe('validateCameraUrl (síncrono — esquema + literal)', () => {
  it('permite http/https e rtsp', () => {
    expect(validateCameraUrl('http://192.168.0.5:8080/video').ok).toBe(true)
    expect(validateCameraUrl('https://cam.garagem.local/stream').ok).toBe(true)
    expect(validateCameraUrl('rtsp://admin:pass@192.168.0.5:554/stream1').ok).toBe(true)
    expect(validateCameraUrl('http://10.0.0.5:8080/video').ok).toBe(true)
    expect(validateCameraUrl('http://172.16.5.5:8080/video').ok).toBe(true)
  })

  it('permite RTSP com senha contendo caractere codificado (%23)', () => {
    expect(validateCameraUrl('rtsp://admin:Aa91650039%23@192.168.0.4:554/onvif1').ok).toBe(true)
  })

  it('rejeita esquemas não suportados (file:, ftp:, data:, gopher:)', () => {
    expect(validateCameraUrl('file:///etc/passwd').ok).toBe(false)
    expect(validateCameraUrl('ftp://192.168.0.5/video').ok).toBe(false)
    expect(validateCameraUrl('data:text/html;base64,xxx').ok).toBe(false)
    expect(validateCameraUrl('gopher://192.168.0.5/').ok).toBe(false)
  })

  it('bloqueia loopback e link-local/metadata', () => {
    expect(validateCameraUrl('http://127.0.0.1:8080/video').ok).toBe(false)
    expect(validateCameraUrl('http://127.0.0.2:8080/video').ok).toBe(false)
    expect(validateCameraUrl('http://169.254.169.254/latest/meta-data/').ok).toBe(false)
    expect(validateCameraUrl('http://169.254.0.5/snapshot.jpg').ok).toBe(false)
    expect(validateCameraUrl('http://[::1]:8080/video').ok).toBe(false)
  })

  it('bloqueia hostname localhost e variações com ponto/subdomínio', () => {
    expect(validateCameraUrl('http://localhost:8080/video').ok).toBe(false)
    expect(validateCameraUrl('http://localhost.localdomain/stream').ok).toBe(false)
    expect(validateCameraUrl('http://localhost.:8080/video').ok).toBe(false)
    expect(validateCameraUrl('http://localhost.localdomain./stream').ok).toBe(false)
    expect(validateCameraUrl('http://camera.localhost:8080/video').ok).toBe(false)
    expect(validateCameraUrl('http://foo.localhost./video').ok).toBe(false)
  })

  it('bloqueia IPv6 mapeado, fe80::/10 completo, fc00::/7 e loopback mapeado', () => {
    expect(validateCameraUrl('http://[::ffff:127.0.0.1]:8080/video').ok).toBe(false)
    expect(validateCameraUrl('http://[::ffff:7f00:1]:8080/video').ok).toBe(false)
    expect(validateCameraUrl('rtsp://[::ffff:7f00:1]:554/onvif1').ok).toBe(false)
    expect(validateCameraUrl('http://[::ffff:169.254.169.254]/latest/meta-data/').ok).toBe(false)
    expect(validateCameraUrl('http://[::ffff:a9fe:a9fe]/latest/meta-data/').ok).toBe(false)
    expect(validateCameraUrl('http://[fe80::1]/').ok).toBe(false)
    expect(validateCameraUrl('http://[fe90::1]/').ok).toBe(false)
    expect(validateCameraUrl('http://[febf::1]/').ok).toBe(false)
    expect(validateCameraUrl('http://[fc00::1]/').ok).toBe(false)
    expect(validateCameraUrl('http://[fd00:ec2::254]/').ok).toBe(false)
    expect(validateCameraUrl('http://[fd12:3456::1]/').ok).toBe(false)
    expect(validateCameraUrl('http://[ff02::1]/').ok).toBe(false)
    // IPv6 público/global não é bloqueado pelo validador de SSRF.
    expect(validateCameraUrl('http://[2001:db8::1]/video').ok).toBe(true)
  })

  it('rejeita URLs inválidas e vazias', () => {
    expect(validateCameraUrl('').ok).toBe(false)
    expect(validateCameraUrl('not a url').ok).toBe(false)
    expect(validateCameraUrl('192.168.0.5').ok).toBe(false)
  })

  it('rejeita IPs reservados/multicast', () => {
    expect(validateCameraUrl('http://0.0.0.0:8080/video').ok).toBe(false)
    expect(validateCameraUrl('http://224.0.0.1:8080/video').ok).toBe(false)
    expect(validateCameraUrl('http://240.0.0.1:8080/video').ok).toBe(false)
  })
})

describe('assertCameraUrlSafe (com resolução de hostname)', () => {
  const resolveTo =
    (addresses: Array<{ address: string; family: number }>): LookupFn =>
    async () => addresses

  it('rejeita hostname que resolve para link-local/metadata', async () => {
    const result = await assertCameraUrlSafe('http://metadata.internal/', resolveTo([
      { address: '169.254.169.254', family: 4 },
      { address: '10.0.0.5', family: 4 }
    ]))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain('169.254.169.254')
  })

  it('rejeita hostname que resolve para loopback', async () => {
    const result = await assertCameraUrlSafe('http://intranet.local/video', resolveTo([
      { address: '127.0.0.1', family: 4 }
    ]))
    expect(result.ok).toBe(false)
  })

  it('permite hostname que resolve para IP privado da LAN', async () => {
    const result = await assertCameraUrlSafe('http://cam.garagem.local/video', resolveTo([
      { address: '192.168.1.10', family: 4 },
      { address: '10.0.0.8', family: 4 }
    ]))
    expect(result.ok).toBe(true)
  })

  it('tolera hostname que não resolve (sem risco SSRF — a conexão falha)', async () => {
    const failing: LookupFn = async () => {
      throw new Error('ENOTFOUND')
    }
    expect((await assertCameraUrlSafe('http://nao-existe.local/video', failing)).ok).toBe(true)
  })

  it('permite RTSP com senha codificada sem DNS', async () => {
    const lookupSpy: LookupFn = async () => {
      throw new Error('DNS must not be called for IP literals')
    }
    expect(
      (await assertCameraUrlSafe('rtsp://admin:Aa91650039%23@192.168.0.4:554/onvif1', lookupSpy)).ok
    ).toBe(true)
  })

  it('não faz DNS para literais de IP', async () => {
    let called = false
    const lookupSpy: LookupFn = async () => {
      called = true
      return []
    }
    expect((await assertCameraUrlSafe('http://192.168.0.5:8080/video', lookupSpy)).ok).toBe(true)
    expect((await assertCameraUrlSafe('http://169.254.169.254/', lookupSpy)).ok).toBe(false)
    expect(called).toBe(false)
  })

  it('rejeita hostname que resolve para IPv6 mapeado/fe80/fc00', async () => {
    const mapped = await assertCameraUrlSafe(
      'http://camera.internal/video',
      resolveTo([{ address: '::ffff:127.0.0.1', family: 6 }])
    )
    expect(mapped.ok).toBe(false)
    const linkLocal = await assertCameraUrlSafe(
      'http://camera.internal/video',
      resolveTo([{ address: 'fe90::1', family: 6 }])
    )
    expect(linkLocal.ok).toBe(false)
    const ula = await assertCameraUrlSafe(
      'http://camera.internal/video',
      resolveTo([{ address: 'fd12:3456::1', family: 6 }])
    )
    expect(ula.ok).toBe(false)
  })
})

describe('fetchCameraUrlSafe (redirect manual + revalidação)', () => {
  it('rejeita URL inicial bloqueada sem chamar fetch', async () => {
    let calls = 0
    const fetchImpl = (async () => {
      calls++
      return new Response('ok', { status: 200 })
    }) as typeof fetch
    await expect(
      fetchCameraUrlSafe('http://127.0.0.1/snapshot.jpg', {}, { fetchImpl })
    ).rejects.toThrow(/bloqueada/)
    expect(calls).toBe(0)
  })

  it('segue redirect no mesmo host revalidando o Location', async () => {
    const calls: Array<{ url: string; redirect?: RequestRedirect }> = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, redirect: init?.redirect })
      if (calls.length === 1) {
        return new Response(null, { status: 302, headers: { location: '/snapshot2.jpg' } })
      }
      return new Response('jpeg', { status: 200 })
    }) as typeof fetch
    const result = await fetchCameraUrlSafe(
      'http://192.168.0.50:8080/snapshot.jpg',
      { headers: { Authorization: 'Basic abc' } },
      { fetchImpl }
    )
    expect(result.response.ok).toBe(true)
    expect(result.finalUrl).toBe('http://192.168.0.50:8080/snapshot2.jpg')
    expect(calls).toHaveLength(2)
    expect(calls.every((c) => c.redirect === 'manual')).toBe(true)
  })

  it('bloqueia redirect para loopback/metadata', async () => {
    let calls = 0
    const fetchImpl = (async () => {
      calls++
      return new Response(null, {
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' }
      })
    }) as typeof fetch
    await expect(
      fetchCameraUrlSafe('http://192.168.0.50:8080/snapshot.jpg', {}, { fetchImpl })
    ).rejects.toThrow(/redirecionamento bloqueado/)
    expect(calls).toBe(1)
  })

  it('proíbe redirect cross-host mesmo para outro IP privado', async () => {
    const fetchImpl = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'http://192.168.0.99:8080/snapshot.jpg' }
      })) as typeof fetch
    await expect(
      fetchCameraUrlSafe('http://192.168.0.50:8080/snapshot.jpg', {}, { fetchImpl })
    ).rejects.toThrow(/host diferente/)
  })

  it('limita a quantidade de redirecionamentos', async () => {
    const fetchImpl = (async (input: RequestInfo | URL) =>
      new Response(null, {
        status: 302,
        headers: { location: String(input) }
      })) as typeof fetch
    await expect(
      fetchCameraUrlSafe('http://192.168.0.50/snapshot.jpg', {}, { fetchImpl, maxRedirects: 2 })
    ).rejects.toThrow(/Muitos redirecionamentos/)
  })
})

describe('readResponseBytesWithLimit (teto de corpo)', () => {
  it('lê resposta abaixo do limite', async () => {
    const res = new Response(new Uint8Array([1, 2, 3]))
    expect(Array.from(await readResponseBytesWithLimit(res, 10))).toEqual([1, 2, 3])
  })

  it('rejeita resposta acima do limite por streaming', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(6))
        controller.enqueue(new Uint8Array(6))
        controller.close()
      }
    })
    const res = new Response(stream)
    await expect(readResponseBytesWithLimit(res, 10)).rejects.toBeInstanceOf(ResponseBodyLimitError)
  })

  it('rejeita por content-length antes de ler e cancela o corpo', async () => {
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(4))
      },
      cancel() {
        cancelled = true
      }
    })
    const res = new Response(stream, { headers: { 'content-length': '999999' } })
    await expect(readResponseBytesWithLimit(res, 10)).rejects.toBeInstanceOf(ResponseBodyLimitError)
    expect(cancelled).toBe(true)
  })

  it('usa teto padrão de 5MB para snapshots', () => {
    expect(MAX_SNAPSHOT_BODY_BYTES).toBe(5 * 1024 * 1024)
  })
})