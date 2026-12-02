/**
 * /products/{id}/items da 403 desde el 1-dic y el permiso de escritura NO lo
 * arreglo (probado con 12 tokens, incluido uno con publish-sync:/read-write).
 *
 * Pero /products/{id} sigue dando 200. Este script mira QUE trae realmente esa
 * respuesta — sobre todo si buy_box_winner tiene precio — y prueba endpoints
 * alternativos. Si el precio esta ahi, se recupera el cron sin pedir ningun
 * permiso.
 *
 *   node scripts/diagnose-precio-alternativo.mjs
 *
 * Solo lectura.
 */
import { loadEnv, pedir } from './lib-env.mjs'

const env = loadEnv(['NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'])
const KEY = env.SUPABASE_SERVICE_ROLE_KEY
const ES_NUEVA = KEY.startsWith('sb_')

async function sb(path) {
  const headers = { apikey: KEY, 'Content-Type': 'application/json' }
  if (!ES_NUEVA) headers.Authorization = `Bearer ${KEY}`
  const r = await pedir(`${env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/${path}`, { headers })
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${r.raw.slice(0, 200)}`)
  return r.body ?? []
}

const t = await sb('user_ml_tokens?select=access_token&order=updated_at.desc&limit=1')
const token = t[0].access_token
const ml = p =>
  pedir(`https://api.mercadolibre.com${p}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
  })

const muestra = await sb(
  'items?select=ml_item_id,title,site_id&is_active=eq.true&fetch_failures=eq.0' +
  '&ml_item_id=not.like.*U*&order=last_seen_at.desc&limit=120'
)
const catalogo = muestra.filter(i => /^[A-Z]{3}\d{1,9}$/.test(i.ml_item_id)).slice(0, 5)

let conPrecio = 0

for (const item of catalogo) {
  console.log(`\n===== ${item.ml_item_id} (${item.site_id}) =====`)
  const r = await ml(`/products/${item.ml_item_id}`)
  console.log(`/products/{id} -> ${r.status}`)
  if (!r.ok) { console.log(`  ${r.raw.slice(0, 200)}`); continue }

  const d = r.body ?? {}
  console.log(`  campos: ${Object.keys(d).join(', ')}`)

  const w = d.buy_box_winner
  if (w && Object.keys(w).length) {
    console.log(`  buy_box_winner: ${JSON.stringify(w).slice(0, 400)}`)
    if (typeof w.price === 'number' && w.price > 0) conPrecio++
  } else {
    console.log('  buy_box_winner: VACIO o ausente')
  }

  for (const campo of ['children_ids', 'pickers', 'settings', 'status']) {
    if (d[campo] !== undefined) {
      const v = JSON.stringify(d[campo])
      console.log(`  ${campo}: ${v.length > 160 ? v.slice(0, 160) + '...' : v}`)
    }
  }

  // Alternativas, con el mismo token y desde la misma IP.
  const pruebas = [
    `/products/${item.ml_item_id}/items?limit=10`,
    `/sites/${item.site_id}/search?catalog_product_id=${item.ml_item_id}&limit=5`,
    `/sites/${item.site_id}/search?q=${encodeURIComponent(String(item.title).slice(0, 40))}&limit=5`,
    `/highlights/${item.site_id}/category/${d.category_id ?? 'NONE'}`
  ]
  if (w?.item_id) pruebas.push(`/items/${w.item_id}`, `/items/${w.item_id}/prices`)

  for (const p of pruebas) {
    const rr = await ml(p)
    let extra = ''
    if (rr.ok) {
      const n = rr.body?.results?.length
      if (typeof n === 'number') extra = ` -> ${n} resultados`
      else if (typeof rr.body?.price === 'number') extra = ` -> precio ${rr.body.price}`
    }
    console.log(`  ${String(rr.status).padEnd(4)} ${p.split('?')[0]}${extra}`)
  }
}

console.log(`\n--- RESUMEN ---`)
console.log(`buy_box_winner con precio: ${conPrecio} de ${catalogo.length}`)
