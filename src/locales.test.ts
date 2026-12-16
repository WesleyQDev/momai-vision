import { describe, expect, it } from 'vitest'
import ptBR from '../locales/pt-BR.json'
import enUS from '../locales/en-US.json'
import es from '../locales/es.json'
import fr from '../locales/fr.json'
import itLocale from '../locales/it.json'
import de from '../locales/de.json'

const LOCALES: Record<string, Record<string, unknown>> = {
  'pt-BR': ptBR as Record<string, unknown>,
  'en-US': enUS as Record<string, unknown>,
  es: es as Record<string, unknown>,
  fr: fr as Record<string, unknown>,
  it: itLocale as Record<string, unknown>,
  de: de as Record<string, unknown>
}

function flatten(obj: Record<string, unknown>, prefix = '', out: Record<string, string> = {}): Record<string, string> {
  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        expect(typeof item, `${path}.${index} deve ser string`).toBe('string')
        out[`${path}.${index}`] = item as string
      })
    } else if (value !== null && typeof value === 'object') {
      flatten(value as Record<string, unknown>, path, out)
    } else {
      expect(typeof value, `${path} deve ser string`).toBe('string')
      out[path] = value as string
    }
  }
  return out
}

function placeholders(text: string): string[] {
  const found = new Set<string>()
  for (const match of text.matchAll(/\{\{?\s*([A-Za-z0-9_]+)\s*\}?\}/g)) {
    found.add(match[1])
  }
  return [...found].sort()
}

const FLAT = Object.fromEntries(Object.entries(LOCALES).map(([locale, dict]) => [locale, flatten(dict)]))
const REFERENCE = 'pt-BR'
const REFERENCE_KEYS = Object.keys(FLAT[REFERENCE]).sort()

// Chaves usadas pelos textos corrigidos nas threads de UI/widgets: precisam
// existir (nao vazias) nos 6 locales, nunca cair para a chave crua do useI18n.
const REQUIRED_KEYS = [
  'cameras.ptzUp',
  'cameras.ptzDown',
  'cameras.ptzLeft',
  'cameras.ptzRight',
  'panel.snapshotAlt',
  'panel.copyDescription',
  'widget.live.noActiveCameraError',
  'widget.lastDetection.imageAlt'
]

describe('locales parity (UI-17)', () => {
  it('mantem o mesmo conjunto de chaves nos 6 locales', () => {
    for (const [locale, flat] of Object.entries(FLAT)) {
      const keys = Object.keys(flat).sort()
      const missing = REFERENCE_KEYS.filter((key) => !(key in flat))
      const extra = keys.filter((key) => !(key in FLAT[REFERENCE]))
      expect({ locale, missing, extra }, `${locale} diverge de ${REFERENCE}`).toEqual({
        locale,
        missing: [],
        extra: []
      })
    }
  })

  it('mantem os mesmos placeholders {var} por chave em todos os locales', () => {
    const mismatches: string[] = []
    for (const key of REFERENCE_KEYS) {
      const referencePlaceholders = placeholders(FLAT[REFERENCE][key]).join(',')
      for (const [locale, flat] of Object.entries(FLAT)) {
        if (locale === REFERENCE) continue
        const value = flat[key]
        if (typeof value !== 'string') continue
        if (placeholders(value).join(',') !== referencePlaceholders) {
          mismatches.push(`${locale}:${key}`)
        }
      }
    }
    expect(mismatches).toEqual([])
  })

  it('nao tem valores vazios', () => {
    const empties: string[] = []
    for (const [locale, flat] of Object.entries(FLAT)) {
      for (const [key, value] of Object.entries(flat)) {
        if (!value.trim()) empties.push(`${locale}:${key}`)
      }
    }
    expect(empties).toEqual([])
  })

  it('contem as chaves dos textos corrigidos (PTZ, panel, widgets)', () => {
    for (const key of REQUIRED_KEYS) {
      for (const [locale, flat] of Object.entries(FLAT)) {
        expect(flat[key], `${locale} sem ${key}`).toBeTruthy()
      }
    }
  })
})
