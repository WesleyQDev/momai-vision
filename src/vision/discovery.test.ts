import { describe, expect, it } from 'vitest'
import {
  buildWsDiscoveryProbeXml,
  extractUrlHost,
  lookupArpMac,
  mapWithConcurrency,
  parseArpOutput,
  parseWsDiscoveryResponse,
  replaceUrlHost
} from './discovery'

describe('ONVIF Discovery & IP Helpers', () => {
  it('extracts host from standard and authenticated URLs', () => {
    expect(extractUrlHost('rtsp://192.168.0.4:554/onvif1')).toBe('192.168.0.4')
    expect(extractUrlHost('rtsp://admin:secret123@192.168.1.100:554/live/ch0')).toBe('192.168.1.100')
    expect(extractUrlHost('http://user:pass@camera.local/mjpeg')).toBe('camera.local')
    expect(extractUrlHost('invalid-url')).toBeNull()
  })

  it('replaces IP while preserving credentials, port and path', () => {
    expect(replaceUrlHost('rtsp://admin:secret123@192.168.0.4:554/onvif1', '192.168.0.15')).toBe(
      'rtsp://admin:secret123@192.168.0.15:554/onvif1'
    )
    expect(replaceUrlHost('rtsp://192.168.0.4:554/onvif2', '192.168.0.22')).toBe(
      'rtsp://192.168.0.22:554/onvif2'
    )
    expect(replaceUrlHost('http://admin:pass@192.168.0.10/video', '192.168.0.30')).toBe(
      'http://admin:pass@192.168.0.30/video'
    )
  })

  it('parses WS-Discovery probe match XML correctly', () => {
    const sampleXml = `<?xml version="1.0" encoding="utf-8"?>
<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://www.w3.org/2003/05/soap-envelope" xmlns:wsa="http://schemas.xmlsoap.org/ws/2004/08/addressing" xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery" xmlns:dn="http://www.onvif.org/ver10/network/wsdl">
  <SOAP-ENV:Header>
    <wsa:MessageID>uuid:12345678-1234-1234-1234-1234567890ab</wsa:MessageID>
    <wsa:RelatesTo>uuid:87654321-4321-4321-4321-ba0987654321</wsa:RelatesTo>
    <wsa:To>http://schemas.xmlsoap.org/ws/2004/08/addressing/role/anonymous</wsa:To>
    <wsa:Action>http://schemas.xmlsoap.org/ws/2005/04/discovery/ProbeMatches</wsa:Action>
  </SOAP-ENV:Header>
  <SOAP-ENV:Body>
    <d:ProbeMatches>
      <d:ProbeMatch>
        <wsa:EndpointReference>
          <wsa:Address>urn:uuid:a1b2c3d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d</wsa:Address>
        </wsa:EndpointReference>
        <d:Types>dn:NetworkVideoTransmitter</d:Types>
        <d:Scopes>onvif://www.onvif.org/name/Portao%20Principal onvif://www.onvif.org/hardware/CamModelX</d:Scopes>
        <d:XAddrs>http://192.168.0.48:8000/onvif/device_service</d:XAddrs>
        <d:MetadataVersion>1</d:MetadataVersion>
      </d:ProbeMatch>
    </d:ProbeMatches>
  </SOAP-ENV:Body>
</SOAP-ENV:Envelope>`

    const parsed = parseWsDiscoveryResponse(sampleXml, '192.168.0.48')
    expect(parsed).not.toBeNull()
    expect(parsed?.ip).toBe('192.168.0.48')
    expect(parsed?.urn).toBe('urn:uuid:a1b2c3d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d')
    expect(parsed?.name).toBe('Portao Principal')
    expect(parsed?.hardware).toBe('CamModelX')
    expect(parsed?.protocol).toBe('onvif')
    expect(parsed?.suggestedUrl).toBe('rtsp://192.168.0.48:554/onvif1')
  })

  it('rejects invalid or malicious IP strings in lookupArpMac', async () => {
    expect(await lookupArpMac('')).toBeNull()
    expect(await lookupArpMac('192.168.1.1; calc.exe')).toBeNull()
    expect(await lookupArpMac('192.168.1.1 & whoami')).toBeNull()
    expect(await lookupArpMac('invalid')).toBeNull()
  })

  it('gera MessageID novo a cada probe WS-Discovery', () => {
    const extractId = (xml: string) =>
      xml.match(/<wsa:MessageID[^>]*>([^<]+)<\/wsa:MessageID>/)?.[1]
    const first = extractId(buildWsDiscoveryProbeXml('nvt'))
    const second = extractId(buildWsDiscoveryProbeXml('nvt'))
    const generic = extractId(buildWsDiscoveryProbeXml('generic'))
    expect(first).toMatch(/^uuid:/)
    expect(second).toMatch(/^uuid:/)
    expect(first).not.toBe(second)
    expect(generic).not.toBe(second)
  })

  it('limita tamanho/quantidade de XAddrs e scopes e rejeita XML gigante', () => {
    const manyXaddrs = Array.from(
      { length: 20 },
      (_, i) => `http://192.168.0.${50 + i}:8000/onvif/device_service`
    ).join(' ')
    const longName = 'A'.repeat(500)
    const xml = `<Envelope><Body><ProbeMatches><ProbeMatch>
      <wsa:EndpointReference><wsa:Address>urn:uuid:abc</wsa:Address></wsa:EndpointReference>
      <d:Scopes>onvif://www.onvif.org/name/${longName} ${'onvif://www.onvif.org/hardware/X '.repeat(100)}</d:Scopes>
      <d:XAddrs>${manyXaddrs}</d:XAddrs>
    </ProbeMatch></ProbeMatches></Body></Envelope>`
    const parsed = parseWsDiscoveryResponse(xml, '192.168.0.48')
    expect(parsed).not.toBeNull()
    expect(parsed?.xaddrs?.length).toBeLessThanOrEqual(8)
    expect(parsed?.name.length).toBeLessThanOrEqual(100)
    expect(parseWsDiscoveryResponse(`<a>${'x'.repeat(70000)}</a>`, '192.168.0.48')).toBeNull()
  })

  it('rejeita XAddrs maliciosos e cai para o remetente validado', () => {
    const xmlWith = (xaddr: string) => `<Envelope><Body><ProbeMatch>
      <wsa:EndpointReference><wsa:Address>urn:uuid:evil</wsa:Address></wsa:EndpointReference>
      <d:XAddrs>${xaddr}</d:XAddrs>
    </ProbeMatch></Body></Envelope>`

    const loopback = parseWsDiscoveryResponse(
      xmlWith('http://127.0.0.1:8000/onvif/device_service'),
      '192.168.0.48'
    )
    expect(loopback?.ip).toBe('192.168.0.48')
    expect(loopback?.xaddrs).toEqual([])

    const localhost = parseWsDiscoveryResponse(
      xmlWith('http://localhost:8000/onvif/device_service'),
      '192.168.0.48'
    )
    expect(localhost?.ip).toBe('192.168.0.48')

    const metadata = parseWsDiscoveryResponse(
      xmlWith('http://[::ffff:169.254.169.254]/latest/meta-data/'),
      '192.168.0.48'
    )
    expect(metadata?.ip).toBe('192.168.0.48')

    // Remetente também inválido: resposta inteira é descartada.
    expect(
      parseWsDiscoveryResponse(
        xmlWith('http://127.0.0.1/onvif/device_service'),
        '127.0.0.1'
      )
    ).toBeNull()
  })

  it('limita a concorrência do fallback ARP/TCP', async () => {
    let active = 0
    let maxActive = 0
    const results = await mapWithConcurrency([1, 2, 3, 4, 5, 6], 2, async (n) => {
      active++
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 5))
      active--
      return n * 2
    })
    expect(maxActive).toBeLessThanOrEqual(2)
    expect(results).toEqual([2, 4, 6, 8, 10, 12])
  })

  it('extrai IP e MAC juntos da saída de arp -a sem duplicar nem incluir broadcast/loopback', () => {
    const sample = `
Interface: 192.168.0.10 --- 0xc
  Endereço IP           Endereço físico       Tipo
  192.168.0.1           aa-bb-cc-dd-ee-01     dinâmico
  192.168.0.48          11-22-33-44-55-66     dinâmico
  192.168.0.48          11-22-33-44-55-66     dinâmico
  192.168.0.255         ff-ff-ff-ff-ff-ff     estático
  127.0.0.1             00-00-00-00-00-00     estático
  224.0.0.22            01-00-5e-00-00-16     estático
`
    expect(parseArpOutput(sample)).toEqual([
      { ip: '192.168.0.1', mac: 'aa:bb:cc:dd:ee:01' },
      { ip: '192.168.0.48', mac: '11:22:33:44:55:66' }
    ])
  })
})
