import { describe, expect, it, vi } from 'vitest'
import http from 'node:http'
import https from 'node:https'
import { EventEmitter } from 'node:events'
import {
  directionToVelocity,
  createWsSecurityHeader,
  wrapSoapEnvelope,
  buildContinuousMoveEnvelope,
  buildStopEnvelope,
  buildGotoHomeEnvelope,
  buildGetPresetsEnvelope,
  buildGotoPresetEnvelope,
  buildGetStatusEnvelope,
  parseOnvifProfiles,
  parseOnvifPresets,
  parseCapabilitiesEndpoints,
  parsePtzStatus,
  clampStepDurationMs,
  resolvePtzCandidateUrls,
  validateOnvifServiceUrl,
  sanitizeCachedEndpoint,
  sanitizeOnvifErrorText,
  sendOnvifSoap,
  resolveOrProbePtzEndpoint,
  setPtzCachedEndpoint,
  getAllPtzCachedEndpoints,
  dispatchPtzCommand,
  fetchPtzPresets,
  clearPtzCache,
  ONVIF_MAX_RESPONSE_BYTES
} from './onvif-ptz'

describe('ONVIF PTZ Module', () => {
  it('converte direções para vetores de velocidade corretos', () => {
    expect(directionToVelocity('up', 0.6)).toEqual({ x: 0, y: 0.6 })
    expect(directionToVelocity('down', 0.6)).toEqual({ x: 0, y: -0.6 })
    expect(directionToVelocity('left', 0.8)).toEqual({ x: -0.8, y: 0 })
    expect(directionToVelocity('right', 0.8)).toEqual({ x: 0.8, y: 0 })
    expect(directionToVelocity('zoom_in', 0.5)).toEqual({ x: 0, y: 0, zoom: 0.5 })
    expect(directionToVelocity('zoom_out', 0.5)).toEqual({ x: 0, y: 0, zoom: -0.5 })
  })

  it('gera cabeçalho WS-Security com hash SHA-1 válido', () => {
    const fixedNonce = Buffer.from('0123456789abcdef')
    const fixedDate = new Date('2026-10-24T12:00:00.000Z')
    const header = createWsSecurityHeader('admin', '123456', fixedDate, fixedNonce)

    expect(header).toContain('<wsse:Username>admin</wsse:Username>')
    expect(header).toContain('<wsse:Password Type=')
    expect(header).toContain('<wsse:Nonce EncodingType=')
    expect(header).toContain('<wsu:Created>2026-10-24T12:00:00.000Z</wsu:Created>')
  })

  it('retorna cabeçalho vazio se não houver usuário', () => {
    expect(createWsSecurityHeader('', '')).toBe('')
    expect(createWsSecurityHeader(undefined, '123')).toBe('')
  })

  it('monta envelope ContinuousMove com profileToken e velocidade', () => {
    const xml = buildContinuousMoveEnvelope({
      profileToken: 'IPCProfilesToken0',
      velocity: { x: 0.5, y: -0.5 },
      username: 'admin',
      password: 'pass'
    })

    expect(xml).toContain('<tptz:ContinuousMove>')
    expect(xml).toContain('<tptz:ProfileToken>IPCProfilesToken0</tptz:ProfileToken>')
    expect(xml).toContain('x="0.5" y="-0.5"')
    expect(xml).toContain('<wsse:Username>admin</wsse:Username>')
  })

  it('monta envelope ContinuousMove com timeout para passo rápido', () => {
    const xml = buildContinuousMoveEnvelope({
      profileToken: 'IPCProfilesToken0',
      velocity: { x: 0.7, y: 0 },
      timeout: 0.35
    })

    expect(xml).toContain('<tptz:ContinuousMove>')
    expect(xml).toContain('<tptz:Timeout>PT0.35S</tptz:Timeout>')
  })

  it('monta envelope Stop para interromper movimento', () => {
    const xml = buildStopEnvelope({
      profileToken: 'IPCProfilesToken0',
      panTilt: true,
      zoom: true
    })

    expect(xml).toContain('<tptz:Stop>')
    expect(xml).toContain('<tptz:ProfileToken>IPCProfilesToken0</tptz:ProfileToken>')
    expect(xml).toContain('<tptz:PanTilt>true</tptz:PanTilt>')
  })

  it('monta envelope GotoHomePosition para reposição do PTZ', () => {
    const xml = buildGotoHomeEnvelope({
      profileToken: 'IPCProfilesToken0'
    })

    expect(xml).toContain('<tptz:GotoHomePosition>')
    expect(xml).toContain('<tptz:ProfileToken>IPCProfilesToken0</tptz:ProfileToken>')
  })

  it('monta envelope GetStatus para ler a posição PTZ', () => {
    const xml = buildGetStatusEnvelope({ profileToken: 'IPCProfilesToken0' })
    expect(xml).toContain('<tptz:GetStatus>')
    expect(xml).toContain('<tptz:ProfileToken>IPCProfilesToken0</tptz:ProfileToken>')
  })

  it('limita a duração do passo a uma faixa segura', () => {
    expect(clampStepDurationMs(undefined)).toBe(500)
    expect(clampStepDurationMs(0)).toBe(500)
    expect(clampStepDurationMs(50)).toBe(100)
    expect(clampStepDurationMs(750)).toBe(750)
    expect(clampStepDurationMs(999999)).toBe(5000)
  })

  it('extrai pan/tilt/zoom e MoveStatus do GetStatusResponse', () => {
    const xml = `
      <s:Envelope><s:Body><tptz:GetStatusResponse><tptz:PTZStatus>
        <tt:Position>
          <tt:PanTilt x="0.25" y="-0.1" space="http://www.onvif.org/ver10/tptz/PanTiltSpaces/PositionGenericSpace"/>
          <tt:Zoom x="0.4"/>
        </tt:Position>
        <tt:MoveStatus><tt:PanTilt>IDLE</tt:PanTilt><tt:Zoom>IDLE</tt:Zoom></tt:MoveStatus>
      </tptz:PTZStatus></tptz:GetStatusResponse></s:Body></s:Envelope>`

    expect(parsePtzStatus(xml)).toEqual({
      position: {
        pan: 0.25,
        tilt: -0.1,
        zoom: 0.4,
        space: 'http://www.onvif.org/ver10/tptz/PanTiltSpaces/PositionGenericSpace'
      },
      moveStatus: { panTilt: 'IDLE', zoom: 'IDLE' }
    })
  })

  it('retorna null quando a câmera não reporta Position', () => {
    expect(parsePtzStatus('<tptz:GetStatusResponse><tptz:PTZStatus/></tptz:GetStatusResponse>')).toBeNull()
    expect(parsePtzStatus('')).toBeNull()
  })

  it('monta envelopes de GetPresets e GotoPreset para locais salvos', () => {
    const getXml = buildGetPresetsEnvelope({ profileToken: 'IPCProfilesToken0' })
    expect(getXml).toContain('<tptz:GetPresets>')

    const gotoXml = buildGotoPresetEnvelope({
      profileToken: 'IPCProfilesToken0',
      presetToken: 'Preset_Portao'
    })
    expect(gotoXml).toContain('<tptz:GotoPreset>')
    expect(gotoXml).toContain('<tptz:PresetToken>Preset_Portao</tptz:PresetToken>')
  })

  it('extrai tokens de perfis ONVIF do XML de resposta', () => {
    const mockXml = `
      <trt:GetProfilesResponse>
        <trt:Profiles token="IPCProfilesToken0" fixed="true">
          <tt:Name>MainStream</tt:Name>
        </trt:Profiles>
        <trt:Profiles token="IPCProfilesToken1" fixed="true">
          <tt:Name>SubStream</tt:Name>
        </trt:Profiles>
      </trt:GetProfilesResponse>
    `
    const profiles = parseOnvifProfiles(mockXml)
    expect(profiles).toEqual(['IPCProfilesToken0', 'IPCProfilesToken1'])
  })

  it('extrai endpoints de PTZ e Media da resposta do GetCapabilities', () => {
    const mockXml = `
      <tds:GetCapabilitiesResponse>
        <tds:Capabilities>
          <tt:Media><tt:XAddr>http://192.168.0.3:5000/onvif/ptz_service</tt:XAddr></tt:Media>
          <tt:PTZ><tt:XAddr>http://192.168.0.3:5000/onvif/deviceio_service</tt:XAddr></tt:PTZ>
        </tds:Capabilities>
      </tds:GetCapabilitiesResponse>
    `
    const endpoints = parseCapabilitiesEndpoints(mockXml)
    expect(endpoints.ptzUrl).toBe('http://192.168.0.3:5000/onvif/deviceio_service')
    expect(endpoints.mediaUrl).toBe('http://192.168.0.3:5000/onvif/ptz_service')
  })

  it('extrai presets do XML de resposta do GetPresets', () => {
    const mockXml = `
      <tptz:GetPresetsResponse>
        <tptz:Preset token="1">
          <tt:Name>Portão de Entrada</tt:Name>
        </tptz:Preset>
        <tptz:Preset token="2">
          <tt:Name>Garagem</tt:Name>
        </tptz:Preset>
      </tptz:GetPresetsResponse>
    `
    const presets = parseOnvifPresets(mockXml)
    expect(presets).toEqual([
      { token: '1', name: 'Portão de Entrada' },
      { token: '2', name: 'Garagem' }
    ])
  })

  it('resolve URLs candidatas com base no host', () => {
    const urls = resolvePtzCandidateUrls('192.168.0.50')
    expect(urls).toContain('http://192.168.0.50:5000/onvif/device_service')
    expect(urls).toContain('http://192.168.0.50:8000/onvif/device_service')
    expect(urls).toContain('http://192.168.0.50:80/onvif/device_service')
  })

  it('despacha comandos move e stop mockando http.request', async () => {
    clearPtzCache()
    const mockResponseXml = '<s:Envelope><s:Body><tptz:ContinuousMoveResponse/></s:Body></s:Envelope>'

    const spy = vi.spyOn(http, 'request').mockImplementation((options: any, callback: any) => {
      const res = new EventEmitter() as any
      res.statusCode = 200
      res.resume = vi.fn()
      process.nextTick(() => {
        if (callback) callback(res)
        res.emit('data', Buffer.from(mockResponseXml))
        res.emit('end')
      })
      const req = new EventEmitter() as any
      req.write = vi.fn()
      req.end = vi.fn(() => {
        process.nextTick(() => req.emit('finish'))
      })
      req.destroy = vi.fn()
      return req
    })

    try {
      const result = await dispatchPtzCommand({
        host: '192.168.0.50',
        action: 'move',
        direction: 'up',
        customServiceUrl: 'http://192.168.0.50:5000/onvif/deviceio_service'
      })
      expect(result.ok).toBe(true)
      expect(result.action).toBe('move')

      const stopResult = await dispatchPtzCommand({
        host: '192.168.0.50',
        action: 'stop',
        customServiceUrl: 'http://192.168.0.50:5000/onvif/deviceio_service'
      })
      expect(stopResult.ok).toBe(true)
      expect(stopResult.action).toBe('stop')
    } finally {
      spy.mockRestore()
    }
  })

  it('executa passo com parada automática e devolve a posição', async () => {
    clearPtzCache()
    const bodies: string[] = []
    const moveXml = '<s:Envelope><s:Body><tptz:ContinuousMoveResponse/></s:Body></s:Envelope>'
    const statusXml = `
      <s:Envelope><s:Body><tptz:GetStatusResponse><tptz:PTZStatus>
        <tt:Position><tt:PanTilt x="0.5" y="0.2"/><tt:Zoom x="0.1"/></tt:Position>
        <tt:MoveStatus><tt:PanTilt>IDLE</tt:PanTilt></tt:MoveStatus>
      </tptz:PTZStatus></tptz:GetStatusResponse></s:Body></s:Envelope>`

    const spy = vi.spyOn(http, 'request').mockImplementation((_options: any, callback: any) => {
      const req = new EventEmitter() as any
      req.write = vi.fn((xml: string) => bodies.push(xml))
      req.end = vi.fn(() => {
        process.nextTick(() => req.emit('finish'))
      })
      req.destroy = vi.fn()
      const res = new EventEmitter() as any
      res.statusCode = 200
      res.resume = vi.fn()
      process.nextTick(() => {
        if (callback) callback(res)
        const last = bodies[bodies.length - 1] || ''
        res.emit('data', Buffer.from(last.includes('GetStatus') ? statusXml : moveXml))
        res.emit('end')
      })
      return req
    })

    try {
      const result = await dispatchPtzCommand({
        host: '192.168.0.50',
        action: 'step',
        direction: 'right',
        durationMs: 50,
        customServiceUrl: 'http://192.168.0.50:5000/onvif/deviceio_service'
      })

      expect(result.ok).toBe(true)
      expect(result.action).toBe('step')
      expect(result.durationMs).toBe(100)
      expect(result.stopped).toBe(true)
      expect(result.position).toMatchObject({ pan: 0.5, tilt: 0.2, zoom: 0.1 })
      // The step must start the move but never leave the motor running.
      expect(bodies.filter((xml) => xml.includes('<tptz:ContinuousMove>'))).toHaveLength(2)
      expect(bodies.some((xml) => xml.includes('<tptz:GetStatus>'))).toBe(true)
    } finally {
      spy.mockRestore()
    }
  })

  it('lê a posição absoluta via action status', async () => {
    clearPtzCache()
    const statusXml = `
      <s:Envelope><s:Body><tptz:GetStatusResponse><tptz:PTZStatus>
        <tt:Position><tt:PanTilt x="-0.3" y="0.15"/><tt:Zoom x="0"/></tt:Position>
      </tptz:PTZStatus></tptz:GetStatusResponse></s:Body></s:Envelope>`

    const spy = vi.spyOn(http, 'request').mockImplementation((_options: any, callback: any) => {
      const res = new EventEmitter() as any
      res.statusCode = 200
      process.nextTick(() => {
        if (callback) callback(res)
        res.emit('data', Buffer.from(statusXml))
        res.emit('end')
      })
      const req = new EventEmitter() as any
      req.write = vi.fn()
      req.end = vi.fn()
      req.destroy = vi.fn()
      return req
    })

    try {
      const result = await dispatchPtzCommand({
        host: '192.168.0.50',
        action: 'status',
        customServiceUrl: 'http://192.168.0.50:5000/onvif/deviceio_service'
      })
      expect(result.ok).toBe(true)
      expect(result.position).toMatchObject({ pan: -0.3, tilt: 0.15, zoom: 0 })
    } finally {
      spy.mockRestore()
    }
  })

  it('busca presets da câmera com sucesso mockando http.request', async () => {
    clearPtzCache()
    const mockXml = `
      <s:Envelope>
        <s:Body>
          <tptz:GetPresetsResponse>
            <tptz:Preset token="10"><tt:Name>Piscina</tt:Name></tptz:Preset>
          </tptz:GetPresetsResponse>
        </s:Body>
      </s:Envelope>`

    const spy = vi.spyOn(http, 'request').mockImplementation((options: any, callback: any) => {
      const res = new EventEmitter() as any
      res.statusCode = 200
      process.nextTick(() => {
        if (callback) callback(res)
        res.emit('data', Buffer.from(mockXml))
        res.emit('end')
      })
      const req = new EventEmitter() as any
      req.write = vi.fn()
      req.end = vi.fn()
      req.destroy = vi.fn()
      return req
    })

    try {
      const res = await fetchPtzPresets(
        '192.168.0.50'
      )
      expect(res.ok).toBe(true)
      expect(res.presets).toEqual([{ token: '10', name: 'Piscina' }])
    } finally {
      spy.mockRestore()
    }
  })

  it('valida XAddr ONVIF contra o host configurado e esquema', () => {
    expect(validateOnvifServiceUrl('http://192.168.0.3:5000/onvif/ptz', '192.168.0.3').ok).toBe(true)
    expect(validateOnvifServiceUrl('https://192.168.0.3/onvif/ptz', '192.168.0.3').ok).toBe(true)
    expect(validateOnvifServiceUrl('http://10.0.0.9/onvif/ptz', '192.168.0.3').ok).toBe(false)
    expect(validateOnvifServiceUrl('http://localhost/onvif/ptz', 'localhost').ok).toBe(false)
    expect(validateOnvifServiceUrl('http://127.0.0.1/onvif/ptz', '127.0.0.1').ok).toBe(false)
    expect(
      validateOnvifServiceUrl('http://[::ffff:7f00:1]/onvif/ptz', '::ffff:7f00:1').ok
    ).toBe(false)
    expect(validateOnvifServiceUrl('rtsp://192.168.0.3/onvif/ptz', '192.168.0.3').ok).toBe(false)
  })

  it('filtra XAddr fora do host no parseCapabilitiesEndpoints', () => {
    const xml = `
      <tds:GetCapabilitiesResponse><tds:Capabilities>
        <tt:Media><tt:XAddr>http://192.168.0.3:5000/onvif/media</tt:XAddr></tt:Media>
        <tt:PTZ><tt:XAddr>http://10.0.0.9:5000/onvif/ptz</tt:XAddr></tt:PTZ>
      </tds:Capabilities></tds:GetCapabilitiesResponse>`
    const filtered = parseCapabilitiesEndpoints(xml, '192.168.0.3')
    expect(filtered.ptzUrl).toBeUndefined()
    expect(filtered.mediaUrl).toBe('http://192.168.0.3:5000/onvif/media')
  })

  it('sanitiza endpoints antes de cachear/persistir', () => {
    clearPtzCache()
    expect(
      sanitizeCachedEndpoint('192.168.0.3', {
        serviceUrl: 'http://10.0.0.9/onvif/ptz',
        profileToken: 'ptz'
      })
    ).toBeNull()
    expect(
      sanitizeCachedEndpoint('192.168.0.3', {
        serviceUrl: 'http://192.168.0.3:5000/onvif/ptz',
        profileToken: 'ptz',
        mediaUrl: 'http://10.0.0.9/onvif/media'
      })
    ).toEqual({ serviceUrl: 'http://192.168.0.3:5000/onvif/ptz', profileToken: 'ptz' })

    setPtzCachedEndpoint('192.168.0.5', {
      serviceUrl: 'http://10.0.0.9/onvif/ptz',
      profileToken: 'ptz'
    })
    expect(getAllPtzCachedEndpoints()['192.168.0.5']).toBeUndefined()
    setPtzCachedEndpoint('192.168.0.5', {
      serviceUrl: 'http://192.168.0.5:5000/onvif/ptz',
      profileToken: 'ptz'
    })
    expect(getAllPtzCachedEndpoints()['192.168.0.5']?.serviceUrl).toBe(
      'http://192.168.0.5:5000/onvif/ptz'
    )
    clearPtzCache()
  })

  it('ordena candidatos HTTPS antes dos HTTP quando a câmera usa https', () => {
    const urls = resolvePtzCandidateUrls('192.168.0.50', undefined, true)
    const firstHttp = urls.findIndex((u) => u.startsWith('http://'))
    expect(firstHttp).toBeGreaterThan(0)
    expect(urls.slice(0, firstHttp).every((u) => u.startsWith('https://'))).toBe(true)
    expect(urls[0]).toBe('https://192.168.0.50:5000/onvif/device_service')
    expect(urls).toContain('http://192.168.0.50:5000/onvif/device_service')
  })

  it('preserva XAddr HTTPS e ignora XAddr de outro host no probe', async () => {
    clearPtzCache()
    const capabilitiesXml = (xaddr: string) => `
      <tds:GetCapabilitiesResponse><tds:Capabilities>
        <tt:PTZ><tt:XAddr>${xaddr}</tt:XAddr></tt:PTZ>
      </tds:Capabilities></tds:GetCapabilitiesResponse>`
    const spy = vi.spyOn(http, 'request').mockImplementation((options: any, callback: any) => {
      const host = String(options?.hostname || '')
      const xaddr =
        host === '192.168.0.61'
          ? 'http://10.0.0.9:5000/onvif/ptz'
          : 'https://192.168.0.60:5443/onvif/ptz'
      const req = new EventEmitter() as any
      req.write = vi.fn()
      req.end = vi.fn(() =>
        process.nextTick(() => {
          const res = new EventEmitter() as any
          res.statusCode = 200
          res.headers = {}
          res.resume = vi.fn()
          callback(res)
          res.emit('data', Buffer.from(capabilitiesXml(xaddr)))
          res.emit('end')
        })
      )
      req.destroy = vi.fn()
      return req
    })
    try {
      const valid = await resolveOrProbePtzEndpoint('192.168.0.60')
      expect(valid?.serviceUrl).toBe('https://192.168.0.60:5443/onvif/ptz')
      const malicious = await resolveOrProbePtzEndpoint('192.168.0.61')
      expect(malicious?.serviceUrl).toBe('http://192.168.0.61:5000/onvif/device_service')
    } finally {
      spy.mockRestore()
      clearPtzCache()
    }
  })

  it('ignora cache HTTP e reproba em HTTPS preservando XAddr HTTPS', async () => {
    clearPtzCache()
    setPtzCachedEndpoint('192.168.0.62', {
      serviceUrl: 'http://192.168.0.62:5000/onvif/ptz',
      profileToken: 'old'
    })
    const capabilities = (xaddr: string) => `
      <tds:GetCapabilitiesResponse><tds:Capabilities>
        <tt:PTZ><tt:XAddr>${xaddr}</tt:XAddr></tt:PTZ>
      </tds:Capabilities></tds:GetCapabilitiesResponse>`
    const calls: string[] = []
    const spy = vi.spyOn(https, 'request').mockImplementation((options: any, callback: any) => {
      calls.push(`https://${options.hostname}:${options.port}${options.path}`)
      const req = new EventEmitter() as any
      req.write = vi.fn()
      req.end = vi.fn(() =>
        process.nextTick(() => {
          const res = new EventEmitter() as any
          res.statusCode = 200
          res.headers = {}
          res.resume = vi.fn()
          callback(res)
          res.emit(
            'data',
            Buffer.from(capabilities('http://192.168.0.62:5000/onvif/ptz'))
          )
          res.emit('end')
        })
      )
      req.destroy = vi.fn()
      return req
    })
    try {
      const ep = await resolveOrProbePtzEndpoint(
        '192.168.0.62',
        undefined,
        undefined,
        { preferHttps: true }
      )
      expect(calls[0]).toBe('https://192.168.0.62:5000/onvif/device_service')
      expect(ep?.serviceUrl).toBe('https://192.168.0.62:5000/onvif/ptz')
      expect(ep?.profileToken).toBe('IPCProfilesToken0')
    } finally {
      spy.mockRestore()
      clearPtzCache()
    }
  })

  it('sendOnvifSoap separa fast-ack enviado de confirmado', async () => {
    const spy = vi.spyOn(http, 'request').mockImplementation(() => {
      const req = new EventEmitter() as any
      req.write = vi.fn()
      req.end = vi.fn(() => process.nextTick(() => req.emit('finish')))
      req.destroy = vi.fn()
      return req
    })
    try {
      const res = await sendOnvifSoap(
        'http://192.168.0.50:5000/onvif/deviceio_service',
        '<x/>',
        1000,
        true
      )
      expect(res.ok).toBe(true)
      expect(res.sent).toBe(true)
      expect(res.confirmed).toBe(false)
      expect(res.body).toContain('acknowledged="sent"')
    } finally {
      spy.mockRestore()
    }
  })

  it('sendOnvifSoap aplica teto de corpo e aborta a resposta', async () => {
    const bigChunk = Buffer.alloc(ONVIF_MAX_RESPONSE_BYTES + 1, 65)
    const spy = vi.spyOn(http, 'request').mockImplementation((_options: any, callback: any) => {
      const res = new EventEmitter() as any
      res.statusCode = 200
      res.headers = {}
      res.resume = vi.fn()
      res.destroy = vi.fn()
      const req = new EventEmitter() as any
      req.write = vi.fn()
      req.end = vi.fn(() =>
        process.nextTick(() => {
          callback(res)
          res.emit('data', bigChunk)
          res.emit('end')
        })
      )
      req.destroy = vi.fn()
      return req
    })
    try {
      const res = await sendOnvifSoap(
        'http://192.168.0.50:5000/onvif/deviceio_service',
        '<x/>',
        1000
      )
      expect(res.ok).toBe(false)
      expect(res.error).toBe('body_too_large')
      expect(res.confirmed).toBe(false)
    } finally {
      spy.mockRestore()
    }
  })

  it('sendOnvifSoap tem deadline total e handler de erro da resposta', async () => {
    let spy = vi.spyOn(http, 'request').mockImplementation(() => {
      const req = new EventEmitter() as any
      req.write = vi.fn()
      req.end = vi.fn()
      req.destroy = vi.fn()
      return req
    })
    try {
      const timedOut = await sendOnvifSoap(
        'http://192.168.0.50:5000/onvif/deviceio_service',
        '<x/>',
        25
      )
      expect(timedOut.ok).toBe(false)
      expect(timedOut.error).toBe('timeout')
      expect(timedOut.confirmed).toBe(false)
    } finally {
      spy.mockRestore()
    }

    spy = vi.spyOn(http, 'request').mockImplementation((_options: any, callback: any) => {
      const res = new EventEmitter() as any
      res.statusCode = 200
      res.headers = {}
      const req = new EventEmitter() as any
      req.write = vi.fn()
      req.end = vi.fn(() =>
        process.nextTick(() => {
          callback(res)
          res.emit('error', new Error('stream boom'))
        })
      )
      req.destroy = vi.fn()
      return req
    })
    try {
      const errored = await sendOnvifSoap(
        'http://192.168.0.50:5000/onvif/deviceio_service',
        '<x/>',
        1000
      )
      expect(errored.ok).toBe(false)
      expect(errored.error).toBe('response_error')
      expect(errored.confirmed).toBe(false)
    } finally {
      spy.mockRestore()
    }
  })

  it('sendOnvifSoap não trata ECONNRESET como sucesso confirmado', async () => {
    const spy = vi.spyOn(http, 'request').mockImplementation(() => {
      const req = new EventEmitter() as any
      req.write = vi.fn()
      req.end = vi.fn(() =>
        process.nextTick(() => {
          const err = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
          req.emit('error', err)
        })
      )
      req.destroy = vi.fn()
      return req
    })
    try {
      const res = await sendOnvifSoap(
        'http://192.168.0.50:5000/onvif/deviceio_service',
        '<x/>',
        1000
      )
      expect(res.ok).toBe(false)
      expect(res.error).toBe('reset')
      expect(res.sent).toBe(true)
      expect(res.confirmed).toBe(false)
    } finally {
      spy.mockRestore()
    }
  })

  it('não reporta ok:true quando a parada do stop falha', async () => {
    clearPtzCache()
    const faultXml = '<s:Envelope><s:Body><s:Fault><s:Reason>Falha</s:Reason></s:Fault></s:Body></s:Envelope>'
    const spy = vi.spyOn(http, 'request').mockImplementation((_options: any, callback: any) => {
      const req = new EventEmitter() as any
      req.write = vi.fn()
      req.end = vi.fn(() =>
        process.nextTick(() => {
          const res = new EventEmitter() as any
          res.statusCode = 500
          res.headers = {}
          res.resume = vi.fn()
          callback(res)
          res.emit('data', Buffer.from(faultXml))
          res.emit('end')
        })
      )
      req.destroy = vi.fn()
      return req
    })
    try {
      const result = await dispatchPtzCommand({
        host: '192.168.0.50',
        action: 'stop',
        customServiceUrl: 'http://192.168.0.50:5000/onvif/deviceio_service'
      })
      expect(result.ok).toBe(false)
      expect(result.stopped).toBe(false)
      expect(result.confirmed).toBe(false)
    } finally {
      spy.mockRestore()
      clearPtzCache()
    }
  })

  it('confirma stop por GetStatus (IDLE) após reset na tentativa de parada', async () => {
    clearPtzCache()
    const bodies: string[] = []
    const statusXml = `
      <s:Envelope><s:Body><tptz:GetStatusResponse><tptz:PTZStatus>
        <tt:Position><tt:PanTilt x="0" y="0"/><tt:Zoom x="0"/></tt:Position>
        <tt:MoveStatus><tt:PanTilt>IDLE</tt:PanTilt><tt:Zoom>IDLE</tt:Zoom></tt:MoveStatus>
      </tptz:PTZStatus></tptz:GetStatusResponse></s:Body></s:Envelope>`
    const spy = vi.spyOn(http, 'request').mockImplementation((_options: any, callback: any) => {
      const req = new EventEmitter() as any
      let body = ''
      req.write = vi.fn((xml: string) => {
        body = xml
        bodies.push(xml)
      })
      req.end = vi.fn(() =>
        process.nextTick(() => {
          if (/GetStatus/.test(body)) {
            const res = new EventEmitter() as any
            res.statusCode = 200
            res.headers = {}
            res.resume = vi.fn()
            callback(res)
            res.emit('data', Buffer.from(statusXml))
            res.emit('end')
          } else {
            const err = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
            req.emit('error', err)
          }
        })
      )
      req.destroy = vi.fn()
      return req
    })
    try {
      const result = await dispatchPtzCommand({
        host: '192.168.0.50',
        action: 'stop',
        customServiceUrl: 'http://192.168.0.50:5000/onvif/deviceio_service'
      })
      expect(result.ok).toBe(true)
      expect(result.stopped).toBe(true)
      expect(result.confirmed).toBe(true)
      expect(bodies.filter((xml) => xml.includes('<tptz:ContinuousMove>'))).toHaveLength(2)
      expect(bodies.some((xml) => xml.includes('<tptz:GetStatus>'))).toBe(true)
    } finally {
      spy.mockRestore()
      clearPtzCache()
    }
  })

  it('step retorna ok:false quando a parada não pode ser confirmada', async () => {
    clearPtzCache()
    let moveCount = 0
    const moveXml = '<s:Envelope><s:Body><tptz:ContinuousMoveResponse/></s:Body></s:Envelope>'
    const faultXml = '<s:Envelope><s:Body><s:Fault><s:Reason>Falha</s:Reason></s:Fault></s:Body></s:Envelope>'
    const spy = vi.spyOn(http, 'request').mockImplementation((_options: any, callback: any) => {
      const req = new EventEmitter() as any
      let body = ''
      req.write = vi.fn((xml: string) => {
        body = xml
      })
      req.end = vi.fn(() =>
        process.nextTick(() => {
          const isMove = body.includes('<tptz:ContinuousMove>') && ++moveCount === 1
          const res = new EventEmitter() as any
          res.statusCode = isMove ? 200 : 500
          res.headers = {}
          res.resume = vi.fn()
          callback(res)
          res.emit('data', Buffer.from(isMove ? moveXml : faultXml))
          res.emit('end')
        })
      )
      req.destroy = vi.fn()
      return req
    })
    try {
      const result = await dispatchPtzCommand({
        host: '192.168.0.50',
        action: 'step',
        direction: 'up',
        durationMs: 50,
        customServiceUrl: 'http://192.168.0.50:5000/onvif/deviceio_service'
      })
      expect(result.ok).toBe(false)
      expect(result.stopped).toBe(false)
      expect(result.confirmed).toBe(false)
      expect(result.durationMs).toBe(100)
    } finally {
      spy.mockRestore()
      clearPtzCache()
    }
  })

  it('serializa comandos PTZ concorrentes no mesmo host', async () => {
    clearPtzCache()
    let active = 0
    let maxActive = 0
    const moveXml = '<s:Envelope><s:Body><tptz:ContinuousMoveResponse/></s:Body></s:Envelope>'
    const spy = vi.spyOn(http, 'request').mockImplementation((_options: any, callback: any) => {
      active++
      maxActive = Math.max(maxActive, active)
      const req = new EventEmitter() as any
      req.write = vi.fn()
      req.end = vi.fn(() =>
        setTimeout(() => {
          const res = new EventEmitter() as any
          res.statusCode = 200
          res.headers = {}
          res.resume = vi.fn()
          callback(res)
          res.emit('data', Buffer.from(moveXml))
          res.emit('end')
          active--
        }, 15)
      )
      req.destroy = vi.fn()
      return req
    })
    try {
      const [first, second] = await Promise.all([
        dispatchPtzCommand({
          host: '192.168.0.50',
          action: 'move',
          direction: 'up',
          customServiceUrl: 'http://192.168.0.50:5000/onvif/deviceio_service'
        }),
        dispatchPtzCommand({
          host: '192.168.0.50',
          action: 'move',
          direction: 'down',
          customServiceUrl: 'http://192.168.0.50:5000/onvif/deviceio_service'
        })
      ])
      expect(first.ok).toBe(true)
      expect(second.ok).toBe(true)
      expect(maxActive).toBe(1)
    } finally {
      spy.mockRestore()
    }
  })

  it('deduplica probes concorrentes e não cacheia fallback não verificado', async () => {
    clearPtzCache()
    let requestCount = 0
    const spy = vi.spyOn(http, 'request').mockImplementation(() => {
      requestCount++
      const req = new EventEmitter() as any
      req.write = vi.fn()
      req.end = vi.fn(() =>
        process.nextTick(() => {
          const err = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
          req.emit('error', err)
        })
      )
      req.destroy = vi.fn()
      return req
    })
    try {
      const [first, second] = await Promise.all([
        resolveOrProbePtzEndpoint('192.168.0.77'),
        resolveOrProbePtzEndpoint('192.168.0.77')
      ])
      expect(first?.serviceUrl).toBe('http://192.168.0.77:5000/onvif/deviceio_service')
      expect(second?.serviceUrl).toBe(first?.serviceUrl)
      const concurrentCount = requestCount
      expect(concurrentCount).toBeGreaterThan(1)
      expect(getAllPtzCachedEndpoints()['192.168.0.77']).toBeUndefined()

      await resolveOrProbePtzEndpoint('192.168.0.77')
      expect(requestCount).toBeGreaterThan(concurrentCount)
    } finally {
      spy.mockRestore()
      clearPtzCache()
    }
  })

  it('redige e trunca trechos de erro ONVIF retornados', async () => {
    const sanitized = sanitizeOnvifErrorText(
      `falha em http://admin:secret@10.0.0.2/x <script>alerta</script> ${'A'.repeat(300)}`,
      60
    )
    expect(sanitized).not.toContain('secret')
    expect(sanitized).not.toContain('<')
    expect(sanitized.length).toBeLessThanOrEqual(60)
    expect(sanitized.endsWith('…')).toBe(true)

    clearPtzCache()
    const faultBody = `<s:Fault>http://admin:secret123@10.0.0.2/x ${'B'.repeat(500)}</s:Fault>`
    const spy = vi.spyOn(http, 'request').mockImplementation((_options: any, callback: any) => {
      const req = new EventEmitter() as any
      req.write = vi.fn()
      req.end = vi.fn(() =>
        process.nextTick(() => {
          const res = new EventEmitter() as any
          res.statusCode = 500
          res.headers = {}
          res.resume = vi.fn()
          callback(res)
          res.emit('data', Buffer.from(faultBody))
          res.emit('end')
        })
      )
      req.destroy = vi.fn()
      return req
    })
    try {
      const result = await dispatchPtzCommand({
        host: '192.168.0.50',
        action: 'status',
        customServiceUrl: 'http://192.168.0.50:5000/onvif/deviceio_service'
      })
      expect(result.ok).toBe(false)
      expect(String(result.error)).not.toContain('secret123')
      expect(String(result.error)).not.toContain('<')
      expect(String(result.error).length).toBeLessThan(200)
    } finally {
      spy.mockRestore()
      clearPtzCache()
    }
  })
})
