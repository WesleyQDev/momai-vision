import { describe, expect, it } from 'vitest'
import { buildAuthenticatedUrl, parseCameraAuth, redactCameraUrl } from './rtsp-auth'

describe('rtsp-auth helpers', () => {
  it('parses unauthenticated URLs', () => {
    const res = parseCameraAuth('rtsp://192.168.0.4:554/onvif1')
    expect(res.username).toBe('')
    expect(res.password).toBe('')
    expect(res.cleanUrl).toBe('rtsp://192.168.0.4:554/onvif1')
  })

  it('parses authenticated URLs with special characters in password', () => {
    const res = parseCameraAuth('rtsp://admin:Aa91650039%23@192.168.0.4:554/onvif1')
    expect(res.username).toBe('admin')
    expect(res.password).toBe('Aa91650039#')
    expect(res.cleanUrl).toBe('rtsp://192.168.0.4:554/onvif1')
  })

  it('builds authenticated URL properly encoding special characters', () => {
    const built = buildAuthenticatedUrl('rtsp://192.168.0.4:554/onvif1', 'admin', 'Aa91650039#')
    expect(built).toBe('rtsp://admin:Aa91650039%23@192.168.0.4:554/onvif1')
  })

  it('replaces credentials when rebuilding an already authenticated URL', () => {
    const built = buildAuthenticatedUrl('rtsp://olduser:oldpass@192.168.0.4:554/onvif1', 'newuser', 'newpass123')
    expect(built).toBe('rtsp://newuser:newpass123@192.168.0.4:554/onvif1')
  })

  it('preserves credentials if username and password are empty strings', () => {
    const built = buildAuthenticatedUrl('rtsp://admin:pass@192.168.0.4:554/onvif1', '', '')
    expect(built).toBe('rtsp://admin:pass@192.168.0.4:554/onvif1')
    expect(parseCameraAuth('rtsp://admin:pass@192.168.0.4:554/onvif1').cleanUrl).toBe('rtsp://192.168.0.4:554/onvif1')
  })

  it('defaults to admin if username is empty but password is provided', () => {
    const built = buildAuthenticatedUrl('rtsp://192.168.0.4:554/onvif1', '', 'Aa91650039#')
    expect(built).toBe('rtsp://admin:Aa91650039%23@192.168.0.4:554/onvif1')
  })

  it('redacts credentials from URLs and camera IDs safely', () => {
    expect(redactCameraUrl('rtsp://admin:secret123@192.168.0.4:554/live')).toBe('rtsp://***@192.168.0.4:554/live')
    expect(redactCameraUrl('ip:rtsp://admin:pass@10.0.0.5/ch0')).toBe('ip:rtsp://***@10.0.0.5/ch0')
    expect(redactCameraUrl('rtsp://192.168.0.4:554/live')).toBe('rtsp://192.168.0.4:554/live')
    expect(redactCameraUrl('webcam:device-123')).toBe('webcam:device-123')
    expect(redactCameraUrl('')).toBe('')
  })

  it('preserva senha com @ cru sem truncar após o separador', () => {
    const res = parseCameraAuth('rtsp://admin:p@ss@192.168.0.4:554/onvif1')
    expect(res.username).toBe('admin')
    expect(res.password).toBe('p@ss')
    expect(res.cleanUrl).toBe('rtsp://192.168.0.4:554/onvif1')
  })

  it('respeita userinfo codificado (usuário com dois-pontos e senha com @)', () => {
    const res = parseCameraAuth('rtsp://us%3Aer:p%40ss@192.168.0.4:554/onvif1')
    expect(res.username).toBe('us:er')
    expect(res.password).toBe('p@ss')
    expect(res.cleanUrl).toBe('rtsp://192.168.0.4:554/onvif1')
    expect(buildAuthenticatedUrl('rtsp://192.168.0.4:554/onvif1', 'us:er', 'p@ss')).toBe(
      'rtsp://us%3Aer:p%40ss@192.168.0.4:554/onvif1'
    )
  })

  it('não aplica trim em senha ao montar URL autenticada', () => {
    const built = buildAuthenticatedUrl('rtsp://192.168.0.4:554/onvif1', 'admin', ' pass ')
    expect(built).toBe('rtsp://admin:%20pass%20@192.168.0.4:554/onvif1')
  })

  it('trata usuário ausente/em branco de forma consistente', () => {
    const emptyUser = parseCameraAuth('rtsp://:secret@192.168.0.4:554/onvif1')
    expect(emptyUser.username).toBe('')
    expect(emptyUser.password).toBe('secret')
    expect(buildAuthenticatedUrl('rtsp://192.168.0.4:554/onvif1', '   ', 'secret')).toBe(
      'rtsp://admin:secret@192.168.0.4:554/onvif1'
    )
    expect(buildAuthenticatedUrl('rtsp://192.168.0.4:554/onvif1', '', '')).toBe(
      'rtsp://192.168.0.4:554/onvif1'
    )
    expect(buildAuthenticatedUrl('rtsp://192.168.0.4:554/onvif1', 'operator', '')).toBe(
      'rtsp://operator@192.168.0.4:554/onvif1'
    )
  })

  it('redige senha com @ cru sem vazar o restante', () => {
    expect(redactCameraUrl('rtsp://admin:p@ss@192.168.0.4:554/live')).toBe(
      'rtsp://***@192.168.0.4:554/live'
    )
  })
})



