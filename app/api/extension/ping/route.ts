import { corsPreflight, corsResponse } from '@/lib/cors'
import { leerInstallId, leerVersion, registrarActividad } from '@/lib/extension'

export const runtime = 'nodejs'

export async function OPTIONS() {
  return corsPreflight()
}

/**
 * La extensión avisa que una instalación está activa: al instalarse y al abrir
 * Chrome. Es lo que permite contar instalaciones aunque la persona no visite
 * ningún producto. Solo cuenta instalaciones; no trae precios ni nada del
 * usuario, solo el install_id anónimo, la versión y el idioma del navegador.
 */
export async function POST(request: Request) {
  const installId = leerInstallId(request)
  if (!installId) return corsResponse({ error: 'install_id invalido' }, { status: 400 })

  let locale: string | null = null
  try {
    const body = await request.json()
    if (typeof body?.locale === 'string') locale = body.locale
  } catch {
    /* el body es opcional */
  }

  await registrarActividad(installId, { version: leerVersion(request), locale, visita: false })
  return corsResponse({ ok: true })
}
