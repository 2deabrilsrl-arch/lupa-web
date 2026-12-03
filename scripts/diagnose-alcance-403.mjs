/**
 * ¿ML bloqueo la APP, o cerro un RECURSO?
 *
 * Es la diferencia entre "estamos sancionados" y "los datos de catalogo ahora
 * son de pago / para partners certificados". Cambia por completo que hacer.
 *
 * La prueba: leer cosas PROPIAS de la cuenta (sus publicaciones) y cosas
 * AJENAS (catalogo). Si lo propio anda y lo ajeno no, el recurso esta
 * restringido y la app esta sana. Si no anda nada, la app esta sancionada.
 *
 *   node scripts/diagnose-alcance-403.mjs
 *
 * Solo lectura.
 */
import { loadEnv, pedir } from './lib-env.mjs'

const env = loadEnv(['NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'ML_CLIENT_ID'])
const KEY = env.SUPABASE_SERVICE_ROLE_KEY
const ES_NUEVA = KEY.startsWith('sb_')

async function sb(path) {
  const headers = { apikey: KEY, 'Content-Type': 'application/json' }
  if (!ES_NUEVA) headers.Authorization = `Bearer ${KEY}`
  const r = await pedir(`${env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/${path}`, { headers })
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${r.raw.slice(0, 200)}`)
  return r.body ?? []
}

// El token de la cuenta propia: es la unica que tiene publicaciones propias.
const MI_ML_USER_ID = 246766628
const [yo] = await sb(`users?select=id&ml_user_id=eq.${MI_ML_USER_ID}`)
if (!yo) { console.log('No encontre la cuenta propia en users'); process.exit(1) }
const [t] = await sb(`user_ml_tokens?select=access_token&user_id=eq.${yo.id}`)
if (!t) { console.log('La cuenta propia no tiene token guardado'); process.exit(1) }

const ml = p =>
  pedir(`https://api.mercadolibre.com${p}`, {
    headers: { Authorization: `Bearer ${t.access_token}`, Accept: 'application/json' }
  })

const linea = (etiqueta, r, extra = '') =>
  console.log(`  ${String(r.status).padEnd(4)} ${etiqueta}${extra}`)

console.log('--- ESTADO DE LA APP ---')
const app = await ml(`/applications/${env.ML_CLIENT_ID}`)
linea('/applications/{mi_app}', app)
if (app.ok) {
  const d = app.body ?? {}
  for (const c of ['status', 'blocked', 'active', 'name', 'date_created']) {
    if (d[c] !== undefined) console.log(`      ${c}: ${JSON.stringify(d[c])}`)
  }
} else {
  console.log(`      ${app.raw.slice(0, 200)}`)
}

console.log('\n--- LO PROPIO (publicaciones de la cuenta) ---')
const mias = await ml(`/users/${MI_ML_USER_ID}/items/search?limit=3`)
linea('/users/{yo}/items/search', mias, mias.ok ? ` -> ${mias.body?.results?.length ?? 0} publicaciones` : '')
if (!mias.ok) console.log(`      ${mias.raw.slice(0, 200)}`)

const propio = mias.ok ? mias.body?.results?.[0] : null
if (propio) {
  const r = await ml(`/items/${propio}`)
  linea(`/items/{publicacion propia}`, r, r.ok ? ` -> precio ${r.body?.price}` : '')
}

console.log('\n--- LO AJENO (catalogo) ---')
const [ajeno] = await sb(
  'items?select=ml_item_id&is_active=eq.true&fetch_failures=eq.0' +
  '&ml_item_id=not.like.*U*&order=last_seen_at.desc&limit=1'
)
for (const p of [
  `/products/${ajeno.ml_item_id}`,
  `/products/${ajeno.ml_item_id}/items?limit=5`,
  `/sites/MLA/search?catalog_product_id=${ajeno.ml_item_id}&limit=3`
]) {
  const r = await ml(p)
  linea(p.split('?')[0], r)
}

console.log('\n--- VEREDICTO ---')
console.log('Si lo PROPIO anda y lo AJENO no: ML cerro el recurso de catalogo, la app esta sana.')
console.log('Si NO anda nada: la app esta sancionada o bloqueada.')
