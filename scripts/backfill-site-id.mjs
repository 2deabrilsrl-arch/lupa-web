/**
 * Rellena users.site_id para los usuarios que ya estaban registrados.
 *
 * La columna existe desde el 17-nov pero el callback de login no la escribía,
 * así que los 60 usuarios tenían site_id en null y no sabíamos de qué país de
 * ML venían. /users/{id} de la API devuelve site_id, así que se puede
 * reconstruir sin pedirle nada al usuario.
 *
 *   node scripts/backfill-site-id.mjs
 *
 * Escribe sólo la columna site_id de los usuarios que la tienen en null.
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

async function sb(path, init = {}) {
  const headers = { apikey: KEY, 'Content-Type': 'application/json', ...(init.headers ?? {}) }
  if (!ES_NUEVA) headers.Authorization = `Bearer ${KEY}`
  const r = await pedir(`${env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/${path}`, { ...init, headers })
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

const pendientes = await sb('users?select=id,ml_user_id&site_id=is.null&ml_user_id=not.is.null&deleted_at=is.null')
console.log(`${pendientes.length} usuarios sin site_id\n`)

const conteo = {}
let fallos = 0

for (const u of pendientes) {
  const r = await pedir(`https://api.mercadolibre.com/users/${u.ml_user_id}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
  })
  const site = r.ok ? r.body?.site_id : null
  if (!site) { fallos++; continue }

  await sb(`users?id=eq.${u.id}`, {
    method: 'PATCH',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({ site_id: site })
  })
  conteo[site] = (conteo[site] ?? 0) + 1
}

console.log('--- RESULTADO ---')
for (const [site, n] of Object.entries(conteo).sort((a, b) => b[1] - a[1])) {
  console.log(`${site}: ${n}`)
}
if (fallos) console.log(`no se pudo resolver: ${fallos}`)
