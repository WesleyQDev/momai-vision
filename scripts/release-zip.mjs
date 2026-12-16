/**
 * MomAI Vision — release ZIP builder.
 *
 * Produces a self-contained extension archive (manifest, SKILL.md, worker
 * runtime, UI bundles, CV assets) plus a .sha256 checksum file.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, resolve, sep } from 'node:path'
import { createRequire } from 'node:module'

// Defined at the top on purpose: `collectFiles` below uses `require('node:fs')`
// via hoisted function declaration call at runtime — defining it here (before
// any function is invoked) removes the TDZ hazard of the old layout, where
// `require` was only initialized near the bottom of the file.
const require = createRequire(import.meta.url)

const root = join(process.cwd())
const dist = join(root, 'dist')
const EXPECTED_MANIFEST_ID = 'momai-vision'

// Minimal ZIP writer (no external deps): stored (uncompressed) entries.
// The archive contains mostly already-compressed media (wasm/onnx/jpeg),
// so STORE is both fast and fine size-wise.
const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

function crc32(buf) {
  let crc = -1
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ -1) >>> 0
}

/**
 * Reproducible DOS timestamp for ZIP entries (QA-10).
 *
 * Uses `SOURCE_DATE_EPOCH` (seconds since the Unix epoch) when defined and
 * valid; otherwise falls back to the fixed DOS epoch (1980-01-01T00:00:00Z) —
 * never the wall clock. All fields are read in UTC so the archive bytes do
 * not depend on the building machine's timezone, and the year is clamped to
 * the DOS range (1980–2107).
 */
function zipDateTime() {
  const epochSeconds = Number(process.env.SOURCE_DATE_EPOCH)
  let date = Number.isFinite(epochSeconds) && epochSeconds >= 0
    ? new Date(epochSeconds * 1000)
    : new Date(Date.UTC(1980, 0, 1, 0, 0, 0))
  if (date.getUTCFullYear() < 1980) date = new Date(Date.UTC(1980, 0, 1, 0, 0, 0))
  if (date.getUTCFullYear() > 2107) date = new Date(Date.UTC(2107, 11, 31, 23, 59, 58))
  return [
    ((date.getUTCFullYear() - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate(),
    (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1)
  ]
}

function buildZip(files) {
  const chunks = []
  const central = []
  let offset = 0
  const [dosDate, dosTime] = zipDateTime()

  for (const { path: name, data } of files) {
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4) // version needed
    local.writeUInt16LE(0x0800, 6) // flags: UTF-8 names
    local.writeUInt16LE(0, 8) // method: store
    local.writeUInt16LE(dosTime, 10)
    local.writeUInt16LE(dosDate, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(Buffer.byteLength(name), 26)
    local.writeUInt16LE(0, 28)
    const nameBuf = Buffer.from(name, 'utf-8')
    chunks.push(local, nameBuf, data)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE(20, 4) // version made by
    centralHeader.writeUInt16LE(20, 6) // version needed
    centralHeader.writeUInt16LE(0x0800, 8)
    centralHeader.writeUInt16LE(0, 10) // method
    centralHeader.writeUInt16LE(dosTime, 12)
    centralHeader.writeUInt16LE(dosDate, 14)
    centralHeader.writeUInt32LE(crc, 16)
    centralHeader.writeUInt32LE(data.length, 20)
    centralHeader.writeUInt32LE(data.length, 24)
    centralHeader.writeUInt16LE(Buffer.byteLength(name), 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt16LE(0, 34)
    centralHeader.writeUInt16LE(0, 36)
    centralHeader.writeUInt32LE(0, 38)
    centralHeader.writeUInt32LE(offset, 42)
    central.push(centralHeader, nameBuf)
    offset += 30 + Buffer.byteLength(name) + data.length
  }

  const centralSize = central.reduce((acc, b) => acc + b.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)

  return Buffer.concat([...chunks, ...central, end])
}

function collectFiles(dir, prefix = '') {
  const { readdirSync, statSync } = require('node:fs')
  const out = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const stat = statSync(full)
    if (stat.isDirectory()) {
      out.push(...collectFiles(full, `${prefix}${entry}/`))
    } else {
      out.push({ path: `${prefix}${entry}`, data: readFileSync(full) })
    }
  }
  return out
}

function fail(message) {
  console.error(`[release-zip] ${message}`)
  process.exit(1)
}

/**
 * Manifest-relative bundle paths that must exist in the archive (QA-01):
 * everything the manifest declares (`backgroundScript`, `ui.page`, `ui.panel`,
 * `ui.widgets[].entry`) plus the always-required bundles — notably
 * `dist/mjpeg-worker.js`, which `page.js` references via
 * `new URL('./mjpeg-worker.js', import.meta.url)` (without it the MJPEG
 * preview loses its Web Worker and falls back to the inline parser), and the
 * widget bundles derived from the manifest (`dist/widget-live.js`,
 * `dist/widget-last-detection.js`, …).
 */
function requiredBundleEntries(manifest) {
  const entries = []
  const push = (entry) => {
    if (typeof entry !== 'string' || !entry.trim()) return
    const normalized = entry.split('\\').join('/')
    if (!entries.includes(normalized)) entries.push(normalized)
  }
  push(manifest.backgroundScript)
  push(manifest.ui?.page)
  push(manifest.ui?.panel)
  for (const widget of manifest.ui?.widgets || []) push(widget?.entry)
  for (const name of ['dist/page.js', 'dist/panel.js', 'dist/mjpeg-worker.js', 'dist/runtime.js']) push(name)
  return entries
}

async function main() {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8'))
  const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf-8'))

  // --- Identity/version gates: fail BEFORE writing anything (QA-10) ---
  if (manifest.id !== EXPECTED_MANIFEST_ID) {
    fail(`unexpected manifest.id ${JSON.stringify(manifest.id)} (expected ${JSON.stringify(EXPECTED_MANIFEST_ID)})`)
  }
  const envVersion = (process.env.MOMAI_VISION_VERSION || '').trim()
  if (!manifest.version) fail('manifest.json is missing "version"')
  if (!pkg.version) fail('package.json is missing "version"')
  if (manifest.version !== pkg.version) {
    fail(`version mismatch: manifest.json=${manifest.version} package.json=${pkg.version} — bump both together`)
  }
  if (envVersion && envVersion !== pkg.version) {
    fail(`version mismatch: MOMAI_VISION_VERSION=${envVersion} package.json/manifest.json=${pkg.version}`)
  }
  const version = envVersion || pkg.version

  // --- Derive the file list from the manifest and validate it all up front ---
  const bundleEntries = requiredBundleEntries(manifest)
  const missing = []
  for (const entry of bundleEntries) {
    // Entries are archive-relative paths; refuse anything escaping the repo.
    const absolute = resolve(join(root, entry))
    if (absolute !== root && !absolute.startsWith(root + sep)) {
      fail(`manifest entry escapes the extension root: ${entry}`)
    }
    if (!existsSync(absolute)) missing.push(entry)
  }
  for (const dir of ['cv', 'models']) {
    if (!existsSync(join(dist, dir))) missing.push(`dist/${dir}/`)
  }
  for (const name of ['manifest.json', 'SKILL.md', 'package.json']) {
    if (!existsSync(join(root, name))) missing.push(name)
  }
  if (missing.length > 0) {
    fail(`missing required release files (run \`pnpm build\` first):\n${missing.map((m) => `  - ${m}`).join('\n')}`)
  }

  const outDir = join(root, 'release')
  mkdirSync(outDir, { recursive: true })
  const outFile = join(outDir, `momai-vision-v${version}.zip`)

  const byArchivePath = new Map()
  const add = (archivePath, absolutePath) => {
    if (!byArchivePath.has(archivePath)) {
      byArchivePath.set(archivePath, { path: archivePath, data: readFileSync(absolutePath) })
    }
  }
  add('manifest.json', join(root, 'manifest.json'))
  add('SKILL.md', join(root, 'SKILL.md'))
  add('package.json', join(root, 'package.json'))
  for (const entry of bundleEntries) add(entry, resolve(join(root, entry)))
  // Legacy layout: the host also expects the worker at the archive root.
  add('runtime.js', join(dist, 'runtime.js'))
  for (const file of collectFiles(join(dist, 'cv'), 'cv/')) {
    if (!byArchivePath.has(file.path)) byArchivePath.set(file.path, file)
  }
  for (const file of collectFiles(join(dist, 'models'), 'models/')) {
    if (!byArchivePath.has(file.path)) byArchivePath.set(file.path, file)
  }
  const files = [...byArchivePath.values()]

  const zip = buildZip(files)
  writeFileSync(outFile, zip)

  const sha = createHash('sha256').update(zip).digest('hex')
  writeFileSync(`${outFile}.sha256`, `${sha}  ${outFile.split(/[\\/]/).pop()}\n`)

  const mb = (zip.length / 1024 / 1024).toFixed(1)
  console.log(`[release-zip] ${outFile} (${mb} MB, ${files.length} entries)`)
  console.log(`[release-zip] sha256: ${sha}`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
