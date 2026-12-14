import type { Metadata } from 'next'
import { notFound, permanentRedirect } from 'next/navigation'
import { supabaseAdmin } from '@/lib/supabase'
import { extractMlItemId } from '@/lib/ml-url'
import { fetchMlInfo } from '@/lib/ml-fetch'
import { mlWebUrl, formatPrice } from '@/lib/format'
import { BASE_URL, buildPriceSummary, slugify, productPath, COUNTRY_BY_SITE } from '@/lib/seo'
import PriceChart from './PriceChart'
import { installUrl } from '@/lib/config'

interface ItemRow {
  id: number
  ml_item_id: string
  title: string
  thumbnail_url: string | null
  permalink: string | null
  site_id: string | null
  category_name: string | null
}

interface SimilarRow {
  ml_item_id: string
  title: string
  thumbnail_url: string | null
  site_id: string
  latest_price: number | null
  currency: string | null
}

interface PriceRow {
  price: number
  original_price: number | null
  discount_percent: number | null
  currency: string | null
  captured_at: string
}

interface DealScoreRow {
  score: number
  factors: Record<string, unknown>
  is_fake_discount: boolean | null
  fake_discount_detail: string | null
  calculated_at: string
}

interface ReviewsAnalysisRow {
  ai_summary: string | null
  pros: string[] | null
  cons: string[] | null
  sizing_notes: string | null
  sentiment_score: number | null
  sentiment_percentile: number | null
  total_reviews: number | null
  avg_rating: number | null
  analyzed_at: string
}

interface ProductData {
  item: ItemRow
  history: PriceRow[]
  stats: {
    min: number
    max: number
    avg: number
    count: number
    latest: number
    latestAt: string
    currency: string
  } | null
  fakeDiscount: { detected: boolean; reason: string | null }
  reviewsAnalysis: ReviewsAnalysisRow | null
  dealScore: DealScoreRow | null
  /** Resumen en prosa armado desde los datos. Único contenido propio de la ficha. */
  summary: string | null
  similar: SimilarRow[]
}

const fmtPrice = formatPrice

/**
 * El percentil en palabras. Mostrar "percentil 62" no le dice nada a nadie;
 * la comparación contra el resto sí.
 */
function sentimentoEnPalabras(percentil: number): string {
  const pct = Math.round(percentil * 100)
  if (pct >= 85) return `Opiniones mejores que el ${pct}% de los productos que analizamos`
  if (pct >= 60) return `Opiniones por encima del promedio (mejor que el ${pct}%)`
  if (pct >= 40) return 'Opiniones en línea con el promedio'
  if (pct >= 15) return `Opiniones por debajo del promedio (mejor que el ${pct}%)`
  return `Opiniones entre las más flojas que vimos (mejor que el ${pct}%)`
}

async function ensureItemTracked(mlItemId: string): Promise<ItemRow | null> {
  const { data: existing } = await supabaseAdmin
    .from('items')
    .select('id, ml_item_id, title, thumbnail_url, permalink, site_id, category_name')
    .eq('ml_item_id', mlItemId)
    .maybeSingle<ItemRow>()
  if (existing) return existing

  try {
    const ml = await fetchMlInfo(mlItemId)
    if (!ml) {
      console.warn('[/p] ML fetch failed (item & product both)', mlItemId)
      return null
    }

    const { data: created, error } = await supabaseAdmin
      .from('items')
      .upsert(
        {
          ml_item_id: ml.ml_id,
          title: ml.title,
          thumbnail_url: ml.thumbnail_url,
          permalink: ml.permalink,
          category_id: ml.category_id,
          seller_id: ml.seller_id,
          site_id: ml.site_id,
          condition: ml.condition,
          free_shipping: ml.free_shipping,
          shipping_mode: ml.shipping_mode,
          is_active: true,
          last_seen_at: new Date().toISOString()
        },
        { onConflict: 'ml_item_id' }
      )
      .select('id, ml_item_id, title, thumbnail_url, permalink, site_id, category_name')
      .single<ItemRow>()

    if (error || !created) return null

    // Only insert a price record if ML returned an actual price.
    // Catalog products without active sellers come back with price=null.
    if (ml.price && ml.price > 0) {
      await supabaseAdmin.rpc('insert_price_if_changed', {
        p_item_id: created.id,
        p_price: ml.price,
        p_original_price: ml.original_price,
        p_currency: ml.currency,
        p_discount_percent: null,
        p_price_type: ml.original_price ? 'promotion' : 'standard',
        p_source: 'web_lookup'
      })
    }

    return created
  } catch (err) {
    console.error('[/p] ensureItemTracked failed', mlItemId, err)
    return null
  }
}

async function loadProduct(mlItemId: string): Promise<ProductData | null> {
  const item = await ensureItemTracked(mlItemId)
  if (!item) return null

  // Traemos hasta 1 año para que el gráfico pueda filtrar por rango del lado
  // del cliente. El RPC devuelve DESC (más reciente primero) y ya filtrado a
  // una sola moneda.
  const { data: rawHistory } = await supabaseAdmin.rpc('get_price_history', {
    p_ml_item_id: mlItemId,
    p_days: 365
  })
  const history = (rawHistory as PriceRow[] | null) ?? []

  let stats: ProductData['stats'] = null
  let fake: ProductData['fakeDiscount'] = { detected: false, reason: null }

  if (history.length > 0) {
    const latest = history[0]
    const currency = latest.currency ?? 'ARS'

    // Las tarjetas dicen "Mínimo 90d" / "Máximo 90d", así que se calculan sobre
    // 90 días reales — no sobre los 365 que pedimos para el gráfico.
    const cutoff90 = Date.now() - 90 * 24 * 60 * 60 * 1000
    const window90 = history.filter(h => new Date(h.captured_at).getTime() >= cutoff90)
    const scope = window90.length > 0 ? window90 : history

    const prices = scope.map(h => Number(h.price))
    const min = Math.min(...prices)
    const max = Math.max(...prices)
    const avg = Math.round(prices.reduce((a, b) => a + b, 0) / prices.length)

    stats = {
      min,
      max,
      avg,
      count: scope.length,
      latest: Number(latest.price),
      latestAt: latest.captured_at,
      currency
    }

    if (latest.original_price && Number(latest.original_price) > Number(latest.price)) {
      const cutoff30 = Date.now() - 30 * 24 * 60 * 60 * 1000
      const last30 = history.filter(h => new Date(h.captured_at).getTime() >= cutoff30)
      if (last30.length > 1) {
        const minLast30 = Math.min(...last30.map(h => Number(h.price)))
        if (minLast30 < Number(latest.original_price) * 0.95) {
          fake = {
            detected: true,
            reason:
              `El precio ya estuvo en ${fmtPrice(minLast30, currency)} en los últimos 30 días — el "precio anterior" de ${fmtPrice(Number(latest.original_price), currency)} parece inflado.`
          }
        }
      }
    }
  }

  // Latest reviews analysis (if any)
  const { data: reviewsAnalysis } = await supabaseAdmin
    .from('reviews_analysis')
    .select('ai_summary, pros, cons, sizing_notes, sentiment_score, sentiment_percentile, total_reviews, avg_rating, analyzed_at')
    .eq('item_id', item.id)
    .order('analyzed_at', { ascending: false })
    .limit(1)
    .maybeSingle<ReviewsAnalysisRow>()

  // Latest Deal Score (if any)
  const { data: dealScore } = await supabaseAdmin
    .from('deal_scores')
    .select('score, factors, is_fake_discount, fake_discount_detail, calculated_at')
    .eq('item_id', item.id)
    .order('calculated_at', { ascending: false })
    .limit(1)
    .maybeSingle<DealScoreRow>()

  // Resumen en prosa desde los propios datos. Es lo único de la ficha que no
  // es una repetición de lo que ya dice MercadoLibre.
  const summary = stats
    ? buildPriceSummary(
        item.title,
        history.map(h => ({ price: Number(h.price), captured_at: h.captured_at })),
        stats.currency
      )
    : null

  // Enlazado interno: sin esto cada ficha es una isla y Google entra pero no
  // tiene a dónde seguir.
  let similar: SimilarRow[] = []
  if (item.category_name) {
    const { data: sim } = await supabaseAdmin.rpc('get_category_items', {
      p_category_name: item.category_name,
      p_site_id: item.site_id,
      p_limit: 6,
      p_offset: 0,
      p_exclude_ml_item_id: item.ml_item_id
    })
    similar = (sim as SimilarRow[] | null) ?? []
  }

  return {
    item,
    history,
    stats,
    fakeDiscount: fake,
    reviewsAnalysis: reviewsAnalysis ?? null,
    dealScore: dealScore ?? null,
    summary,
    similar
  }
}

interface RouteContext {
  params: Promise<{ id: string }>
}

export async function generateMetadata({ params }: RouteContext): Promise<Metadata> {
  const { id } = await params
  const mlId = extractMlItemId(id)
  if (!mlId) return { title: 'Producto no encontrado — Lupa Precios' }

  const { data: item } = await supabaseAdmin
    .from('items')
    .select('id, title, thumbnail_url')
    .eq('ml_item_id', mlId)
    .maybeSingle<{ id: number; title: string; thumbnail_url: string | null }>()

  const title = item?.title
    ? `${item.title.slice(0, 70)} — Historial de precios | Lupa Precios`
    : 'Historial de precios — Lupa Precios'

  // Qué ficha entra al índice.
  //
  // La regla vive en es_item_indexable() y es la MISMA que usa el sitemap. Que
  // una URL esté en el sitemap y la página diga noindex es peor que no estar:
  // le estás dando a Google instrucciones contradictorias.
  //
  // Pide dos registros de precio Y que el precio se haya movido alguna vez, o
  // que tengamos análisis de opiniones propio. Con 2 registros del mismo
  // precio el gráfico es una línea recta y la ficha no aporta nada que no
  // tenga ya la publicación de ML — y son justo las páginas que le enseñan a
  // Google que el sitio no vale la pena. Al 17-nov eran 1.304.
  let indexable = false
  if (item?.id) {
    const { data } = await supabaseAdmin.rpc('es_item_indexable', { p_item_id: item.id })
    indexable = data === true
  }

  /**
   * Páginas duplicadas: 813 de las nuestras muestran el mismo producto que otra
   * URL, porque ML lo expone como ID de catálogo, como publicación suelta y
   * como /up/, y nosotros creamos una ficha por cada uno. El peor caso son 13
   * URLs con el mismo título.
   *
   * No redirigimos: la URL sigue respondiendo 200 porque puede tener historial
   * propio y porque alguien puede haberla compartido. Lo que hacemos es
   * declarar la canónica, para que Google consolide la autoridad en una sola
   * en vez de repartirla entre trece. es_item_indexable() ya las saca del
   * sitemap, así que el sitemap y el head dicen lo mismo.
   */
  let canonicalPath = productPath(mlId, item?.title)
  const { data: canonica } = await supabaseAdmin
    .rpc('canonica_de_item', { p_ml_item_id: mlId })
    .maybeSingle<{ ml_item_id: string; title: string | null }>()
  if (canonica?.ml_item_id) {
    canonicalPath = productPath(canonica.ml_item_id, canonica.title)
  }

  return {
    title,
    description: item?.title
      ? `Evolución del precio de "${item.title.slice(0, 90)}" en MercadoLibre: mínimo, máximo y promedio de los últimos 90 días. Descubrí si el descuento es real antes de comprar.`
      : 'Historial de precios para productos de MercadoLibre.',
    alternates: { canonical: `${BASE_URL}${canonicalPath}` },
    robots: indexable ? { index: true, follow: true } : { index: false, follow: true },
    openGraph: {
      title,
      type: 'website',
      url: `${BASE_URL}${canonicalPath}`,
      images: item?.thumbnail_url ? [{ url: item.thumbnail_url }] : undefined
    }
  }
}

export default async function ProductPage({ params }: RouteContext) {
  const { id } = await params
  const mlId = extractMlItemId(id)
  if (!mlId) notFound()

  const data = await loadProduct(mlId)

  // Una sola URL por producto.
  //
  // /p/MLA57465499 y /p/MLA57465499-licuadora-ninja llevan a la misma ficha
  // desde siempre, porque extractMlItemId() no está anclado. Ahora que
  // generamos la forma con nombre, la corta redirige a la larga en vez de
  // convivir con ella: dos URLs vivas para el mismo contenido parten las
  // señales entre las dos y Google tiene que elegir.
  //
  // Sólo redirige si hay destino distinto, así que no hay ciclo posible. Si el
  // título cambia (el cron los limpia), el slug viejo redirige al nuevo.
  if (data?.item?.title) {
    const canonico = productPath(mlId, data.item.title).slice('/p/'.length)
    if (id !== canonico) permanentRedirect(`/p/${canonico}`)
  }

  // Gracefully handle items that ML restricts (e.g. Tiendas Oficiales, B2B)
  if (!data) {
    const fallbackUrl = `https://articulo.mercadolibre.com.ar/${mlId.startsWith('MLA') ? mlId.replace('MLA', 'MLA-') : mlId}`
    return (
      <>
        <header className="site-header">
          <div className="container site-header-inner">
            <a href="/" className="site-brand">
              <img src="/favicon.png" alt="" width={28} height={28} />
              <span>Lupa Precios</span>
            </a>
            <nav className="site-nav">
            <a href="/historial-de-precios" className="nav-link-secondary">Historial de precios</a>
              <a href="/api/auth/login" className="nav-login">Iniciar sesión</a>
            </nav>
          </div>
        </header>
        <main className="pp">
          <div className="container pp-container">
            <div className="pp-card">
              <h1 className="pp-title" style={{ marginBottom: 12 }}>Producto restringido</h1>
              <p style={{ fontSize: 14, color: '#666', lineHeight: 1.6, marginBottom: 16 }}>
                MercadoLibre no nos permite consultar la información de este producto vía API.
                Suele pasar con productos de <strong>Tiendas Oficiales</strong> o categorías especiales.
              </p>
              <p style={{ fontSize: 14, color: '#666', lineHeight: 1.6, marginBottom: 20 }}>
                <strong>Buena noticia:</strong> la extensión de Chrome sí puede trackear estos productos
                porque lee los datos directamente desde la página mientras navegás. Instalala y abrí
                el producto en MercadoLibre — el widget va a aparecer automáticamente.
              </p>
              <div className="pp-cta-row">
                <a href={fallbackUrl} target="_blank" rel="noopener" className="pp-cta">
                  Ver el producto en MercadoLibre
                </a>
                <a href={installUrl('producto_restringido')} target="_blank" rel="noopener" className="pp-cta-secondary">
                  Instalar la extensión
                </a>
              </div>
            </div>
            <p className="pp-disclaimer">
              ID consultado: {mlId}. Si es un error, escribinos a{' '}
              <a href="mailto:hola@lupaprecios.com">hola@lupaprecios.com</a>.
            </p>
          </div>
        </main>
      </>
    )
  }

  const { item, history, stats, fakeDiscount, reviewsAnalysis, dealScore, summary, similar } = data
  // permalink can be "" for catalog products — treat empty as missing
  const validPermalink = item.permalink && item.permalink.trim().length > 0
  const productUrl = validPermalink ? item.permalink! : mlWebUrl(mlId, item.site_id)

  const dealScoreColor = (score: number) =>
    score >= 8 ? 'pp-deal-good' : score >= 5 ? 'pp-deal-neutral' : 'pp-deal-bad'

  let indicator: { cls: string; text: string } | null = null
  if (stats && history.length >= 2) {
    if (stats.latest <= stats.min * 1.05) {
      indicator = { cls: 'pp-ind-good', text: '🟢 Estás cerca del mínimo histórico' }
    } else if (stats.latest <= stats.avg) {
      indicator = { cls: 'pp-ind-good', text: '🟢 Por debajo del promedio — buen momento' }
    } else if (stats.latest <= stats.avg * 1.1) {
      indicator = { cls: 'pp-ind-neutral', text: '🟡 Cerca del promedio' }
    } else {
      indicator = { cls: 'pp-ind-bad', text: '🔴 Por encima del promedio — esperá' }
    }
  }

  const countryName = COUNTRY_BY_SITE[item.site_id ?? 'MLA'] ?? 'MercadoLibre'
  const categorySlug = item.category_name ? slugify(item.category_name) : null

  // Datos estructurados: es lo que habilita el precio en el resultado de Google.
  const breadcrumbItems: Array<{ name: string; url: string }> = [
    { name: 'Inicio', url: BASE_URL },
    { name: 'Ofertas', url: `${BASE_URL}/ofertas` }
  ]
  if (item.category_name && categorySlug) {
    breadcrumbItems.push({
      name: item.category_name,
      url: `${BASE_URL}/categoria/${categorySlug}`
    })
  }
  breadcrumbItems.push({ name: item.title, url: `${BASE_URL}${productPath(item.ml_item_id, item.title)}` })

  const jsonLd = [
    {
      '@context': 'https://schema.org',
      '@type': 'Product',
      name: item.title,
      image: item.thumbnail_url ? [item.thumbnail_url] : undefined,
      description: summary ?? `Historial de precios de ${item.title} en MercadoLibre ${countryName}.`,
      category: item.category_name ?? undefined,
      ...(stats
        ? {
            offers: {
              '@type': 'AggregateOffer',
              priceCurrency: stats.currency,
              lowPrice: stats.min,
              highPrice: stats.max,
              price: stats.latest,
              offerCount: stats.count,
              availability: 'https://schema.org/InStock',
              url: productUrl
            }
          }
        : {})
    },
    {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: breadcrumbItems.map((b, i) => ({
        '@type': 'ListItem',
        position: i + 1,
        name: b.name,
        item: b.url
      }))
    }
  ]

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />
      <header className="site-header">
        <div className="container site-header-inner">
          <a href="/" className="site-brand">
            <img src="/favicon.png" alt="" width={28} height={28} />
            <span>Lupa Precios</span>
          </a>
          <nav className="site-nav">
            <a href="/ofertas" className="nav-link-secondary">Ofertas</a>
            <a href="/api/auth/login" className="nav-login">Iniciar sesión</a>
          </nav>
        </div>
      </header>

      <main className="pp">
        <div className="container pp-container">
          <nav className="pp-breadcrumb" aria-label="Ruta de navegación">
            <a href="/">Inicio</a>
            <span aria-hidden="true">›</span>
            <a href="/ofertas">Ofertas</a>
            {item.category_name && categorySlug && (
              <>
                <span aria-hidden="true">›</span>
                <a href={`/categoria/${categorySlug}`}>{item.category_name}</a>
              </>
            )}
          </nav>

          <div className="pp-card">
            <div className="pp-product">
              {item.thumbnail_url ? (
                <img src={item.thumbnail_url} alt="" className="pp-thumb" />
              ) : (
                <div className="pp-thumb pp-thumb-empty" />
              )}
              <div className="pp-product-info">
                <h1 className="pp-title">{item.title}</h1>
                <a href={productUrl} target="_blank" rel="noopener" className="pp-permalink">
                  Ver en MercadoLibre →
                </a>
              </div>
            </div>

            {fakeDiscount.detected && (
              <div className="pp-fake">
                <span className="pp-fake-icon">⚠️</span>
                <div>
                  <strong>Descuento sospechoso</strong>
                  <p>{fakeDiscount.reason}</p>
                </div>
              </div>
            )}

            {dealScore && (
              <div className={`pp-deal ${dealScoreColor(Number(dealScore.score))}`}>
                <div className="pp-deal-circle">
                  <div className="pp-deal-num">{Math.round(Number(dealScore.score))}</div>
                  <div className="pp-deal-of">/ 10</div>
                </div>
                <div className="pp-deal-text">
                  <div className="pp-deal-title">Deal Score</div>
                  <div className="pp-deal-sub">
                    {Number(dealScore.score) >= 8
                      ? '🟢 Excelente compra — combinación de precio, vendedor y reseñas top.'
                      : Number(dealScore.score) >= 5
                        ? '🟡 Razonable — chequeá las reseñas y considerá esperar una baja.'
                        : '🔴 No es buen momento — vendedor o precio juegan en contra.'}
                  </div>
                </div>
              </div>
            )}

            {stats ? (
              <>
                {/*
                  Decir "Precio actual" sobre un dato de hace diez días es
                  mentirle al usuario, y es exactamente lo que Lupa le reprocha
                  a las publicaciones con descuentos inflados. Desde que ML
                  cerró el acceso al catálogo (1-dic) sólo se actualizan los
                  productos que alguien visita con la extensión: al 3-dic eran
                  421 frescos contra 13.790 con más de diez días.

                  Así que el precio se presenta con su fecha, y cuando está
                  viejo cambia de nombre: es el último que registramos, no el
                  de ahora.
                */}
                {(() => {
                  const horas = (Date.now() - new Date(stats.latestAt).getTime()) / 3_600_000
                  const fresco = horas <= 48
                  const fecha = new Date(stats.latestAt).toLocaleDateString('es-AR', {
                    day: 'numeric',
                    month: 'long'
                  })
                  return (
                    <div className={`pp-current${fresco ? '' : ' pp-current-viejo'}`}>
                      <span className="pp-current-label">
                        {fresco ? 'Precio actual' : 'Último precio que registramos'}
                      </span>
                      <span className="pp-current-value">{fmtPrice(stats.latest, stats.currency)}</span>
                      <span className="pp-current-fecha">
                        {fresco
                          ? `Verificado el ${fecha}`
                          : `Del ${fecha}. Puede haber cambiado: confirmá en la publicación antes de decidir.`}
                      </span>
                    </div>
                  )
                })()}

                <PriceChart
                  history={history.map(h => ({ price: Number(h.price), captured_at: h.captured_at }))}
                  currency={stats.currency}
                />

                <div className="pp-stats">
                  <div className="pp-stat">
                    <div className="pp-stat-label">Mínimo 90d</div>
                    <div className="pp-stat-value pp-good">{fmtPrice(stats.min, stats.currency)}</div>
                  </div>
                  <div className="pp-stat">
                    <div className="pp-stat-label">Promedio</div>
                    <div className="pp-stat-value">{fmtPrice(stats.avg, stats.currency)}</div>
                  </div>
                  <div className="pp-stat">
                    <div className="pp-stat-label">Máximo 90d</div>
                    <div className="pp-stat-value pp-bad">{fmtPrice(stats.max, stats.currency)}</div>
                  </div>
                </div>

                {indicator && <div className={`pp-indicator ${indicator.cls}`}>{indicator.text}</div>}
                <p className="pp-meta">
                  Basado en {stats.count} {stats.count === 1 ? 'registro' : 'registros'} de los
                  últimos 90 días. Última actualización: {new Date(stats.latestAt).toLocaleString('es-AR')}.
                </p>

                {summary && (
                  <section className="pp-summary">
                    <h2>Evolución del precio</h2>
                    <p>{summary}</p>
                  </section>
                )}

                {/*
                  El punto de mayor conversion: la persona acaba de ver el
                  historial y el detector de inflados. Aca es donde el pitch de
                  la extension pega, porque ofrece exactamente esto pero sin
                  salir de MercadoLibre. utm_source propio para medir de donde
                  vino la instalacion.
                */}
                <aside className="pp-install">
                  <div className="pp-install-txt">
                    {fakeDiscount.detected ? (
                      <>
                        <strong>¿Y si el próximo descuento es trucho?</strong>
                        <span>
                          Este tenía el precio inflado. Con la extensión gratis de Chrome, Lupa te
                          avisa de esto directo en la página de MercadoLibre, antes de que compres.
                        </span>
                      </>
                    ) : (
                      <>
                        <strong>Mirá esto sin salir de MercadoLibre</strong>
                        <span>
                          Con la extensión gratis de Chrome, el historial, el mínimo y el detector de
                          descuentos falsos te aparecen directo en la página del producto.
                        </span>
                      </>
                    )}
                  </div>
                  <a
                    href={installUrl('producto_banner')}
                    target="_blank"
                    rel="noopener"
                    className="pp-install-btn"
                  >
                    Agregar a Chrome — gratis
                  </a>
                </aside>
              </>
            ) : (
              <div className="pp-empty">
                <p className="pp-empty-title">Empezamos a trackear este producto recién</p>
                <p className="pp-empty-sub">
                  Volvé en unas horas y vas a ver el historial completo. Mientras tanto te
                  recomendamos instalar la extensión para que se actualice automáticamente cuando
                  navegás MercadoLibre.
                </p>
              </div>
            )}

            <div className="pp-cta-row">
              <a href={productUrl} target="_blank" rel="noopener" className="pp-cta">
                Ir al producto en MercadoLibre
              </a>
              <a href={installUrl('producto')} target="_blank" rel="noopener" className="pp-cta-secondary">
                Instalar la extensión
              </a>
            </div>
          </div>

          {reviewsAnalysis && reviewsAnalysis.ai_summary && (
            <div className="pp-card pp-reviews">
              <div className="pp-reviews-header">
                <h2>⭐ Resumen de opiniones</h2>
                <div className="pp-reviews-meta">
                  {reviewsAnalysis.total_reviews ?? 0} reseñas · Rating{' '}
                  {Number(reviewsAnalysis.avg_rating ?? 0).toFixed(1)}/5
                </div>
              </div>
              {/*
                Antes acá decía "Sentimiento general: 91%" y una barra casi
                llena. Todos los productos daban entre 85 y 100, así que el
                número no informaba nada y encima hacía parecer excelente a
                cualquier cosa. Lo que vale es la posición relativa dentro de
                los productos que analizamos.
              */}
              {typeof reviewsAnalysis.sentiment_percentile === 'number' && (
                <div className="pp-sentiment">
                  <div className="pp-sentiment-bar">
                    <div
                      className="pp-sentiment-fill"
                      style={{ width: `${Math.round(reviewsAnalysis.sentiment_percentile * 100)}%` }}
                    />
                  </div>
                  <div className="pp-sentiment-label">
                    {sentimentoEnPalabras(reviewsAnalysis.sentiment_percentile)}
                  </div>
                </div>
              )}
              <p className="pp-reviews-summary">{reviewsAnalysis.ai_summary}</p>
              <div className="pp-reviews-grid">
                {reviewsAnalysis.pros && reviewsAnalysis.pros.length > 0 && (
                  <div className="pp-reviews-col">
                    <div className="pp-reviews-col-title pp-good">👍 Lo bueno</div>
                    <ul>
                      {reviewsAnalysis.pros.map((p, i) => (
                        <li key={i}>{p}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {reviewsAnalysis.cons && reviewsAnalysis.cons.length > 0 && (
                  <div className="pp-reviews-col">
                    <div className="pp-reviews-col-title pp-bad">👎 Lo no tan bueno</div>
                    <ul>
                      {reviewsAnalysis.cons.map((c, i) => (
                        <li key={i}>{c}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
              {reviewsAnalysis.sizing_notes && (
                <div className="pp-sizing">
                  <strong>📏 Sobre el talle:</strong> {reviewsAnalysis.sizing_notes}
                </div>
              )}
              <p className="pp-reviews-footer">
                Análisis con IA · Actualizado{' '}
                {new Date(reviewsAnalysis.analyzed_at).toLocaleDateString('es-AR')}
              </p>
            </div>
          )}

          {similar.length > 0 && (
            <section className="pp-card pp-similar">
              <div className="pp-similar-header">
                <h2>
                  Más productos de {item.category_name} en {countryName}
                </h2>
                {categorySlug && (
                  <a href={`/categoria/${categorySlug}`} className="pp-similar-link">
                    Ver toda la categoría →
                  </a>
                )}
              </div>
              <div className="home-deals-grid">
                {similar.map(sp => (
                  <a key={sp.ml_item_id} href={productPath(sp.ml_item_id, sp.title)} className="deal-card">
                    <div className="deal-card-img">
                      {sp.thumbnail_url ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={sp.thumbnail_url} alt="" loading="lazy" />
                      ) : (
                        <div className="deal-card-img-empty" />
                      )}
                    </div>
                    <div className="deal-card-body">
                      <div className="deal-card-title">{sp.title}</div>
                      {sp.latest_price != null && (
                        <div className="deal-card-prices">
                          <div className="deal-card-current">
                            {formatPrice(Number(sp.latest_price), sp.currency ?? 'ARS')}
                          </div>
                        </div>
                      )}
                    </div>
                  </a>
                ))}
              </div>
            </section>
          )}

          <p className="pp-disclaimer">
            Lupa Precios es una herramienta independiente. No estamos afiliados a MercadoLibre.
            Los precios pueden tener pequeñas demoras respecto a MercadoLibre.
          </p>
        </div>
      </main>
    </>
  )
}
