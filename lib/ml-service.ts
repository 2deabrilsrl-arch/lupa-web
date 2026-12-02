/**
 * Server-side helper to call MercadoLibre's API using ANY logged-in user's
 * access token as a "service" token. ML deprecated public unauthenticated
 * access to most item endpoints in 2024 — every server-side call now needs
 * a Bearer token.
 *
 * Strategy:
 *  1. Si ML_SERVICE_ML_USER_ID está seteado, usar el token de ESA cuenta.
 *  2. Si no, caer en el token refrescado más recientemente, sea de quien sea.
 *  3. Si está por vencer, refrescarlo con el grant de refresh_token.
 *  4. Ante un 401, forzar un refresh y reintentar una vez.
 *
 * El punto 1 es nuevo y es importante. Hasta el 2-dic el crawler corría con
 * "el token que se refrescó último", que cambia cada 4 horas según quién entre
 * a la app: el 2-dic era el de una cuenta registrada cinco días antes. O sea
 * que el pipeline de precios de Lupa dependía del estado de la cuenta de ML de
 * un desconocido — si esa cuenta se suspende o revoca el acceso, el cron se
 * cae sin que nadie haya tocado nada, y encima el diagnóstico es distinto cada
 * vez que corre.
 *
 * Además: los tokens de los usuarios están para leer SUS datos, no para que
 * Lupa recorra el catálogo de ML. Fijar la cuenta propia es lo correcto y
 * reduce el daño si alguna vez se filtra la tabla de tokens.
 */
import { supabaseAdmin } from './supabase'
import { refreshTokens } from './ml-auth'

const REFRESH_BUFFER_MS = 30 * 60 * 1000

interface ServiceToken {
  user_id: string
  access_token: string
}

/**
 * Caché del token en memoria del proceso.
 *
 * Antes `mlFetch` llamaba a `pickFreshestToken()` en CADA request, y eso es una
 * consulta a Supabase por cada llamada a ML. Con el cron secuencial pasaba
 * desapercibido; al paralelizar, esa consulta se multiplica por la concurrencia
 * y se vuelve el cuello de botella. El token vale ~6 horas: no hay razón para
 * ir a buscarlo a la base más de una vez por invocación.
 *
 * `validUntil` es conservador a propósito: vence antes que el token real, así
 * que el peor caso es una consulta de más, nunca un token muerto.
 */
let cachedToken: { token: ServiceToken; validUntil: number } | null = null

/** Ventana de caché. Corta frente a las ~6h del token: barata y sin riesgo. */
const TOKEN_CACHE_MS = 5 * 60 * 1000

function invalidateTokenCache() {
  cachedToken = null
}

/** La cuenta de ML con la que queremos que corra el crawler. */
const SERVICE_ML_USER_ID = process.env.ML_SERVICE_ML_USER_ID ?? ''

type FilaToken = { user_id: string; access_token: string; expires_at: string }

/**
 * El token de la cuenta fijada. null si no hay cuenta fijada o si esa cuenta
 * todavía no autorizó la app (en ese caso se cae al comportamiento viejo, que
 * es peor pero funciona: mejor degradar que quedarse sin crawler).
 */
async function tokenDeLaCuentaFijada(): Promise<FilaToken | null> {
  if (!SERVICE_ML_USER_ID) return null

  const { data: usuario } = await supabaseAdmin
    .from('users')
    .select('id')
    .eq('ml_user_id', SERVICE_ML_USER_ID)
    .maybeSingle<{ id: string }>()

  if (!usuario) {
    console.warn(`[ML] ML_SERVICE_ML_USER_ID=${SERVICE_ML_USER_ID} no corresponde a ningún usuario`)
    return null
  }

  const { data } = await supabaseAdmin
    .from('user_ml_tokens')
    .select('user_id, access_token, expires_at')
    .eq('user_id', usuario.id)
    .maybeSingle<FilaToken>()

  if (!data) {
    console.warn('[ML] La cuenta de servicio no tiene token guardado; cayendo al token más fresco')
    return null
  }
  return data
}

async function pickFreshestToken(): Promise<ServiceToken | null> {
  if (cachedToken && cachedToken.validUntil > Date.now()) {
    return cachedToken.token
  }

  let data: FilaToken | null = await tokenDeLaCuentaFijada()

  if (!data) {
    const res = await supabaseAdmin
      .from('user_ml_tokens')
      .select('user_id, access_token, expires_at')
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle<FilaToken>()
    if (res.error || !res.data) return null
    data = res.data
  }

  const expiresMs = new Date(data.expires_at).getTime()
  let token: ServiceToken

  if (expiresMs - Date.now() > REFRESH_BUFFER_MS) {
    token = { user_id: data.user_id, access_token: data.access_token }
  } else {
    const newToken = await refreshTokens(data.user_id)
    if (!newToken) return null
    token = { user_id: data.user_id, access_token: newToken }
  }

  cachedToken = {
    token,
    validUntil: Math.min(Date.now() + TOKEN_CACHE_MS, expiresMs - REFRESH_BUFFER_MS)
  }
  return token
}

export async function getServiceAccessToken(): Promise<string | null> {
  const t = await pickFreshestToken()
  return t?.access_token ?? null
}

// Hard cap on every outbound ML call. Without this, a single hung response
// blocks the caller forever — and that's enough to time-out the whole cron.
const ML_FETCH_TIMEOUT_MS = 8000

/** Techo para el back-off ante un 429. Más que esto y conviene perder el item. */
const MAX_RETRY_AFTER_MS = 5000

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

export async function mlFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const token = await pickFreshestToken()
  if (!token) throw new Error('[ML] No service access token available')

  const url = path.startsWith('http') ? path : `https://api.mercadolibre.com${path}`

  const doFetch = (accessToken: string) => fetch(url, {
    ...init,
    signal: init.signal ?? AbortSignal.timeout(ML_FETCH_TIMEOUT_MS),
    headers: {
      ...(init.headers ?? {}),
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json'
    }
  })

  let res = await doFetch(token.access_token)

  // Token may have just expired between pick and call — retry once with forced refresh.
  if (res.status === 401) {
    invalidateTokenCache()
    const newToken = await refreshTokens(token.user_id)
    if (!newToken) return res
    cachedToken = {
      token: { user_id: token.user_id, access_token: newToken },
      validUntil: Date.now() + TOKEN_CACHE_MS
    }
    res = await doFetch(newToken)
  }

  // ML nos frenó por ritmo. Esperamos lo que pida (con techo) y reintentamos
  // UNA vez. Sin esto, al paralelizar el cron un 429 se contabiliza como fallo
  // del item y le suma un strike que no se ganó.
  if (res.status === 429) {
    const header = Number(res.headers.get('retry-after'))
    const waitMs = Number.isFinite(header) && header > 0
      ? Math.min(header * 1000, MAX_RETRY_AFTER_MS)
      : 1000
    await sleep(waitMs)
    res = await doFetch(cachedToken?.token.access_token ?? token.access_token)
  }

  return res
}
