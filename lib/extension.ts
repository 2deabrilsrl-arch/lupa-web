import { supabaseAdmin } from './supabase'

/**
 * Lee y valida el install_id anónimo que manda la extensión en X-Lupa-Install.
 * Es un UUID aleatorio del navegador: no identifica a nadie. Validamos formato
 * y largo para que un endpoint público no se llene de basura.
 */
export function leerInstallId(request: Request): string | null {
  const raw = request.headers.get('x-lupa-install')?.trim()
  if (!raw || raw.length < 8 || raw.length > 64) return null
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null
  return raw
}

export function leerVersion(request: Request): string | null {
  const raw = request.headers.get('x-lupa-version')?.trim()
  if (!raw || raw.length > 20) return null
  return raw
}

/**
 * Registra que una instalación está activa. visita=true cuando además reportó
 * el precio de un producto (desde /track), false cuando es solo un ping (al
 * instalar o abrir Chrome). Nunca hace fallar al que la llama: medir no puede
 * romper el flujo real.
 */
export async function registrarActividad(
  installId: string | null,
  datos: { version?: string | null; locale?: string | null; siteId?: string | null; visita: boolean }
): Promise<void> {
  if (!installId) return
  const { error } = await supabaseAdmin.rpc('registrar_install', {
    p_install_id: installId,
    p_version: datos.version ?? null,
    p_locale: datos.locale ? datos.locale.slice(0, 20) : null,
    p_site_id: datos.siteId ?? null,
    p_visita: datos.visita
  })
  if (error) console.error('[Install] registrar_install falló', error)
}
