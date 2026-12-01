/**
 * ¿Podemos ofrecer "el mismo producto más barato / en cuotas"?
 *
 * Hoy lib/ml-fetch.ts ya llama a /products/{id}/items?limit=10 para los items
 * de catálogo y se queda SOLO con el más barato: tira el resto. Este script
 * mide qué hay en ese "resto" para saber si alcanza para una sección nueva.
 *
 *   node scripts/diagnose-competencia.mjs
 *
 * Sólo lectura.
 */
import { loadEnv, pedir } from './lib-env.mjs'

const env = loadEnv([
  'NEXT_PUBLIC_SUPABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
  'ML_CLIENT_ID',
  'ML_CLIENT_SECRET'
])

const KEY = env.SUPABASE_SERVICE_ROLE_KEY
const ES_NUEVA = KEY.startsWith('sb_')

async function sb(path) {
  const headers = { apikey: KEY, 'Content-Type': 'application/json' }
  if (!ES_NUEVA) headers.Authorization = `Bearer ${KEY}`
  const r = await pedir(`${env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/${path}`, { headers })
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${r.raw.slice(0, 200)}`)
  return r.body ?? []
}

const t = await sb('user_ml_tokens?select=access_token,refresh_token,expires_at&order=updated_at.desc&limit=1')
let token = t[0].access_token
if (new Date(t[0].expires_at) <= new Date()) {
  const r = await pedir('https://api.mercadolibre.com/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: env.ML_CLIENT_ID,
      client_secret: env.ML_CLIENT_SECRET,
      refresh_token: t[0].refresh_token
    })
  })
  if (!r.ok) { console.log('No se pudo refrescar el token'); process.exit(1) }
  token = r.body.access_token
}

const ml = path =>
  pedir(`https://api.mercadolibre.com${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
  })

// Items de catálogo sanos (los /up/ y las publicaciones sueltas no tienen hermanas).
const muestra = await sb(
  'items?select=ml_item_id,title,site_id&is_active=eq.true&fetch_failures=eq.0' +
  '&ml_item_id=not.like.*U*&order=last_seen_at.desc&limit=400'
)
const catalogo = muestra.filter(i => /^[A-Z]{3}\d{1,9}$/.test(i.ml_item_id)).slice(0, 40)
console.log(`Muestra: ${catalogo.length} items de catálogo\n`)

const stats = { conHermanas: 0, sinHermanas: 0, errores: 0, conCuotas: 0, sinInteres: 0 }
const spreads = []
const cuotasMax = []
const statusCount = {}
let mostradosError = 0

// Control: si esto falla, el problema es el token y no el endpoint.
const control = await ml(`/products/${catalogo[0].ml_item_id}`)
console.log(`control /products/${catalogo[0].ml_item_id} -> ${control.status}`)
if (!control.ok) console.log(`  ${control.raw.slice(0, 300)}`)
console.log('')

for (const item of catalogo) {
  // limit=10 es el que usa lib/ml-fetch.ts en produccion. Con 20 la API puede
  // rechazar el pedido, y la primera version de este script no imprimia el
  // status, asi que 40 errores no decian nada. No repetir ese error.
  const r = await ml(`/products/${item.ml_item_id}/items?limit=10`)
  statusCount[r.status] = (statusCount[r.status] ?? 0) + 1
  if (!r.ok) {
    stats.errores++
    if (mostradosError < 3) {
      mostradosError++
      console.log(`ERROR ${r.status} en ${item.ml_item_id}: ${r.raw.slice(0, 250)}`)
    }
    continue
  }
  const results = r.body?.results ?? []
  const precios = results
    .map(x => ({
      id: x.id,
      price: Number(x.price),
      seller: x.seller_id,
      cuotas: x.installments?.quantity ?? null,
      interes: x.installments?.rate ?? null,
      envio: x.shipping?.free_shipping ?? null
    }))
    .filter(x => Number.isFinite(x.price) && x.price > 0)
    .sort((a, b) => a.price - b.price)

  if (precios.length <= 1) { stats.sinHermanas++; continue }
  stats.conHermanas++

  const min = precios[0].price
  const max = precios[precios.length - 1].price
  const spread = Math.round(100 * (max - min) / min)
  spreads.push(spread)

  const conCuotas = precios.filter(p => p.cuotas)
  if (conCuotas.length) {
    stats.conCuotas++
    cuotasMax.push(Math.max(...conCuotas.map(p => p.cuotas)))
    if (conCuotas.some(p => p.interes === 0)) stats.sinInteres++
  }

  if (spreads.length <= 8) {
    console.log(`${item.ml_item_id} (${item.site_id}) ${String(item.title).slice(0, 48)}`)
    console.log(`  ${precios.length} publicaciones | min ${min} - max ${max} | spread ${spread}%`)
    for (const p of precios.slice(0, 4)) {
      console.log(`    ${p.id}  ${p.price}  ${p.cuotas ? `${p.cuotas}x${p.interes === 0 ? ' sin interes' : ''}` : 'sin cuotas'}${p.envio ? ' - envio gratis' : ''}`)
    }
    console.log('')
  }
}

const mediana = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0 }
console.log('--- RESUMEN ---')
console.log(`con hermanas (>1 publicación): ${stats.conHermanas}`)
console.log(`sin hermanas (1 sola):         ${stats.sinHermanas}`)
console.log(`errores:                       ${stats.errores}`)
console.log(`spread mediano:                ${mediana(spreads)}%`)
console.log(`spread máximo:                 ${Math.max(0, ...spreads)}%`)
console.log(`spread >= 10%:                 ${spreads.filter(s => s >= 10).length} de ${spreads.length}`)
console.log(`productos con datos de cuotas: ${stats.conCuotas}`)
console.log(`con alguna oferta sin interés: ${stats.sinInteres}`)
console.log(`cuotas max. mediana:           ${mediana(cuotasMax)}x`)
console.log(`status:                        ${JSON.stringify(statusCount)}`)
