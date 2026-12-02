/**
 * ¿El 403 depende del TOKEN o de la IP?
 *
 * El cron usa como "service token" el que se refresco ultimo
 * (pickFreshestToken en lib/ml-service.ts), sin importar de quien sea. Hoy ese
 * token es de una cuenta de ML creada hace cinco dias, con nickname
 * autogenerado. La doc del error 403 de ML dice que un usuario sin el proceso
 * de validacion de datos concluido no accede a los recursos.
 *
 * Si el 403 fuera por IP o por falta de permiso funcional, TODOS los tokens
 * darian 403 desde aca. Si es por la cuenta, algunos van a dar 200.
 *
 *   node scripts/diagnose-tokens.mjs
 *
 * Solo lectura. No escribe nada.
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

const tokens = await sb(
  'user_ml_tokens?select=user_id,access_token,expires_at,users(email,ml_nickname,ml_user_id)' +
  '&order=updated_at.desc&limit=12'
)

// Un item de catalogo sano para probar siempre el mismo.
const [item] = await sb(
  'items?select=ml_item_id&is_active=eq.true&fetch_failures=eq.0' +
  '&ml_item_id=not.like.*U*&order=last_seen_at.desc&limit=1'
)
console.log(`Probando /products/${item.ml_item_id}/items?limit=10 con ${tokens.length} tokens\n`)

const ok = []
for (const t of tokens) {
  const vencido = new Date(t.expires_at) <= new Date()
  const u = t.users ?? {}
  const etiqueta = `${u.ml_nickname ?? '?'} (ml_user_id ${u.ml_user_id ?? '?'})`

  if (vencido) {
    console.log(`  --  ${etiqueta}  [token vencido, no se probo]`)
    continue
  }

  const r = await pedir(`https://api.mercadolibre.com/products/${item.ml_item_id}/items?limit=10`, {
    headers: { Authorization: `Bearer ${t.access_token}`, Accept: 'application/json' }
  })
  const n = r.ok ? (r.body?.results?.length ?? 0) : 0
  console.log(`  ${String(r.status).padEnd(4)} ${etiqueta}${r.ok ? `  -> ${n} publicaciones` : ''}`)
  if (r.ok) ok.push({ etiqueta, ml_user_id: u.ml_user_id, n })
}

console.log('\n--- VEREDICTO ---')
if (ok.length === 0) {
  console.log('Ningun token funciona: NO es la cuenta. Es la IP o el permiso funcional.')
} else {
  console.log(`${ok.length} de ${tokens.length} tokens funcionan: ES la cuenta, no la IP ni el permiso.`)
  console.log('Candidatos para fijar como service token:')
  for (const o of ok) console.log(`  ${o.etiqueta} -> ${o.n} publicaciones`)
}
