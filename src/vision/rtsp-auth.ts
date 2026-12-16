export interface ParsedCameraAuth {
  username: string
  password: string
  cleanUrl: string
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * Extrai usuário, senha e a URL limpa (sem credenciais).
 *
 * O userinfo é delimitado pelo último `@` dentro da authority (antes de
 * `/`, `?` ou `#`), então senhas com `@` cru (ou `%40` codificado) são
 * preservadas integralmente e apenas decodificadas no fim. Não aplica trim.
 */
export function parseCameraAuth(rawUrl: string): ParsedCameraAuth {
  const trimmed = rawUrl.trim()
  const protoMatch = trimmed.match(/^(rtsp|https?):\/\/(.*)$/i)
  if (!protoMatch) {
    return { username: '', password: '', cleanUrl: rawUrl }
  }
  const protocol = protoMatch[1].toLowerCase()
  const rest = protoMatch[2]

  const authorityEnd = rest.search(/[/?#]/)
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd)
  const lastAtIndex = authority.lastIndexOf('@')
  if (lastAtIndex === -1) {
    return { username: '', password: '', cleanUrl: trimmed }
  }

  const authPart = authority.slice(0, lastAtIndex)
  const hostAndPath = rest.slice(lastAtIndex + 1)
  const cleanUrl = `${protocol}://${hostAndPath}`

  const firstColon = authPart.indexOf(':')
  let username = ''
  let password = ''
  if (firstColon === -1) {
    username = safeDecode(authPart)
  } else {
    username = safeDecode(authPart.slice(0, firstColon))
    password = safeDecode(authPart.slice(firstColon + 1))
  }

  return { username, password, cleanUrl }
}

/**
 * Monta uma URL com as credenciais codificadas com segurança (encodeURIComponent).
 * Não faz trim da senha (espaços podem ser significativos). Quando o usuário
 * vem ausente/vazio mas há senha, assume `admin` (padrão de mercado RTSP/ONVIF).
 */
export function buildAuthenticatedUrl(baseUrl: string, username = '', password = ''): string {
  const trimmed = baseUrl.trim()
  const parsed = parseCameraAuth(trimmed)
  const providedUser = typeof username === 'string' ? username.trim() : ''
  const providedPass = typeof password === 'string' ? password : ''
  let u = providedUser || parsed.username
  const p = providedPass || parsed.password

  if (!u && !p) {
    return parsed.cleanUrl
  }
  if (!u && p) {
    u = 'admin'
  }

  const encodedUser = encodeURIComponent(u)
  const encodedPass = encodeURIComponent(p)
  const auth = p ? `${encodedUser}:${encodedPass}@` : `${encodedUser}@`
  return `${parsed.cleanUrl.replace(/^(rtsp|https?):\/\//i, (m) => `${m}${auth}`)}`
}

/**
 * Redige credenciais da URL para exibição segura ou logs (ex: rtsp://user:pass@host -> rtsp://***@host).
 */
export function redactCameraUrl(rawUrl: string): string {
  if (!rawUrl || typeof rawUrl !== 'string') return ''
  return rawUrl.replace(/:\/\/(?:[^@/\s]*@)+/g, '://***@')
}

/** Clean URL used as the credential key (credentials stripped). */
export function credentialKey(rawUrl: string): string {
  const clean = parseCameraAuth(String(rawUrl || '')).cleanUrl.trim()
  return clean || String(rawUrl || '').trim()
}
