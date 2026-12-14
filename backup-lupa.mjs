/**
 * Backup completo de la base de Lupa Precios.
 *
 * Exporta cada tabla a CSV y a JSON en una carpeta nueva, leyendo por la API
 * REST de Supabase con el service key que ya está en .env.local. No manda nada
 * afuera: todo queda en esta máquina.
 *
 * Correr desde la carpeta del proyecto (donde está .env.local):
 *   node backup-lupa.mjs
 *
 * Solo lectura. No toca la base.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'

function cargarEnv() {
  const raw = readFileSync(resolve(process.cwd(), '.env.local'), 'utf8')
  const env = {}
  for (const linea of raw.split(/\r?\n/)) {
    const m = linea.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/)
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '').trim()
  }
  return env
}

const env = cargarEnv()
const URL = env.NEXT_PUBLIC_SUPABASE_URL
const KEY = env.SUPABASE_SERVICE_ROLE_KEY
if (!URL || !KEY) {
  console.error('Faltan NEXT_PUBLIC_SUPABASE_URL o SUPABASE_SERVICE_ROLE_KEY en .env.local')
  process.exit(1)
}

// Tabla -> columnas a traer. '*' trae todo. user_ml_tokens va SIN los tokens:
// un backup no debe llevar credenciales OAuth vivas de los usuarios.
const TABLAS = {
  users: '*',
  items: '*',
  price_history: '*',
  deal_scores: '*',
  reviews_analysis: '*',
  ml_categories: '*',
  extension_events: '*',
  tracked_categories: '*',
  alerts: '*',
  alert_notifications: '*',
  email_campaigns: '*',
  whatsapp_destinatarios: '*',
  user_ml_tokens: 'user_id,expires_at,scope,created_at,updated_at'
}

const PAGINA = 1000

function headers() {
  const h = { apikey: KEY, 'Content-Type': 'application/json' }
  if (!KEY.startsWith('sb_')) h.Authorization = `Bearer ${KEY}`
  return h
}

async function traerTabla(tabla, select) {
  const filas = []
  for (let desde = 0; ; desde += PAGINA) {
    const hasta = desde + PAGINA - 1
    const r = await fetch(`${URL}/rest/v1/${tabla}?select=${encodeURIComponent(select)}`, {
      headers: { ...headers(), Range: `${desde}-${hasta}`, 'Range-Unit': 'items' }
    })
    if (!r.ok) throw new Error(`${tabla} ${r.status}: ${(await r.text()).slice(0, 200)}`)
    const lote = await r.json()
    filas.push(...lote)
    process.stdout.write(`\r  ${tabla}: ${filas.length} filas`)
    if (lote.length < PAGINA) break
  }
  process.stdout.write('\n')
  return filas
}

function aCsv(filas) {
  if (!filas.length) return ''
  const cols = [...new Set(filas.flatMap((f) => Object.keys(f)))]
  const celda = (v) => {
    if (v === null || v === undefined) return ''
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v)
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
  }
  const lineas = [cols.join(',')]
  for (const f of filas) lineas.push(cols.map((c) => celda(f[c])).join(','))
  return lineas.join('\n')
}

const ahora = new Date()
const sello = ahora.toISOString().slice(0, 19).replace(/[:T]/g, '-')
const dir = resolve(process.cwd(), `backup-lupa-${sello}`)
mkdirSync(dir, { recursive: true })

console.log(`Backup de Lupa Precios -> ${dir}\n`)
const resumen = []
for (const [tabla, select] of Object.entries(TABLAS)) {
  try {
    const filas = await traerTabla(tabla, select)
    writeFileSync(resolve(dir, `${tabla}.json`), JSON.stringify(filas))
    writeFileSync(resolve(dir, `${tabla}.csv`), aCsv(filas))
    resumen.push({ tabla, filas: filas.length })
  } catch (e) {
    console.error(`\n  ERROR en ${tabla}: ${e.message}`)
    resumen.push({ tabla, filas: 'ERROR', detalle: e.message })
  }
}

const readme = [
  '# Backup de Lupa Precios',
  '',
  `Fecha: ${ahora.toISOString()}`,
  `Proyecto Supabase: ${URL.replace('https://', '').split('.')[0]}`,
  '',
  'Cada tabla está en dos formatos: .csv (para abrir en Excel) y .json (fiel,',
  'para restaurar o migrar sin perder tipos).',
  '',
  'Tablas:',
  ...resumen.map((r) => `  - ${r.tabla}: ${r.filas} filas`),
  '',
  'Nota de seguridad: user_ml_tokens se exporta SIN los tokens de acceso',
  '(access_token / refresh_token). Un backup no debe llevar credenciales vivas.',
  'Si restaurás la base, los usuarios vuelven a conectar su cuenta de ML.',
  ''
].join('\n')
writeFileSync(resolve(dir, 'LEEME.md'), readme)

console.log('\nListo. Resumen:')
for (const r of resumen) console.log(`  ${r.tabla}: ${r.filas}`)
console.log(`\nTodo en: ${dir}`)
