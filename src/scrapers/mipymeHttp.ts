import { SiiHttpClient } from '../http';
import { Empresa, SessionManager } from '../session';
import { rutEsValido, partirRut, digitoVerificador } from '../rut';
import {
  EscrituraRechazadaPorSii, EmpresaNoAutorizada, SelectorEmpresasVacio, PortalSiiNoDisponible,
  RecursoNoEncontrado,
} from '../erroresConsulta';
import { marcarSeguro } from '../idempotenciaEscritura';
import { esperar, pausaConfigurada, tercerNivelHabilitado } from '../ritmoSii';

const FECHA_ISO = /^\d{4}-\d{2}-\d{2}$/;

function aIsoUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

// El cuerpo del RUT, sin puntos ni dígito verificador, que es como lo quiere el
// formulario de descarga. Acepta las dos formas que manda la gente —"77777777-7"
// y "77777777"— porque mandar el DV pegado no da error: da CERO resultados, y un
// respaldo vacío se lee igual que "no hubo documentos en el período".
export function soloCuerpoRut(rut: string): string {
  return rut.trim().replace(/\./g, '').split('-')[0];
}

// Agrupa un arreglo en trozos de a lo sumo `tamano` elementos, preservando el
// orden. Los `folios` ya vienen ordenados por el llamador; acá sólo se
// trocean en grupos consecutivos del arreglo, no por valor. Función de
// módulo (no método): es pura y así se testea sin castear el scraper a
// `unknown` para llegar a un miembro privado.
export function enGrupos<T>(items: T[], tamano: number): T[][] {
  const grupos: T[][] = [];
  for (let i = 0; i < items.length; i += tamano) grupos.push(items.slice(i, i + tamano));
  return grupos;
}

// Hermana de `enGrupos`, específica de folios: además de acotar CUÁNTOS
// folios entran por grupo (`tamano`), corta un grupo apenas su rango
// envolvente (`ultimo - primero`) superaría `anchoMaximo` — ver
// `ANCHO_MAXIMO_RANGO_FOLIO` para qué se midió. No se le metió este
// conocimiento a `enGrupos<T>`: esa función es genérica y pura (agrupa
// CUALQUIER arreglo ordenado por posición), y el ancho sólo tiene sentido
// sobre números — degradarla con una noción de "distancia" que el resto de
// sus usos ni necesita cambiaría su contrato para todo el mundo. Se separa
// en una función propia en vez de parametrizar el corte porque acá el corte
// SIEMPRE es por valor numérico, no un predicado genérico que un caller no
// numérico tuviera que fingir no usar.
//
// PRECONDICIÓN: `folios` tiene que venir ORDENADO ascendente (los tres
// call-sites lo garantizan). Con entrada desordenada, `folio - primero`
// puede dar negativo y el corte por ancho NUNCA se dispara: la función
// degrada en silencio al comportamiento de `enGrupos` (sólo corta por
// cantidad) sin avisar que dejó de proteger nada.
//
// El corte por ancho SÓLO puede partir en MÁS grupos, nunca en menos ni
// descartar folios: el rango envolvente con huecos ya se pide de más a
// propósito (es un respaldo; traer documentos vecinos no es un problema),
// así que acotar el ancho es partir más seguido, no dejar folios afuera. La
// concatenación de los grupos resultantes es exactamente `folios`, en el
// mismo orden — ver el test de esa propiedad.
//
// Un folio SOLO siempre entra en algún grupo (empieza uno si el anterior se
// cerró), así que dos folios separados por más que `anchoMaximo` terminan
// cada uno en su propio grupo de un elemento: ninguno queda sin pedirse.
//
// COSTO, medido contra el comportamiento de HOY (sin este corte): con
// numeración muy dispersa este corte puede terminar pidiendo hasta un tramo
// POR FOLIO — no es "un tramo más", es caro de verdad. Pero ese costo no es
// nuevo, ya se estaba pagando y de más: sin el corte por ancho, un grupo de
// veinte folios dispersos con rango envolvente de millones no cuesta una
// sola llamada — `descargarGrupoConBiseccion` bisecta el grupo por la mitad
// del arreglo cada vez que la descarga excede el tope, y el ANCHO por sí
// solo dispara ese exceso en CADA nivel de la bisección (es justo lo medido:
// un rango ancho rompe la consulta aunque haya cero documentos reales),
// hasta llegar recién al fondo del árbol a los mismos folios sueltos. Este
// corte llega al mismo destino (un tramo por folio disperso) SIN pagar los
// intentos condenados del camino: en el caso disperso, acotar el ancho acá
// es estrictamente más barato que el estado anterior, no más caro.
export function enGruposDeFolios(
  folios: number[], tamano: number, anchoMaximo: number = ANCHO_MAXIMO_RANGO_FOLIO
): number[][] {
  const grupos: number[][] = [];
  let actual: number[] = [];
  let anterior: number | null = null;
  for (const folio of folios) {
    // Guard de la precondición de arriba, contra el elemento INMEDIATO
    // anterior (no contra el primero del grupo): con entrada desordenada,
    // `folio - primero` puede dar negativo dentro de `enGruposDeFolios` y el
    // corte por ancho no se dispararía NUNCA — la función degradaría en
    // silencio al comportamiento de `enGrupos` (sólo cantidad) sin que nada
    // lo avise. Es un error de programación de quien llama, no un caso de
    // negocio del SII: tiene que explotar acá, ruidoso, en vez de devolver
    // un resultado que parece sano pero perdió la protección de ancho.
    if (anterior !== null && folio < anterior) {
      throw new Error(
        `enGruposDeFolios recibió folios desordenados (folio ${folio} después de ${anterior}): `
        + 'la función requiere el arreglo ORDENADO ascendente. Ordená los folios antes de '
        + 'llamarla.');
    }
    anterior = folio;
    if (actual.length > 0) {
      const primero = actual[0];
      const alcanzoCantidad = actual.length >= tamano;
      const excederiaAncho = folio - primero > anchoMaximo;
      if (alcanzoCantidad || excederiaAncho) {
        grupos.push(actual);
        actual = [];
      }
    }
    actual.push(folio);
  }
  if (actual.length > 0) grupos.push(actual);
  return grupos;
}

// Recorta un arreglo de folios (ya ordenados) al rango `folioDesde`/
// `folioHasta` que pidió el CALLER original, si vino alguno. Sin este
// recorte, el listado del día+tipo trae TODOS los folios —el filtro de folio
// original no llega hasta el listado, que no lo soporta como rango— y
// `descargarGrupoConBiseccion` usa los EXTREMOS de cada grupo como
// `folioDesde`/`folioHasta`: sin acotar antes, esos extremos se escapan del
// rango que el llamador pidió y la descarga trae documentos de más.
export function acotarPorFolio(folios: number[], filtros: FiltrosRespaldoXml): number[] {
  if (filtros.folioDesde == null) return folios;
  const desde = filtros.folioDesde;
  const hasta = filtros.folioHasta ?? filtros.folioDesde;
  return folios.filter(f => f >= desde && f <= hasta);
}

// El round-trip a ISO es lo que descarta un 31 de febrero: el Date lo normaliza
// al 3 de marzo y deja de coincidir con lo pedido.
function esFechaDelCalendario(fecha: string): boolean {
  const d = new Date(`${fecha}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === fecha;
}

// Portal mipyme (Sistema de Facturación Gratuito) por HTTP directo, sin
// navegador. Contratos relevados en vivo el 2026-08-03:
// docs/superpowers/specs/2026-08-03-mipyme-http-contratos.md
//
// Son CGI legacy, no aplicaciones SDI: responden HTML en ISO-8859-1 y hay que
// parsearlo. El mismo terreno que las boletas de honorarios.
const CGI_BASE = 'https://www1.sii.cl/cgi-bin/Portal001';
const SEL_EMPRESA_URL = `${CGI_BASE}/mipeSelEmpresa.cgi`;
const HISTORIAL_URL = `${CGI_BASE}/mipeAdminDocsEmi.cgi`;
// El historial del lado RECIBIDO. El nombre no se adivinó: el menú del portal
// lleva a `mipeLaunchPage.cgi?OPCION=1&TIPO=4`, que asigna por JavaScript el CGI
// de verdad. Es `...Rcp.cgi` y no `...Rec.cgi`, que era la corazonada obvia — la
// misma clase de corazonada que falló cuatro de cuatro veces relevando el RCV.
const HISTORIAL_RECIBIDOS_URL = `${CGI_BASE}/mipeAdminDocsRcp.cgi`;

// PDF de UN documento. Sale de la página de gestión del documento
// (`mipeGesDocRcp.cgi`), donde el portal lo ofrece como "VISUALIZACIÓN DOCUMENTO
// (pdf)". Toma el CODIGO del listado y nada más.
//
// NO se usa `mipeDownLoad.cgi` ni `mipeImprimeDocAdm.cgi`, que es a donde apunta
// el listado: esos bajan el LOTE entero según los filtros de la pantalla, no un
// documento, y los dispara un reCAPTCHA (`llamaRecaptchaConCallback`), o sea que
// no son un camino que un servicio pueda recorrer solo.
const PDF_DOCUMENTO_URL = `${CGI_BASE}/mipeShowPdf.cgi`;

// Respaldo XML de los DTE ("Respaldo de DTE y/o IECV" → "Descargar información
// electrónica" en el menú del portal). Relevado en vivo el 2026-09-02.
//
// Son TRES CGI y el orden importa: `download.cgi` sólo entrega el XML si antes
// se pasó por `auth.cgi` —que abre el contexto de descarga— y por
// `lista_documentos.cgi`, que fija la búsqueda.
//
// El menú NO enlaza `auth.cgi` sino `/Portal001/auth.html`, una página cuyo
// único contenido útil es un `window.location.href` a `auth.cgi`. Quedarse en el
// `.html` es lo que hizo que un relevamiento anterior concluyera que el XML no
// era alcanzable: la página que se leía no es la que tiene el formulario.
//
// El reCAPTCHA de la pantalla NO bloquea este camino. El propio JavaScript
// agrega `recaptcha-response` sólo `if (token && token.value.length>0)`, y
// `download.cgi` entrega el XML sin token — verificado contra el SII real. Es
// distinto de `mipeDownLoad.cgi` (el del listado), que sí lo exige.
const AUTH_DESCARGA_URL = `${CGI_BASE}/auth.cgi`;
const LISTA_DOCUMENTOS_URL = `${CGI_BASE}/lista_documentos.cgi`;
const DOWNLOAD_URL = `${CGI_BASE}/download.cgi`;

// Tope de documentos por descarga que impone el SII. No es del JavaScript de la
// pantalla —que también lo mira—: el servidor responde una página de error
// cuando el rango trae más, así que hay que trocear sí o sí.
const TOPE_DOCUMENTOS_SII = 20;

// Ancho máximo del rango envolvente (`folio_hasta - folio_desde`) que se pide
// en UNA descarga del tercer nivel de troceo. Medido en vivo contra el SII
// real (una empresa con numeración de folios dispersa): un rango del orden
// de 1..1.000 o 1..5.000 sale limpio, pero un rango del orden de
// 1..20.000.000 (o más ancho) dispara la página de "más de 20 documentos"
// en TODOS los días del mes, incluso en los que no tienen ni un documento
// real. O sea, el ANCHO del rango rompe la consulta por sí solo, aparte de
// cuántos folios entren.
//
// No hay medición entre 5.000 y 1.000.000: no se inventa un punto medio en
// esa zona. Se elige el más chico de los dos valores que salieron limpios
// —el lado conservador—, no el más grande: partir de más grupos de los
// estrictamente necesarios es barato (un tramo más contra el presupuesto),
// mientras que quedarse corto reproduce el bloqueo medido.
export const ANCHO_MAXIMO_RANGO_FOLIO = 1000;

// Piso ESTRUCTURAL del ancho de rango de FECHA que se pide en UNA descarga
// del troceo principal (`acumularTramos`), análogo en espíritu a
// `ANCHO_MAXIMO_RANGO_FOLIO` pero para el eje de fecha.
//
// Existe porque la bisección por fecha estaba colgada ENTERAMENTE de que el
// portal avise `excedeTope`, y ese aviso NO es confiable en rangos anchos —
// medido en vivo, misma empresa, misma sesión, llamadas con segundos de
// diferencia: un mes completo sin filtro volvió UN tramo, con pocos
// documentos y `excedeTope: false` (nunca bisectó, porque nunca avisó),
// mientras que un solo día de ese mismo mes, sin filtro, sí avisó que ya
// excedía por sí solo, y ese mismo día acotado por tipo y por folio tenía
// documentos reales de sobra para exceder el tope. O sea, la consulta MÁS
// ancha, que contiene MÁS documentos, volvió limpia con MENOS: el portal
// TRUNCA EN SILENCIO cuando el rango de fecha es ancho, en vez de disparar
// su página de "demasiados documentos" —que sí dispara con la misma
// consulta acotada—. Un truncamiento así es indistinguible de un mes con
// pocos documentos: ni `acumularTramos` ni las limitaciones se enteran, y
// el tramo truncado se guarda como completo. Es grave porque este es el
// camino que corre SIEMPRE (con o sin `RESPALDO_XML_TERCER_NIVEL`) para
// toda empresa en producción.
//
// Se descartaron las explicaciones alternativas: no es paginación
// (`NUM_PAG=1,2,3` sobre la misma consulta ancha devuelve exactamente los
// mismos documentos —parámetro muerto en este CGI—) y acotar sólo por tipo
// no alcanza (el mes completo con `tipo_dte` puesto sigue truncando).
//
// El ancho confiable, medido (mismo tipo de documento, mismo mes, una sola
// sesión): 7 días avisa y bisecta de verdad hasta aislar días individuales
// que genuinamente exceden; 10 días también avisa y bisecta de verdad; 15
// días NO avisa (un tramo, un documento, `excedeTope: false` — el mismo
// truncamiento silencioso que el mes entero). La frontera real está ENTRE
// 10 y 15, sin medir dentro de esa franja. Se elige acá 7, el más chico de
// los dos confirmados limpios, no el más grande ni el borde exacto: afinar
// a 10 ahorraría una descarga por mes, pero ataría el arreglo a la
// frontera exacta de un comportamiento del portal que no controlamos y que
// puede moverse sin avisar. Mismo criterio que `ANCHO_MAXIMO_RANGO_FOLIO`.
//
// Por qué NO se reemplaza este piso por `cant_reg` (el conteo que trae
// oculto la respuesta de `lista_documentos.cgi`, que `descargarTramo` ya
// pide y descarta): parecía la solución ideal —una señal numérica,
// determinística, gratis en llamadas porque ese POST ya se hace igual—
// pero medido en vivo NO SIRVE. En el mes ancho, `cant_reg` vale
// EXACTAMENTE el mismo número truncado que después entrega la descarga; y
// con `tipo_dte` puesto, `cant_reg` vale 2 en un mes que tenía al menos 18
// documentos reales de ese tipo, verificados uno por uno. O sea, el
// LISTADO ya cuenta mal ANTES de llegar a la descarga: no es que
// `download.cgi` trunque un listado que sabía la verdad, el conteo se
// pierde en la búsqueda misma. `cant_reg` sirve como corroboración, nunca
// como fuente de verdad independiente — no se lo tome como reemplazo de
// este piso en el futuro creyendo que es una señal mejor.
//
// Nota aparte, no arreglada acá: el único detector de "excede el tope" que
// existe hoy es una expresión regular sobre la prosa del portal
// (`/demasiados Documentos electr/i` sobre la respuesta de
// `download.cgi`, ver `descargarTramo`). Si el SII reescribe esa frase, la
// señal desaparece EN SILENCIO y todo vuelve a verse completo — es una
// razón más por la que la decisión de trocear por fecha no puede depender
// SÓLO de ese aviso, y por la que este piso existe aparte de él.
export const ANCHO_MAXIMO_DIAS_RANGO_FECHA = 7;

// Tope de tramos de un respaldo. Existe porque el troceo hace una llamada al SII
// por tramo DENTRO de una sola request del tenant: sin techo, un rango ancho
// sobre una empresa con mucho volumen se convierte en un barrido, que es
// justamente el patrón que hace que el SII bloquee el portal (ver ritmoSii.ts).
export const MAX_TRAMOS_POR_DEFECTO = 10;

// Techo duro, aunque el caller pida más. Exportado (junto con
// `MAX_TRAMOS_POR_DEFECTO`) para que el schema REST y el modo plan del
// verificador lo IMPORTEN en vez de escribirlo de nuevo: dos constantes que
// "coinciden" a mano divergen tarde o temprano sin que nada lo avise.
//
// RIESGO ASUMIDO: el presupuesto es POR REQUEST, no por cliente ni por ventana.
// Nada impide repetir requests de 48 tramos sobre el mismo RUT; el lock de
// empresa los serializa —no corren en paralelo— pero no acota el volumen
// agregado contra el portal. Si alguna vez el SII corta por esta ruta, el
// arreglo es un presupuesto por ventana, no bajar este número.
export const MAX_TRAMOS_ABSOLUTO = 48;

// Tope explícito de páginas al listar un día+tipo dentro del tercer nivel de
// troceo (`listarEmitidosDelDia`/`listarRecibidosDelDia`). Sin esto, el único
// freno era `maxTramos`: un día de 500 documentos (25 páginas, a ojo del
// mismo orden que `TOPE_DOCUMENTOS_SII` por página) se come TODO el
// presupuesto sólo en listar, antes de bajar un solo grupo, y la limitación
// que sale es la genérica de "subí maxTramos" — que con el techo absoluto de
// `MAX_TRAMOS_ABSOLUTO` (48) puede seguir sin alcanzar para bajar nada, ni
// siquiera terminando de listar. 10 páginas (~200 documentos, asumiendo un
// tamaño de página del orden de `TOPE_DOCUMENTOS_SII`) es un piso razonable
// para una pyme: pasado ese punto el problema no es el presupuesto sino que
// el día+tipo es demasiado grande para listar entero, y subir `maxTramos` no
// lo arregla —haría falta acotar con `contraparte_rut`/`razon_social`, que sí
// reduce lo que el propio CGI de listado devuelve—. Motivo propio y distinto
// del genérico de `maxTramos` para que el consumidor sepa cuál de las dos
// cosas hacer.
const TOPE_PAGINAS_LISTADO = 10;

// Tope de limitaciones de "folio único que excede por sí solo el tope" por
// día+tipo (o día+contraparte, del lado recibido). Este tope existe para el
// escenario adverso en general —si el CGI de descarga ignorara `FOLIO`/
// `FOLIOHASTA` o `RUT_RECP` con el flag prendido—, aunque para `FOLIO` ese
// riesgo ya se descartó por medición (ver `tercerNivelHabilitado` en
// ritmoSii.ts); para `RUT_RECP` sigue sin verificar. Si eso pasara para el
// eje de FOLIO en particular, TODA descarga de folio único seguiría
// excediendo el tope, y un día de 45 folios produce hasta 24 limitaciones
// casi idénticas (~5.6 KB de `detalle` medidos en la ruta REST en un solo
// `LIMITE_CONOCIDO`) y 47 llamadas — sin que `fusionarLimitacionesContiguas`
// las una, porque son del mismo día pero con `folioDesde`/`folioHasta`
// distintos, y ese guard las deja separadas A PROPÓSITO para no perder
// ningún folio puntual. Mismo criterio que la lista de emisores pendientes
// truncada a 10 (ver el motivo de "quedaron N emisores sin procesar"):
// pasado el tope, se colapsa el resto en UNA limitación con el rango
// envolvente de los folios que faltan, y se corta el resto de intentos
// —ahorra además las llamadas que, en este escenario, ya se sabe que van a
// perder—.
const TOPE_FOLIOS_UNICOS_POR_DIA = 10;

// Cuántos días CONSECUTIVOS con la página de error genérica del portal
// (`PortalSiiNoDisponible`, ver erroresConsulta.ts) hacen que se abandone el
// resto del rango en vez de seguir pidiéndolo día por día. Un solo día podría
// ser un blip de sesión; dos, todavía coincidencia de carga. Tres listados de
// DÍAS DISTINTOS devolviendo la misma página puntual de "no puedo responder,
// reintentá más tarde" ya no es ruido: es el portal caído, y seguir golpeando
// un portal caído es exactamente lo que atrasa que se recupere (mismo
// espíritu que `ritmoSii.ts`, que existe por el mismo motivo con el 429 del
// RCV). El contador se resetea apenas un día se procesa sin esta página —así
// que exige que sean SEGUIDOS, no acumulados a lo largo de todo el rango—.
const DIAS_PORTAL_CAIDO_PARA_CORTAR = 3;

// Un día calendario, en milisegundos. Vive acá arriba y no repetido en cada
// función que hace aritmética de fechas en UTC (partirRango, fusionarLimitacionesContiguas):
// dos literales `24 * 60 * 60 * 1000` que hoy dicen lo mismo podrían divergir
// mañana si alguien ajusta uno y no el otro.
const DIA_MS = 24 * 60 * 60 * 1000;

// Cantidad de días CALENDARIO que cubre un rango [desde,hasta], INCLUSIVE en
// los dos extremos (el mismo día da 1, no 0). Vive acá, junto a `DIA_MS`, y
// no duplicada en cada lugar que necesita saber cuán ancho es un rango de
// fecha: el piso de ancho (`ANCHO_MAXIMO_DIAS_RANGO_FECHA`) la usa para
// decidir si corta, `partirParejoPorAncho` la usa para repartir, y antes de
// esta función cada uno la recalculaba a mano (incluidos los tests) — dos
// cálculos que hoy dan lo mismo podrían divergir si alguien ajusta uno y no
// el otro, igual que `DIA_MS`. Exportada para que los tests la importen en
// vez de reescribirla.
export function diasDelRango(desde: string, hasta: string): number {
  return Math.round((Date.parse(`${hasta}T00:00:00Z`) - Date.parse(`${desde}T00:00:00Z`)) / DIA_MS) + 1;
}

// Parte un rango de fecha [desde,hasta] en la cantidad MÍNIMA de tramos
// necesaria para que NINGUNO supere `anchoMaximo` días, repartiendo el
// sobrante lo más PAREJO posible entre ellos (a lo sumo un día de
// diferencia entre el tramo más largo y el más corto).
//
// A propósito NO reusa `partirRango` (que bisecta a la mitad, recursivo):
// bisectar un rango de 31 días contra un piso de 7 con ese método da hojas
// de 4,4,4,4,4,4,7 —SIETE tramos, dos de más que el mínimo posible—, porque
// cada bisección corta a la mitad sin mirar el piso. Repartir parejo da
// CINCO tramos de 7,6,6,6,6: el mínimo. Esos dos tramos de más importan
// porque cada uno es una descarga de más contra `MAX_TRAMOS_POR_DEFECTO`
// (10), que está atado al timeout del llamador y no se puede subir para
// compensar (ver el comentario de esa constante) — un piso que gasta de más
// su propio presupuesto es, literalmente, el mismo problema que vino a
// destapar, sólo que auto-infligido.
//
// Esta partición NO se usa para la bisección por `excedeTope` (que sigue
// siendo por la mitad, recursiva, en `partirRango`): ese camino no sabe de
// antemano cuántos tramos va a necesitar —depende de cuántas veces avise el
// portal—, así que no hay "parejo" que calcular ahí. Acá sí se sabe de
// antemano (el ancho total del rango pedido), y por eso vale la pena
// calcular el reparto óptimo una sola vez.
export function partirParejoPorAncho(desde: string, hasta: string, anchoMaximo: number): [string, string][] {
  const dias = diasDelRango(desde, hasta);
  // Guard de precondición, mismo criterio que `enGruposDeFolios`: con
  // `desde > hasta`, `dias` da negativo o cero, `numPartes` queda en 0 (o
  // negativo), el loop de abajo NO ITERA, y esta función devolvería `[]` EN
  // SILENCIO — que `acumularTramos` leería como "período sin tramos ni
  // limitaciones", indistinguible de un rango que de verdad no tuvo
  // documentos. Es un error de programación de quien llama (esta función es
  // `export`, así que el guard de rango invertido de `respaldoXml` no viaja
  // con ella), no un caso de negocio del SII: tiene que explotar acá,
  // ruidoso, en vez de degradar un respaldo tributario a un vacío que nadie
  // nota.
  if (dias < 1) {
    throw new Error(
      `partirParejoPorAncho recibió un rango invertido o vacío (desde=${desde}, hasta=${hasta}): `
      + 'la función requiere desde <= hasta.');
  }
  const numPartes = Math.ceil(dias / anchoMaximo);
  const base = Math.floor(dias / numPartes);
  // Las primeras `resto` partes se llevan un día extra: es la única forma de
  // repartir un sobrante que no divide parejo (31 días en 5 partes son
  // 6+1/5=6,2 → cuatro partes de 6 y UNA de 7, no cinco partes fraccionarias).
  const resto = dias % numPartes;
  let cursor = Date.parse(`${desde}T00:00:00Z`);
  const partes: [string, string][] = [];
  for (let i = 0; i < numPartes; i++) {
    const largoDias = base + (i < resto ? 1 : 0);
    const finParte = cursor + (largoDias - 1) * DIA_MS;
    partes.push([aIsoUtc(cursor), aIsoUtc(finParte)]);
    cursor = finParte + DIA_MS;
  }
  return partes;
}

// Los BORRADORES no viven en el portal viejo. El menú los publica con una
// función JavaScript (`printLinkAdmBorradores`, definida en `valores.js`) que
// arma un enlace a otra aplicación, en otro host y con otra tecnología: una SPA
// con API SDI, igual que el RCV. Los nombres salieron de su bundle
// (`app.full.min.js`), que es la única forma que funcionó de relevar el RCV
// después de que cuatro nombres "obvios" fallaran.
const BORRADORES_BASE = 'https://www4.sii.cl/mipymeinternetui/services/data/borradorService';
const BORRADORES_NAMESPACE = 'cl.sii.sdi.lob.diii.mipyme.data.impl.BorradorApplicationService';
// El listado NO usa el sobre SDI por POST, a diferencia del RCV: el bundle lo
// declara con `createGetOperation` y el servidor lo confirma — un POST devuelve
// 500 con "No resource method found for POST" (medido). Es un GET simple.
const BORRADORES_LISTADO_URL = `${BORRADORES_BASE}/listaBorrador`;

// Emisión. Relevado en vivo el 2026-08-11; reemplaza a `mipeDocAlta.cgi`, que
// nunca existió (404) y que era a donde apuntaba el camino de navegador.
//
//   GET  mipeGenFacEx.cgi?PTDC_CODIGO=<tipo>   formulario
//   POST mipeDisplayPreView.cgi                previsualización — NO emite
//   POST mipeGenXMLFirma.cgi                   FIRMA — acá se emite
//
// El portal llega al formulario por `mipeLaunchPage.cgi?OPCION=<tipo>&TIPO=4`,
// que sólo hace un `location.replace` a `mipeGenFacEx.cgi`: por HTTP se va
// directo y ese salto se ahorra.
const FORM_EMISION_URL = `${CGI_BASE}/mipeGenFacEx.cgi`;
const PREVIEW_URL = `${CGI_BASE}/mipeDisplayPreView.cgi`;
// Guardar un BORRADOR: el botón "Guardar Borrador" del form de emisión cambia el
// action a este CGI y pone ES_BORR='TRUE'. Es el MISMO form (mismos campos que
// arma `armarCamposEmision`), no un endpoint aparte. Relevado del form real
// (relevarMipymeBorrador.ts). A diferencia de emitir, un borrador NO se firma:
// no es un DTE tributario, es reversible (se puede editar o descartar).
const GRABA_BORRADOR_URL = `${CGI_BASE}/mipeGrabaBorrador.cgi`;
// Mensaje de la página de éxito de mipeGrabaBorrador.cgi, relevado de un grabado
// real: "Su documento borrador ha sido grabado/actualizado con éxito". Se afloja
// para tolerar variantes que el portal podría usar según nuevo vs editar
// ("grabado con éxito", "actualizado con éxito") y la entidad HTML de la é: un
// grabado exitoso leído como rechazo haría reintentar y duplicar el borrador.
const GRABADO_OK = /borrador\s+ha\s+sido\s+(?:grabado\/actualizado|grabado|actualizado)[^.<]{0,20}con\s+(?:&eacute;|é|e)xito/i;
// OJO con el nombre: `mipeGenXMLFirma.cgi` NO emite. Arma el XML del DTE, le
// propone un folio y devuelve la página que pide la firma. Faltan tres pasos
// más, y el último es el que emite:
//
//   GET  getCertDigital.cgi?rut=&dv=   ¿hay certificado centralizado? → certId
//   POST postFirmaDigital.cgi          el SII firma el XML con ese certificado
//   POST mipeSendXML.cgi               EMITE
//
// Que el SII firme del lado servidor es lo que hace posible emitir por HTTP: en
// la otra modalidad ("certificado local") la firma la hace un plug-in del
// navegador con el certificado instalado en la máquina, y eso no se puede
// replicar desde acá.
const FIRMA_URL = `${CGI_BASE}/mipeGenXMLFirma.cgi`;
const CERT_DIGITAL_URL = `${CGI_BASE}/getCertDigital.cgi`;
const FIRMA_DIGITAL_URL = `${CGI_BASE}/postFirmaDigital.cgi`;
// ATENCIÓN: este POST EMITE un documento tributario real e irreversible. Es el
// único lugar del proyecto que lo hace. No agregarle llamadores sin una
// confirmación explícita del usuario.
const SEND_XML_URL = `${CGI_BASE}/mipeSendXML.cgi`;

// Los tres parámetros que identifican qué nodo del XML se firma. Salen del
// `signXmlCompatible` del plugin del portal (pluginsii-1.2.js) para el caso
// OpcionDTE, que es el de factura, exenta y nota de crédito. Las liquidaciones
// (43) y las exportaciones (110-112) usan otros nodos, y es una razón más para
// no emitirlas sin relevarlas.
const NODO_FIRMA_DTE = { nodo: 'dte:DTE', nodoId: 'dte:Documento', nameSpace: 'http://www.sii.cl/SiiDte' };

const TASA_IVA = 0.19;

// Tipos cuyo formulario se relevó en vivo. El resto de los que ofrece el portal
// (52 guía, 46 factura de compra, 43 liquidación, 110 exportación) usa el mismo
// CGI pero con campos propios que NO se relevaron: emitirlos sería adivinar los
// parámetros de un acto tributario, que es exactamente lo que esta migración
// vino a dejar de hacer.
const TIPOS_SOPORTADOS = [33, 34, 61] as const;

const TIPO_DTE_NOMBRES: Record<string, number> = {
  'Factura Electronica': 33,
  'Factura No afecta o exenta': 34,
  'Factura Exenta Electronica': 34,
  'Nota de Credito': 61,
  'Nota de Credito Electronica': 61,
  'Nota de Debito': 56,
  'Nota de Debito Electronica': 56,
  'Guia de Despacho': 52,
  // El portal escribe el nombre CON "Electronica" en el historial de recibidos
  // ("Guia de Despacho Electronica"). Sin esta variante el tipo salía en 0 —
  // medido en vivo, 3 de 100 documentos— y un consumidor que filtre por tipo los
  // pierde sin enterarse. Las demás familias ya tenían su par por la misma razón.
  'Guia de Despacho Electronica': 52,
  'Factura de Compra': 46,
  'Factura de Compra Electronica': 46,
};

// Cláusula corta para adjuntar al `motivo` de cualquier limitación de un
// día+tipo cuando el listado trajo documentos con un nombre de tipo que
// `TIPO_DTE_NOMBRES` no supo mapear (`tipoDte` cayó en `0`, ver el comentario
// del mapa más arriba). Esos documentos se INCLUYEN al trocear por folio o
// contraparte —no se descartan, ver `trocearPorEjeFino`—, pero si el
// resultado igual sorprende (menos folios de los esperados, un rango que no
// cierra), el mapa incompleto es una causa tan probable como el portal, y sin
// esta nota el diagnóstico apunta sólo al SII.
function notaTipoNoMapeado(sinMapear: number): string {
  if (sinMapear === 0) return '';
  return ` Ojo: el listado trajo ${sinMapear} documento${sinMapear === 1 ? '' : 's'} con un nombre de `
    + `tipo que TIPO_DTE_NOMBRES no reconoce (tipoDte cayó en 0); si este resultado sorprende, revisá `
    + `el mapa antes de asumir que es el portal.`;
}

export interface DteEmitidoMipyme {
  tipoDte: number;
  tipoDteNombre: string;
  folio: number;
  fecha: string;
  receptorRut: string;
  receptorNombre: string;
  monto: number;
  estado: string;
  // Identificador interno del documento que trae el link de cada fila. NO es el
  // folio y no se puede derivar de los datos de la fila: es el único parámetro
  // con el que el CGI de detalle (mipeGesDocEmi.cgi) acepta ser consultado, así
  // que se propaga en vez de descartarse.
  codigo: string;
}

export interface DteRecibidoMipyme {
  tipoDte: number;
  tipoDteNombre: string;
  folio: number;
  fecha: string;
  emisorRut: string;
  emisorNombre: string;
  monto: number;
  estado: string;
  codigo: string;
}

// El lado del respaldo: `RCP` son los documentos RECIBIDOS y `ENV` los emitidos.
// Son los valores del `<select name="ORIGEN">` del portal, no una convención de
// este repo.
export type OrigenRespaldo = 'RCP' | 'ENV';

export interface FiltrosRespaldoXml {
  empresaRut?: string;
  origen: OrigenRespaldo;
  fechaDesde: string;
  fechaHasta: string;
  tipoDte?: number;
  // La CONTRAPARTE, no "el receptor": con `origen: 'RCP'` es el emisor del
  // documento y con `ENV` es el receptor. El portal usa el mismo campo
  // (`RUT_RECP`) para los dos lados en esta pantalla —a diferencia del listado,
  // que sí los separa en `RUT_EMI`/`RUT_RECP`—, así que el nombre neutro es el
  // que no miente en ninguno de los dos casos.
  contraparteRut?: string;
  razonSocial?: string;
  folioDesde?: number;
  folioHasta?: number;
  maxTramos?: number;
}

// Un tramo es UNA descarga del SII: un `SetDTE` completo y válido por sí solo.
// Los tramos NO se concatenan en un XML único a propósito — dos `SetDTE` pegados
// no son un documento XML bien formado, y unificarlos obligaría a reescribir el
// contenido firmado por el emisor.
// Lo que devuelve UNA descarga de `download.cgi`. `vacio` marca el caso en que
// el portal confirmó que el filtro no trae documentos: no hay XML y tampoco hay
// nada que trocear (ver el comentario en `descargarTramo`).
interface RespuestaTramo {
  xml: string;
  excedeTope: boolean;
  vacio?: true;
}

// Cantidad de documentos que informa `lista_documentos.cgi` para el filtro
// recién fijado: `<div id="cant_reg" value="N">`, el mismo dato que usa el JS
// del portal para habilitar o esconder el botón de respaldo. `null` cuando la
// página no lo trae o no es un número — "no se sabe", que NO es lo mismo que
// cero.
export function cantidadRegistrosListado(html: unknown): number | null {
  if (typeof html !== 'string') return null;
  const m = /id=["']cant_reg["'][^>]*\bvalue=["'](\d+)["']/i.exec(html);
  return m ? Number(m[1]) : null;
}

export interface TramoRespaldoXml {
  fechaDesde: string;
  fechaHasta: string;
  documentos: number;
  xml: string;
}

// Un sub-rango que NO se pudo bajar y por qué. Reemplaza el `throw` que antes
// se llevaba puesto, junto con él, los tramos que sí habían salido bien: acá el
// sub-rango que falló queda registrado con precisión (para que el consumidor
// pueda pedirlo de nuevo, acotado) y el resto de la bisección sigue su curso.
export interface LimitacionRespaldoXml {
  fechaDesde: string;
  fechaHasta: string;
  motivo: string;
  // Reconstruible por máquina, no sólo por texto: cuando el motivo viene del
  // tercer nivel de troceo (folio para emitidos, contraparte para recibidos),
  // estos campos son EXACTAMENTE el filtro que el consumidor tiene que repetir
  // para pedir de nuevo ese sub-rango. Ausentes cuando el motivo es de fecha
  // (día lleno) o de tope de tramos sin haber entrado al tercer nivel.
  tipoDte?: number;
  contraparteRut?: string;
  folioDesde?: number;
  folioHasta?: number;
  // Es parte del filtro exacto a repetir tanto como `tipoDte`: si el caller
  // fijó `razonSocial`, hay que devolvérselo para que el reintento del
  // sub-rango no se olvide de acotar por ella.
  razonSocial?: string;
  // Discriminador ESTRUCTURADO de la causa del corte, para que un consumidor
  // (el ERP vía REST, o quien llame al scraper directo) no tenga que parsear
  // `motivo` en PROSA para saber qué acción corresponde. El criterio para
  // agregar un valor NUEVO no es "es un corte distinto", es "la acción que
  // induce en quien lo lee es distinta":
  //
  //   'PRESUPUESTO_TRAMOS': subir `maxTramos` (o acotar el rango) ARREGLA
  //   esto. Es el único caso, hoy, que hace que un respaldo con `ok:true` sea
  //   un respaldo PARCIAL comparado con uno que cubrió el rango entero sin
  //   cortarse.
  //
  //   'SII_NO_DISPONIBLE': el portal devolvió su página de error genérica
  //   varias veces seguidas (mismo vocabulario que `PortalSiiNoDisponible` en
  //   erroresConsulta.ts / `SII_NO_DISPONIBLE` en rest/rutas/comun.ts) — un
  //   fallo TRANSITORIO, no un límite. La acción correcta es esperar y
  //   reintentar más tarde, NUNCA subir el presupuesto: reintentar con más
  //   tramos contra un portal caído es el barrido de llamadas que
  //   ritmoSii.ts documenta como la causa real del bloqueo. Confundir esta
  //   causa con `PRESUPUESTO_TRAMOS` induce al consumidor a hacer exactamente
  //   lo que rompe.
  //
  //   'OTRA': agrupa el resto (tope de páginas de listado, folio único que
  //   excede por sí solo, demasiados folios únicos acumulados, tercer nivel
  //   apagado, día lleno sin tipo_dte...): ninguna acción genérica (ni subir
  //   `maxTramos` ni esperar) arregla estos casos por igual, así que no
  //   comparten causa con las de arriba. Ver `motivo` para el detalle
  //   accionable de cada uno.
  //
  // Parsear el texto de `motivo` para esta decisión es frágil: cambiar una
  // palabra (una traducción, una mejora de redacción) rompe la detección EN
  // SILENCIO — por eso el campo estructurado.
  //
  // Los 26 lugares que empujan una limitación clasifican TODOS con uno de
  // estos tres valores (revisado uno por uno con la pregunta de arriba:
  // "¿la acción que induce ayuda o hace daño?"). Sigue siendo opcional en el
  // TIPO (para no forzar un valor en cualquier objeto literal que lo omita
  // por error de compilación), pero en la práctica un `push` sin `causa` es
  // un bug de este archivo, no un caso esperado — si alguno se agrega sin
  // clasificar, `verificarRespaldoXml.ts` lo va a reportar como
  // `NO_CLASIFICADO` (ver ahí) para que no pase desapercibido.
  causa?: 'PRESUPUESTO_TRAMOS' | 'SII_NO_DISPONIBLE' | 'OTRA';
}

export interface RespaldoXmlResult {
  empresaRut: string;
  origen: OrigenRespaldo;
  fechaDesde: string;
  fechaHasta: string;
  documentos: number;
  tramos: TramoRespaldoXml[];
  limitaciones: LimitacionRespaldoXml[];
}

export interface FiltrosDteRecibidos {
  empresaRut?: string;
  tipoDte?: number;
  fechaDesde?: string;
  fechaHasta?: string;
  // El filtro por contraparte es por EMISOR, no por receptor: del lado recibido
  // la contraparte es quien emitió el documento.
  emisorRut?: string;
  razonSocial?: string;
  folio?: number;
  pagina?: number;
}

export interface DteRecibidosResult {
  documentos: DteRecibidoMipyme[];
  pagina: number;
  totalPaginas: number | null;
  empresaRut: string;
}

// Un borrador tal como lo devuelve la aplicación de borradores. Los nombres de
// los campos son los del SII —mayúsculas y guiones bajos incluidos— y no se
// renombran: son un contrato ajeno, y traducirlos obligaría a mantener un
// diccionario que se desactualiza en silencio cuando el SII agrega un campo.
export interface BorradorMipyme {
  codigo: string;
  tipoDte: number | null;
  campos: Record<string, unknown>;
}

export interface FiltrosDteEmitidos {
  // Opcional a propósito: si la persona opera UNA sola empresa en este portal,
  // se resuelve sola. Con varias, se exige elegir — devolver la primera sería
  // consultar un contribuyente distinto al que el llamador tenía en mente.
  empresaRut?: string;
  tipoDte?: number;
  fechaDesde?: string;
  fechaHasta?: string;
  receptorRut?: string;
  razonSocial?: string;
  folio?: number;
  pagina?: number;
}

export interface DteEmitidosResult {
  documentos: DteEmitidoMipyme[];
  // Qué página se pidió y cuántas hay. Sin las dos, una página inexistente
  // devuelve una lista vacía indistinguible de "esta empresa no emitió nada".
  // `totalPaginas` sale del "Página 1 de 3" del propio HTML; es null si esa
  // leyenda no está, y entonces no se puede afirmar cuántas hay.
  pagina: number;
  totalPaginas: number | null;
  empresaRut: string;
}

export interface LineaDteMipyme {
  nombre: string;
  cantidad: number;
  precioUnitario: number;
  unidad?: string;
}

export interface TotalesDte {
  subtotales: number[];
  neto: number;
  iva: number;
  total: number;
}

export interface EmisorFormulario {
  razonSocial: string;
  giro: string;
  acteco: string;
  direccion: string;
  comuna: string;
  ciudad: string;
  codigoSucursal: string;
  email: string;
  fechaEmision: string;
}

// Las entidades del portal llegan en las dos formas: nombradas (&aacute;) y
// NUMÉRICAS (&#205; por la Í, &#64; por la arroba). Las numéricas aparecen
// justamente en la razón social y el correo del emisor, que el POST de emisión
// reenvía: no decodificarlas emite el DTE con "&#205;" literal en el nombre del
// contribuyente.
//
// `&amp;` va ÚLTIMO por la misma razón que en `decodificar`: resolverlo primero
// convertiría un `&amp;#205;` escrito así por el SII en `&#205;`, y la pasada
// siguiente lo decodificaría dos veces.
export function decodificarEntidades(texto: string): string {
  return texto
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&aacute;/g, 'á').replace(/&eacute;/g, 'é').replace(/&iacute;/g, 'í')
    .replace(/&oacute;/g, 'ó').replace(/&uacute;/g, 'ú').replace(/&ntilde;/g, 'ñ')
    .replace(/&Aacute;/g, 'Á').replace(/&Eacute;/g, 'É').replace(/&Iacute;/g, 'Í')
    .replace(/&Oacute;/g, 'Ó').replace(/&Uacute;/g, 'Ú').replace(/&Ntilde;/g, 'Ñ')
    .replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
}

// Todos los campos de un <form> por nombre. Se usa sobre la PREVISUALIZACIÓN,
// cuyos 243 hidden son el documento completo ya normalizado por el SII: firmar
// es reenviarlos verbatim, así que este parseo es lo que separa "firmo lo que
// vi" de "firmo lo que creo que armé".
//
// OJO: NO sirve para el formulario de emisión. Ahí el HTML crudo trae 47
// <input> contra 67 en el DOM porque los <select> y varios campos los dibuja
// JavaScript; para ese lado está `parseEmisorDesdeFormulario`.
export function parseCamposFormulario(html: string, nombreForm: string): Record<string, string> {
  const apertura = new RegExp(`<form[^>]*name=["']${nombreForm}["'][^>]*>`, 'i').exec(html);
  if (!apertura) {
    throw new Error(
      `El portal mipyme no devolvió el formulario "${nombreForm}". La sesión pudo caer o el ` +
      `portal pudo cambiar; no se puede continuar con un documento a medias.`
    );
  }
  const desde = apertura.index + apertura[0].length;
  const cierre = html.indexOf('</form>', desde);
  const bloque = html.slice(desde, cierre === -1 ? undefined : cierre);

  const campos: Record<string, string> = {};
  for (const m of bloque.matchAll(/<input\b([^>]*)>/gi)) {
    const atributos = m[1];
    const nombre = /\bname\s*=\s*["']([^"']+)["']/i.exec(atributos)?.[1];
    if (!nombre) continue;
    const tipo = (/\btype\s*=\s*["']([^"']+)["']/i.exec(atributos)?.[1] ?? 'text').toLowerCase();
    // Los botones no son datos del documento y el navegador no los manda (sólo
    // viajaría el que se apretó, y acá el submit lo hace JavaScript).
    if (tipo === 'button' || tipo === 'submit' || tipo === 'reset') continue;
    // Un checkbox sin `checked` tampoco viaja. Mandarlo igual activaría bloques
    // del documento —referencias, otros impuestos— que el usuario no pidió.
    if ((tipo === 'checkbox' || tipo === 'radio') && !/\bchecked\b/i.test(atributos)) continue;
    campos[nombre] = decodificarEntidades(/\bvalue\s*=\s*["']([^"']*)["']/i.exec(atributos)?.[1] ?? '');
  }

  // Los <textarea> también viajan, y en la página de firma son los que importan:
  // `txtPlainText` trae el XML completo del DTE y `txtSignText` es donde va la
  // firma. Un parser que sólo mirara <input> mandaría el documento sin su XML.
  //
  // El contenido NO se decodifica: es XML, y sus `&lt;`/`&amp;` son parte del
  // dato que el SII va a firmar. Decodificarlos rompería la firma.
  for (const m of bloque.matchAll(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/gi)) {
    const nombre = /\bname\s*=\s*["']([^"']+)["']/i.exec(m[1])?.[1];
    if (nombre) campos[nombre] = m[2];
  }

  return campos;
}

// Datos del emisor que el formulario de emisión necesita de vuelta en el POST.
// Vienen de dos lugares y hay que ir a buscarlos a los dos:
//
//   - Del HTML: razón social, giro, acteco, correo, fecha.
//   - De un arreglo JavaScript embebido (`emisorDir`): dirección, comuna,
//     ciudad y el CÓDIGO DE SUCURSAL. El <input> EFXP_CDG_SII_SUCUR viene con
//     value="" y sólo lo llena el JS del portal al cargar la página, así que
//     leerlo del input manda la sucursal vacía en un documento tributario.
//
// El arreglo se lee con una regex sobre su literal, sin ejecutar JavaScript.
export function parseEmisorDesdeFormulario(html: string): EmisorFormulario {
  const valorDe = (nombre: string): string => {
    const patron = new RegExp(`<input\\b[^>]*\\bname\\s*=\\s*["']${nombre}["'][^>]*>`, 'i');
    const etiqueta = patron.exec(html)?.[0] ?? '';
    return decodificarEntidades(/\bvalue\s*=\s*["']([^"']*)["']/i.exec(etiqueta)?.[1] ?? '');
  };

  // Los dos arreglos traen una fila por opción del <select> que dibuja el JS, y
  // la PRIMERA es la que queda seleccionada al cargar la página. Se toma esa:
  // es el default que vería quien abre el formulario en el navegador. Una
  // empresa con varias sucursales o varios actecos tiene más filas, y elegir
  // otra es una decisión del emisor que hoy no se expone.
  //
  //   emisorDir    = [["DIRECCION","COMUNA","CIUDAD","CODIGO_SUCURSAL"," "], ...]
  //   emisorActEco = [["702000","ACTIVIDADES DE ..."], ...]
  const primeraFila = (nombre: string): string[] => {
    const fila = new RegExp(`var\\s+${nombre}\\s*=\\s*\\[\\s*\\[([^\\]]*)\\]`, 'i').exec(html)?.[1] ?? '';
    return [...fila.matchAll(/"([^"]*)"/g)].map(m => decodificarEntidades(m[1]));
  };
  const celdas = primeraFila('emisorDir');

  return {
    razonSocial: valorDe('EFXP_RZN_SOC'),
    giro: valorDe('EFXP_GIRO_EMIS'),
    // Igual que la sucursal: el <input> EFXP_ACTECO viene con value="" y el
    // código real sólo está en el arreglo. Un DTE sin actividad económica del
    // emisor no pasa la validación del portal.
    acteco: primeraFila('emisorActEco')[0] ?? '',
    direccion: celdas[0] ?? '',
    comuna: celdas[1] ?? '',
    // Llega vacía aunque el portal la exige. No se rellena acá: inventar la
    // ciudad del emisor en un DTE es peor que fallar pidiéndola.
    ciudad: celdas[2] ?? '',
    codigoSucursal: celdas[3] ?? '',
    email: valorDe('EFXP_EMAIL_EMISOR'),
    // Igual que la sucursal y el acteco: el <input type="date"> viene con
    // value="" y la fecha del portal está sólo en el arreglo `arrFecha`, que es
    // además la que el propio SII considera "hoy". Mandarla vacía hace que el
    // CGI rechace con "Debe ingresar el campo : Fecha emision" — un error que
    // llega escondido dentro de un alert() y es fácil leer como "falló el POST".
    //
    // No se usa el reloj local: la fecha válida es la del servidor del SII, y
    // el portal valida que no sea anterior a la autorización del documento.
    fechaEmision: fechaDesdeArreglo(html),
  };
}

// --- Datos de un receptor (tercero) -----------------------------------------
//
// El formulario de emisión autocompleta al receptor: al ingresar su DV, el JS
// del portal (`enviaCGI` en validaFacEx.js) REENVÍA el formulario entero a
// `mipeGenFacEx.cgi` y el CGI devuelve la misma página con los datos que el SII
// tiene registrados para ese RUT. Es la única vía conocida para leer del SII la
// DIRECCIÓN de un tercero: la consulta pública de situación tributaria no la
// entrega. No emite ni graba nada; es el mismo request que hace el navegador
// antes de que el usuario llene el detalle.
//
// Los datos vienen igual que los del emisor: en arreglos JavaScript embebidos,
// cerrados con una fila centinela de "0".
//
//   recptorDir   = [["DIRECCION","COMUNA","CIUDAD"], ..., ["0","0","0"]]
//   recptoActEco = [["CODIGO","GLOSA"], ..., ["0","0"]]

export interface DireccionReceptor {
  direccion: string;
  comuna: string;
  /** Muchas veces viene vacía: el SII no la tiene para todas las direcciones. */
  ciudad: string;
}

export interface ActividadReceptor {
  codigo: number | null;
  glosa: string;
}

export interface DatosReceptor {
  rut: string;
  razonSocial: string | null;
  direcciones: DireccionReceptor[];
  actividades: ActividadReceptor[];
  /** RUT de la empresa con la que se abrió el formulario (el "emisor" de contexto). */
  consultadoDesde: string;
}

// Filas de un arreglo JS de arreglos de strings, hasta la centinela "0".
function filasArregloJs(html: string, nombre: string): string[][] {
  const literal = new RegExp(`var\\s+${nombre}\\s*=\\s*(\\[[\\s\\S]*?\\]\\s*\\])\\s*;`, 'i').exec(html)?.[1];
  if (!literal) return [];
  const filas: string[][] = [];
  for (const fila of literal.matchAll(/\[([^[\]]*)\]/g)) {
    const celdas = [...fila[1].matchAll(/"([^"]*)"/g)].map(m => decodificarEntidades(m[1]).trim());
    if (celdas.length === 0 || celdas[0] === '0') break;
    filas.push(celdas);
  }
  return filas;
}

/**
 * Lee del formulario de emisión los datos del receptor que el SII autocompletó.
 * Devuelve `razonSocial: null` y listas vacías si el portal no completó nada.
 */
export function parseReceptorDesdeFormulario(html: string, rut: string, consultadoDesde: string): DatosReceptor {
  const etiqueta = /<input\b[^>]*\bname\s*=\s*["']EFXP_RZN_SOC_RECEP["'][^>]*>/i.exec(html)?.[0] ?? '';
  const razon = decodificarEntidades(/\bvalue\s*=\s*["']([^"']*)["']/i.exec(etiqueta)?.[1] ?? '').trim();

  return {
    rut,
    razonSocial: razon === '' ? null : razon,
    direcciones: filasArregloJs(html, 'recptorDir').map(c => ({
      direccion: c[0] ?? '', comuna: c[1] ?? '', ciudad: c[2] ?? '',
    })),
    actividades: filasArregloJs(html, 'recptoActEco').map(c => ({
      codigo: /^\d+$/.test(c[0] ?? '') ? Number(c[0]) : null,
      glosa: c[1] ?? '',
    })),
    consultadoDesde,
  };
}

// El mensaje de un `alert('...')` que el CGI mete en la página cuando rechaza el
// RUT (p. ej. "Rut Receptor no existe"). Null si no hay.
function alertaDelPortal(html: string): string | null {
  const m = /alert\s*\(\s*(["'])([\s\S]*?)\1\s*\)/i.exec(html.replace(/<script[^>]*src=[^>]*><\/script>/gi, ''));
  const texto = m ? decodificarEntidades(m[2]).replace(/\\n/g, ' ').trim() : '';
  return texto === '' ? null : texto;
}

// arrFecha = ["2026","08","11"] → "2026-08-11", el formato que espera el CGI.
function fechaDesdeArreglo(html: string): string {
  const fila = /var\s+arrFecha\s*=\s*\[([^\]]*)\]/i.exec(html)?.[1] ?? '';
  const partes = [...fila.matchAll(/"([^"]*)"/g)].map(m => m[1]);
  return partes.length === 3 ? partes.join('-') : '';
}

// La aritmética la hace el JavaScript del portal y los resultados VIAJAN en el
// POST: el CGI los recibe tal cual, no los recalcula. Hay que reproducirla, y
// el redondeo importa — `Math.round` sobre el neto por la tasa, medido contra
// el portal el 2026-08-11:
//
//   neto  1 → IVA 0     neto  3 → IVA 1     neto 10 → IVA 2
//
// De ahí sale que el neto mínimo emisible en una factura afecta sea 3: con 1 o
// 2 el IVA da 0 y el portal rechaza con "Valor IVA debe ser mayor a 0".
export function calcularTotales(lineas: LineaDteMipyme[]): TotalesDte {
  const subtotales = lineas.map(l => l.cantidad * l.precioUnitario);
  const neto = subtotales.reduce((a, b) => a + b, 0);
  const iva = Math.round(neto * TASA_IVA);
  return { subtotales, neto, iva, total: neto + iva };
}

export interface ReceptorDte {
  // El portal pide RUT y DV por separado, y valida el DV con módulo 11.
  rut: string;
  dv: string;
  razonSocial: string;
  giro: string;
  direccion: string;
  comuna: string;
  ciudad: string;
}

export interface ReferenciaDteMipyme {
  tipoDoc: number;
  folio: number;
  // AAAA-MM-DD, entre 2002-08-01 y 2050-12-31 según valida el portal.
  fecha: string;
  razon?: string;
  // 1 anula, 2 corrige texto, 3 corrige montos. Obligatorio en nota de crédito.
  codigo?: 1 | 2 | 3;
}

export interface EmitirDteParams {
  empresaRut?: string;
  tipoDte: number;
  receptor: ReceptorDte;
  lineas: LineaDteMipyme[];
  // 1 Contado, 2 Crédito, 3 Sin Costo. El portal trae Crédito por defecto.
  formaPago?: 1 | 2 | 3;
  // El portal exige la ciudad del emisor y no la trae cargada. Si no viene, se
  // usa la comuna: es lo que hace cualquiera llenando el formulario a mano, y
  // es preferible a fallar por un campo que el propio SII dejó vacío.
  ciudadEmisor?: string;
  fechaEmision?: string;
  referencias?: ReferenciaDteMipyme[];
}

export interface ResumenDte {
  tipoDte: number;
  emisorRut: string;
  emisorRazonSocial: string;
  receptorRut: string;
  receptorRazonSocial: string;
  fechaEmision: string;
  neto: number;
  iva: number;
  total: number;
}

export interface PrevisualizacionDte {
  emitido: false;
  resumen: ResumenDte;
  // Los 243 hidden del form PreViewDTE. Es el documento tal como el SII lo
  // normalizó; firmarlo es reenviarlos sin tocar nada.
  campos: Record<string, string>;
}

export interface DteEmitido {
  emitido: true;
  folio: number;
  resumen: ResumenDte;
}

export interface BorradorGuardado {
  // false = simulación (confirmar:false), no se guardó nada.
  guardado: boolean;
  resumen: ResumenDte;
  // EHDR_CODIGO del borrador. Al EDITAR es el id que se pasó; al crear uno NUEVO
  // es `null`, porque la respuesta de grabado del SII no lo devuelve — hay que
  // buscarlo con list-borradores. La simulación NO verifica que un borrador a
  // editar exista: sólo valida el documento y devuelve el id de entrada.
  borradorId: string | null;
}

export class MipymeHttpScraper {
  constructor(
    private http: SiiHttpClient,
    private session: SessionManager
  ) {}

  // Las consultas por HTTP necesitan el cookie jar. Se verifica ANTES de tocar
  // la red para no abrir una sesión en el SII que no se va a poder usar y que
  // igual cuenta para el límite de sesiones simultáneas.
  //
  // Este comentario decía "que sólo produce la autenticación con certificado".
  // Dejó de ser cierto en el PR #55: las DOS estrategias producen el jar, y la
  // lectura de mipyme anda con clave tributaria (ver
  // SessionManager.assertPuedeEntregarCookieJar, que ya no rechaza nada). El
  // certificado sigue siendo obligatorio sólo para `emitirDte`, porque firmar lo
  // necesita de verdad.
  async listEmpresas(): Promise<Empresa[]> {
    this.session.assertPuedeEntregarCookieJar();
    return this.parseEmpresas(await this.http.get(SEL_EMPRESA_URL));
  }

  // La empresa activa del portal mipyme es estado del lado del SERVIDOR: el POST
  // de selección no escribe ninguna cookie que podamos inspeccionar (medido
  // comparando el cookie jar antes y después). O sea que dos consultas con
  // empresas distintas se pisan igual que con el navegador —A selecciona, B
  // selecciona, A lee, y A devuelve datos de B como si fueran propios—, así que
  // el ciclo completo va serializado. El candado no es herencia del navegador.
  async listDteEmitidos(filtros: FiltrosDteEmitidos): Promise<DteEmitidosResult> {
    const pagina = filtros.pagina ?? 1;
    if (!Number.isInteger(pagina) || pagina < 1) {
      throw new Error(`pagina debe ser un entero mayor o igual a 1; se recibió ${filtros.pagina}`);
    }
    this.session.assertPuedeEntregarCookieJar();

    return this.session.conEmpresaExclusiva(async () => {
      const empresas = this.parseEmpresas(await this.http.get(SEL_EMPRESA_URL));
      const empresaRut = this.resolverEmpresa(empresas, filtros.empresaRut);

      await this.http.postForm(SEL_EMPRESA_URL, { RUT_EMP: empresaRut });

      const html = await this.http.get(HISTORIAL_URL, this.params(filtros, pagina));
      // Dos asserts explícitos y separados: cada uno chequea UNA cosa (ver el
      // comentario de `assertNoPaginaDeErrorDelPortal`), y ninguno esconde al
      // otro detrás de un nombre que sólo anuncia el primero.
      this.assertEmpresaSeleccionada(html);
      this.assertNoPaginaDeErrorDelPortal(html);

      return {
        documentos: this.parseHistorial(html),
        pagina,
        totalPaginas: this.parseTotalPaginas(html),
        empresaRut,
      };
    });
  }

  // El lado RECIBIDO del historial. Mismo ciclo que emitidos y por las mismas
  // razones: la empresa activa es estado del servidor, así que seleccionar y
  // consultar van juntos en la sección crítica o dos consultas concurrentes se
  // pisan y una devuelve los documentos de la otra.
  async listDteRecibidos(filtros: FiltrosDteRecibidos): Promise<DteRecibidosResult> {
    const pagina = filtros.pagina ?? 1;
    if (!Number.isInteger(pagina) || pagina < 1) {
      throw new Error(`pagina debe ser un entero mayor o igual a 1; se recibió ${filtros.pagina}`);
    }
    this.session.assertPuedeEntregarCookieJar();

    return this.session.conEmpresaExclusiva(async () => {
      const empresas = this.parseEmpresas(await this.http.get(SEL_EMPRESA_URL));
      const empresaRut = this.resolverEmpresa(empresas, filtros.empresaRut);

      await this.http.postForm(SEL_EMPRESA_URL, { RUT_EMP: empresaRut });

      const html = await this.http.get(
        HISTORIAL_RECIBIDOS_URL, this.paramsRecibidos(filtros, pagina));
      // Dos asserts explícitos y separados: cada uno chequea UNA cosa (ver el
      // comentario de `assertNoPaginaDeErrorDelPortal`), y ninguno esconde al
      // otro detrás de un nombre que sólo anuncia el primero.
      this.assertEmpresaSeleccionada(html);
      this.assertNoPaginaDeErrorDelPortal(html);

      return {
        documentos: this.parseHistorialRecibidos(html),
        pagina,
        totalPaginas: this.parseTotalPaginas(html),
        empresaRut,
      };
    });
  }

  /**
   * Datos que el SII tiene registrados para un TERCERO (razón social,
   * direcciones con comuna y ciudad, actividades), leídos del autocompletado
   * del receptor en el formulario de factura. Requiere una sesión con al menos
   * una empresa en Facturación Gratuita, pero el RUT consultado puede ser
   * cualquiera. Solo lectura: no emite ni graba borradores.
   */
  async datosReceptor(rutReceptor: string, empresaRut?: string): Promise<DatosReceptor> {
    const { rut, dv } = partirRut(rutReceptor, 'RUT del receptor');
    if (dv !== digitoVerificador(rut)) {
      throw new Error(`RUT ${rut}-${dv} inválido: para ${rut} el dígito verificador es ${digitoVerificador(rut)}.`);
    }
    this.session.assertPuedeEntregarCookieJar();

    return this.session.conEmpresaExclusiva(async () => {
      const empresas = this.parseEmpresas(await this.http.get(SEL_EMPRESA_URL));
      const resuelta = this.resolverEmpresa(empresas, empresaRut);
      await this.http.postForm(SEL_EMPRESA_URL, { RUT_EMP: resuelta });

      const formHtml = await this.http.get(FORM_EMISION_URL, { PTDC_CODIGO: '33' });
      this.assertEmpresaSeleccionada(formHtml);

      // Mismo POST que dispara `enviaCGI`: el formulario completo con RUT y DV.
      const campos = parseCamposFormulario(formHtml, 'VIEW_EFXP');
      campos.EFXP_RUT_RECEP = rut;
      campos.EFXP_DV_RECEP = dv;
      const html = await this.http.postForm(FORM_EMISION_URL, campos, { charset: 'latin1' });
      this.assertEmpresaSeleccionada(html);

      const datos = parseReceptorDesdeFormulario(html, `${rut}-${dv}`, resuelta);
      if (datos.razonSocial === null && datos.direcciones.length === 0) {
        const alerta = alertaDelPortal(html);
        throw new RecursoNoEncontrado(
          `El SII no autocompletó datos para el RUT ${rut}-${dv}`
          + (alerta ? ` (el portal respondió: "${alerta}").` : '.'));
      }
      return datos;
    });
  }

  /**
   * PDF de un documento del portal, emitido o recibido.
   *
   * Se identifica por el `codigo` que publica el listado y NO por el folio: el
   * folio se repite entre emisores y entre tipos de documento, así que no
   * identifica nada por sí solo. Es el mismo criterio que el PDF de BHE, que va
   * por código de barras y no por folio.
   */
  async dtePdf(codigo: string, empresaRut?: string): Promise<Buffer> {
    if (!/^\d+$/.test(codigo.trim())) {
      throw new Error(
        `El codigo del documento tiene que ser el que devuelve el listado del portal `
        + `(sólo dígitos); se recibió "${codigo.slice(0, 40)}".`);
    }
    this.session.assertPuedeEntregarCookieJar();

    return this.session.conEmpresaExclusiva(async () => {
      const empresas = this.parseEmpresas(await this.http.get(SEL_EMPRESA_URL));
      const resuelta = this.resolverEmpresa(empresas, empresaRut);
      // Sin la selección, el CGI responde "Su requerimiento no ha sido bien
      // recepcionado" — un error genérico que manda a revisar el navegador
      // cuando lo que falta es el contexto de empresa.
      await this.http.postForm(SEL_EMPRESA_URL, { RUT_EMP: resuelta });

      const { contenido, contentType } = await this.http.getBinario(
        PDF_DOCUMENTO_URL, { CODIGO: codigo.trim() });

      // El CGI responde 200 con HTML cuando algo falla, así que el status no
      // distingue nada: lo que separa un PDF de un error es el Content-Type. Sin
      // este chequeo el fallo viajaría como un "PDF" que ningún lector abre.
      if (!/application\/pdf/i.test(contentType)) {
        // Texto COMPLETO, no un slice: el título («Error al contribuyente»)
        // vive en el `<head>` y el aviso («no se puede responder...») al
        // final del `<body>`, envueltos en el layout del portal (menú, JS,
        // hojas de estilo). Un slice que corte entre los dos deja pasar la
        // página sin detectarla — verificado contra una versión con varios
        // KB de relleno entre ambas frases.
        const cuerpo = contenido.toString('latin1');
        // La misma página de error genérica del portal puede salir acá en vez
        // del historial: mismo síntoma, mismo tipo. Va ANTES del Error
        // genérico de más abajo para que un integrador vea un solo código
        // (`SII_NO_DISPONIBLE`) para un solo síntoma, sea cual sea la
        // superficie por la que entró.
        this.assertNoPaginaDeErrorDelPortal(cuerpo);
        const codigoSii = cuerpo.match(/CODIGO:\s*([\d.\-]+)/)?.[1];
        throw new Error(
          `El portal mipyme no devolvió un PDF para el documento ${codigo.slice(0, 40)} `
          + `(Content-Type: ${contentType || 'sin declarar'})`
          + `${codigoSii ? `, código del SII ${codigoSii}` : ''}.`);
      }
      return contenido;
    });
  }

  /**
   * Respaldo XML de los DTE de un rango de fechas, tal como lo entrega el
   * portal: el `SetDTE` firmado, sin reescribir.
   *
   * Es la fuente buena para procesar documentos recibidos. El PDF de
   * `dtePdf` sirve para MIRAR un documento; el XML trae el detalle línea a línea
   * (`NmbItem`, `QtyItem`, `PrcItem`, `MontoItem`) y el giro del emisor
   * (`Acteco`, `GiroEmis`) en campos, sin parsear una maqueta de impresión.
   *
   * El SII no entrega más de 20 documentos por descarga, así que un rango que
   * los exceda se parte en dos por la mitad y cada mitad se pide aparte
   * (recursivamente). Cada tramo devuelto es un `SetDTE` independiente.
   */
  async respaldoXml(filtros: FiltrosRespaldoXml): Promise<RespaldoXmlResult> {
    const { fechaDesde, fechaHasta } = filtros;
    if (!FECHA_ISO.test(fechaDesde) || !FECHA_ISO.test(fechaHasta)) {
      throw new Error(
        `Las fechas del respaldo van en formato YYYY-MM-DD; se recibió `
        + `"${fechaDesde}" y "${fechaHasta}".`);
    }
    // El formato no basta: `2026-02-31` lo cumple y no existe. El schema REST ya
    // lo rechaza, y el chequeo se repite acá porque es una invariante de ESTE
    // método —hace aritmética con las fechas— y no de quien lo llame: sin él,
    // una fecha imposible sale como RangeError desde `toISOString`, recién al
    // trocear y sin decir cuál era el problema.
    for (const fecha of [fechaDesde, fechaHasta]) {
      if (!esFechaDelCalendario(fecha)) {
        throw new Error(`${fecha} no es una fecha del calendario.`);
      }
    }
    if (fechaDesde > fechaHasta) {
      throw new Error(
        `El rango del respaldo está invertido: ${fechaDesde} es posterior a ${fechaHasta}.`);
    }
    // Las invariantes de folio también acá y no sólo en el schema REST: este
    // método es público y lo llaman el core y los scripts. Un `folioHasta` sin
    // `folioDesde` mandaría `FOLIO=''` con `FOLIOHASTA='20'` — un filtro a
    // medias que el portal acepta y que devuelve cualquier cosa, en silencio.
    if (filtros.folioHasta != null && filtros.folioDesde == null) {
      throw new Error('folioHasta requiere folioDesde: el portal filtra por rango, no por extremo superior.');
    }
    if (filtros.folioDesde != null && filtros.folioHasta != null
        && filtros.folioDesde > filtros.folioHasta) {
      throw new Error(
        `El rango de folios está invertido: ${filtros.folioDesde} es mayor que ${filtros.folioHasta}.`);
    }

    const maxTramos = filtros.maxTramos ?? MAX_TRAMOS_POR_DEFECTO;
    // El techo se valida ACÁ y no sólo en el schema REST: el schema protege a la
    // ruta, pero este método es público y `core.respaldoXml` lo llama directo.
    // Un caller interno con maxTramos: 500 convertiría una request en el barrido
    // que ritmoSii.ts documenta como causa de bloqueo del portal, sin pasar por
    // ninguna validación. El límite es del scraper porque el riesgo es suyo.
    if (!Number.isInteger(maxTramos) || maxTramos < 1 || maxTramos > MAX_TRAMOS_ABSOLUTO) {
      throw new Error(
        `maxTramos debe ser un entero entre 1 y ${MAX_TRAMOS_ABSOLUTO}; se recibió ${filtros.maxTramos}`);
    }
    this.session.assertPuedeEntregarCookieJar();

    return this.session.conEmpresaExclusiva(async () => {
      const empresas = this.parseEmpresas(await this.http.get(SEL_EMPRESA_URL));
      const empresaRut = this.resolverEmpresa(empresas, filtros.empresaRut);
      await this.http.postForm(SEL_EMPRESA_URL, { RUT_EMP: empresaRut });

      // `auth.cgi` abre el contexto de descarga. Va DESPUÉS de seleccionar la
      // empresa: la empresa activa es estado del servidor, y este CGI se apoya
      // en ella.
      await this.http.get(AUTH_DESCARGA_URL);

      const [rut, dv] = this.partirRut(empresaRut);
      const tramos: TramoRespaldoXml[] = [];
      const limitaciones: LimitacionRespaldoXml[] = [];
      // Leído UNA sola vez acá y no en cada llamada dentro del loop de
      // bisección: el flag es de ARRANQUE, y una request larga (varios días,
      // varias bisecciones) no puede quedar mitad con el tercer nivel
      // prendido y mitad con él apagado sólo porque alguien tocó el env a
      // mitad de camino. `filtros.origen` no cambia dentro de esta llamada
      // (una `respaldoXml` es siempre de un solo origen), así que el eje
      // consultado queda fijo para toda la recursión — no hay riesgo de leer
      // folio acá y contraparte más abajo.
      const tercerNivelOn = tercerNivelHabilitado(filtros.origen === 'ENV' ? 'folio' : 'contraparte');
      await this.acumularTramos(
        // Dos contadores, no uno: listado (`mipeAdminDocs*.cgi`) y descarga
        // (`lista_documentos.cgi`/`download.cgi`) son CGI distintos que
        // pueden fallar de forma independiente contra el portal real. Cada
        // uno arranca en 0 y viaja por REFERENCIA a través de toda la
        // recursión (bisección + tercer nivel), igual que `descargas`. Ver
        // `DIAS_PORTAL_CAIDO_PARA_CORTAR`.
        {
          rut, dv, filtros, empresaRut, descargas: 0, tercerNivelOn,
          diasPortalCaidoListado: 0, diasPortalCaidoDescarga: 0,
        },
        fechaDesde, fechaHasta, tramos, limitaciones, maxTramos);

      return {
        empresaRut,
        origen: filtros.origen,
        fechaDesde,
        fechaHasta,
        documentos: tramos.reduce((n, t) => n + t.documentos, 0),
        tramos,
        // Un `maxTramos` bajo hace que CADA hoja pendiente de la bisección
        // empuje su propia limitación, aunque sean vecinas y el motivo sea
        // idéntico (todas dicen "necesita más de N tramos"): sin fusionar, el
        // consumidor pediría de nuevo un sub-rango por hoja cuando un solo
        // pedido —el rango unido— alcanza.
        limitaciones: this.fusionarLimitacionesContiguas(limitaciones),
      };
    });
  }

  // Junta limitaciones ADYACENTES (el día siguiente al fin de una es el inicio
  // de la próxima) con el MISMO texto de `motivo` en una sola, con el rango
  // unido. El texto exacto es el único discriminador de fusión (ver el
  // comentario de más abajo sobre por qué no se usa `causa` acá): dos
  // limitaciones con motivos distintos —un día lleno al lado de un corte por
  // tope de tramos— NO se fusionan aunque sean contiguas, porque el
  // consumidor perdería la distinción entre "pedí este día con tipo_dte" y
  // "acortá el rango".
  //
  // Se ordena por `fechaDesde` primero porque la bisección no las produce en
  // orden: la rama izquierda de un nivel se resuelve entera (incluida su propia
  // sub-bisección) antes de arrancar la derecha, así que dos limitaciones
  // vecinas en el calendario pueden llegar lejos una de la otra en el arreglo.
  //
  // OJO: el motivo de "día lleno" EMBEBE la fecha del día en el texto (`El día
  // 2026-08-05 tiene más de...`), así que dos días llenos consecutivos NUNCA
  // fusionan por esta vía — el texto de cada uno ya difiere aunque la causa sea
  // la misma. Es razonable: cada día lleno se reintenta aparte con `tipo_dte`
  // (o, desde el tercer nivel, por folio/contraparte), y unificar el mensaje de
  // dos días distintos sería menos preciso que tenerlos por separado.
  private fusionarLimitacionesContiguas(limitaciones: LimitacionRespaldoXml[]): LimitacionRespaldoXml[] {
    const ordenadas = [...limitaciones].sort((a, b) => a.fechaDesde.localeCompare(b.fechaDesde));
    const fusionadas: LimitacionRespaldoXml[] = [];
    for (const actual of ordenadas) {
      const anterior = fusionadas[fusionadas.length - 1];
      const contigua = anterior != null
        && aIsoUtc(Date.parse(`${anterior.fechaHasta}T00:00:00Z`) + DIA_MS) === actual.fechaDesde;
      // El mismo `motivo` textual no alcanza: al fusionar se conserva
      // `tipoDte`/`folioDesde`/`folioHasta`/`contraparteRut`/`razonSocial` de
      // `anterior` y se descartan los de `actual` — dos limitaciones del
      // tercer nivel con el mismo motivo genérico ("necesita más de N
      // tramos...") pero `contraparteRut` distinto fusionarían en una que
      // sólo menciona la PRIMERA contraparte, perdiendo la segunda. Exigir
      // estos cinco campos iguales (incluido `undefined === undefined`, el
      // caso sin tercer nivel) es lo que hace la fusión segura.
      const mismosCamposTercerNivel = anterior != null
        && anterior.tipoDte === actual.tipoDte
        && anterior.folioDesde === actual.folioDesde
        && anterior.folioHasta === actual.folioHasta
        && anterior.contraparteRut === actual.contraparteRut
        && anterior.razonSocial === actual.razonSocial;
      // A propósito NO se usa `causa` acá aunque exista: descarga principal,
      // listado y tercer nivel son tres superficies del portal que fallan de
      // forma INDEPENDIENTE, y ya nos costó una vez en esta rama unificar un
      // conteo entre dos de ellas (portal caído en listado/descarga) — el
      // éxito de una borró la racha de fallas de la otra. Fusionar por
      // `causa` repetiría ese daño: el consumidor perdería de vista qué
      // superficie topó. El texto exacto del motivo es el único
      // discriminador de fusión; `causa` queda para la marca del reporte.
      if (anterior != null && contigua && anterior.motivo === actual.motivo && mismosCamposTercerNivel) {
        anterior.fechaHasta = actual.fechaHasta;
      } else {
        fusionadas.push({ ...actual });
      }
    }
    return fusionadas;
  }

  // El troceo: pide el rango y, si el SII contesta que son más de 20, lo parte
  // en dos y baja cada mitad. Se hace por BISECCIÓN y no estimando desde el
  // listado porque el conteo del listado y el de la descarga no tienen por qué
  // coincidir —filtran distinto—, y porque así el corte lo decide el SII, que es
  // el único que sabe cuántos documentos hay.
  private async acumularTramos(
    ctx: {
      rut: string; dv: string; filtros: FiltrosRespaldoXml; empresaRut: string; descargas: number;
      tercerNivelOn: boolean; diasPortalCaidoListado: number; diasPortalCaidoDescarga: number;
    },
    desde: string,
    hasta: string,
    tramos: TramoRespaldoXml[],
    limitaciones: LimitacionRespaldoXml[],
    maxTramos: number
  ): Promise<void> {
    // El tope cuenta DESCARGAS, no tramos logrados. Contar sólo los tramos que
    // salieron bien dejaba el caso peor sin techo: si cada intento excede el
    // tope del SII, no se acumula ninguno y la bisección seguía bajando hasta el
    // día, gastando una llamada por nivel sin que el contador se moviera nunca.
    //
    // Ya NO se lanza: [desde, hasta] es justo el rango que no se alcanzó a
    // pedir, así que se registra como limitación de ESE rango —con precisión,
    // para que el consumidor pueda pedirlo después— y se corta la recursión acá
    // sin tocar los tramos hermanos, que ya se bajaron o se van a bajar por su
    // cuenta.
    if (ctx.descargas >= maxTramos) {
      limitaciones.push({
        fechaDesde: desde,
        fechaHasta: hasta,
        causa: 'PRESUPUESTO_TRAMOS',
        motivo:
          `El respaldo de ${ctx.empresaRut} necesita más de ${maxTramos} tramos para respetar el `
          + `tope de ${TOPE_DOCUMENTOS_SII} documentos por descarga del SII. Pedí un rango más corto `
          + `o filtrá por tipo de documento; subir el tope convierte la consulta en un barrido, que `
          + `es lo que hace que el SII bloquee el portal.`,
      });
      return;
    }

    // Corte temprano: el mismo colapso que el de arriba (por presupuesto),
    // pero por causa DISTINTA. Dos contadores, no uno, porque listado
    // (`mipeAdminDocs*.cgi`) y descarga (`lista_documentos.cgi`/
    // `download.cgi`) son CGI distintos que se observó fallar por separado
    // contra el SII real: un reset compartido borraba los fallos de un lado
    // con el éxito del otro y el corte nunca se alcanzaba. `diasPortalCaido-
    // Descarga` lo incrementan la descarga principal de acá abajo y la
    // descarga por folio del tercer nivel (`descargarGrupoConBiseccion`);
    // `diasPortalCaidoListado` lo incrementan `listarEmitidosDelDia`/
    // `listarRecibidosDelDia`. El corte se dispara si CUALQUIERA de los dos
    // llega al tope. [desde, hasta] en este punto de la recursión es justo
    // el rango que todavía no se intentó —la bisección visita el calendario
    // en orden— y se colapsa entero en UNA limitación, igual que el colapso
    // por presupuesto.
    if (ctx.diasPortalCaidoListado >= DIAS_PORTAL_CAIDO_PARA_CORTAR
        || ctx.diasPortalCaidoDescarga >= DIAS_PORTAL_CAIDO_PARA_CORTAR) {
      const dias = Math.max(ctx.diasPortalCaidoListado, ctx.diasPortalCaidoDescarga);
      limitaciones.push({
        fechaDesde: desde,
        fechaHasta: hasta,
        // Portal caído, no presupuesto: subir maxTramos acá sería el mismo
        // barrido de llamadas que ritmoSii.ts documenta como la causa del
        // bloqueo.
        causa: 'SII_NO_DISPONIBLE',
        // Sin el rango (${desde}..${hasta}) embebido en el texto a propósito
        // —ya viaja en `fechaDesde`/`fechaHasta`—: un motivo genérico es lo
        // que permite que `fusionarLimitacionesContiguas` una los VARIOS
        // tramos de corte que puede dejar un rango ancho (la bisección no
        // resetea el contador entre subárboles hermanos) en una sola
        // limitación con el rango total, en vez de repetirle al consumidor
        // el mismo diagnóstico una vez por subárbol.
        motivo:
          `El portal del SII respondió su página de error genérica en ${dias} días consecutivos: `
          + `parece estar caído, no ser un problema puntual de este tramo. Se abandona para no `
          + `seguir insistiendo contra un portal caído; reintentá más tarde.`,
      });
      return;
    }

    // Piso ESTRUCTURAL, no colgado de `excedeTope`: si el rango a pedir es
    // más ancho que el confiable (ver `ANCHO_MAXIMO_DIAS_RANGO_FECHA`), se
    // parte SIN descargarlo y se recursa sobre los tramos resultantes.
    // Partir antes de pedir es parte del punto: medido en vivo, esa llamada
    // ancha no avisa nada —vuelve `excedeTope: false` con un tramo
    // truncado—, así que ni siquiera vale la pena hacerla. Esto NO consume
    // presupuesto de `maxTramos` (que cuenta DESCARGAS, no particiones):
    // dividir un rango ancho es gratis en llamadas contra el portal, sólo
    // cuesta CPU local.
    //
    // La partición es PAREJA (`partirParejoPorAncho`), no la bisección por
    // la mitad de `partirRango`: acá se sabe de antemano el ancho total del
    // rango, así que se reparte en el MÍNIMO de tramos posible en vez de
    // bisectar a ciegas (ver el comentario de esa función para el porqué —
    // cada tramo de más acá es una descarga de más contra un presupuesto
    // que no se puede subir).
    //
    // Va DESPUÉS de los dos cortes de arriba (presupuesto y portal caído) a
    // propósito: si el presupuesto ya se agotó o el portal ya está caído,
    // no tiene sentido seguir partiendo un rango que de todas formas no se
    // va a poder pedir.
    if (diasDelRango(desde, hasta) > ANCHO_MAXIMO_DIAS_RANGO_FECHA) {
      const partes = partirParejoPorAncho(desde, hasta, ANCHO_MAXIMO_DIAS_RANGO_FECHA);
      for (const [subDesde, subHasta] of partes) {
        await this.acumularTramos(ctx, subDesde, subHasta, tramos, limitaciones, maxTramos);
      }
      return;
    }

    // La pausa va antes de cada descarga menos la primera: son varias llamadas
    // seguidas al mismo CGI, que es la firma que el SII penaliza.
    if (ctx.descargas > 0) await esperar(pausaConfigurada());
    ctx.descargas += 1;

    // ESTE es el camino que corre SIEMPRE, con o sin
    // `RESPALDO_XML_TERCER_NIVEL` (que en producción está apagado): a
    // diferencia de `listarEmitidosDelDia`/`listarRecibidosDelDia`, que sólo
    // se alcanzan con el flag prendido, `descargarTramo` (vía
    // `descargarTramoSeguro`, ver ahí el porqué de este wrapper único) es la
    // descarga principal y corre en TODA empresa.
    const resultado = await this.descargarTramoSeguro(ctx, desde, hasta);
    if ('error' in resultado) {
      limitaciones.push({
        fechaDesde: desde,
        fechaHasta: hasta,
        // `descargarTramoSeguro` sólo devuelve `error` para
        // `PortalSiiNoDisponible` (ver ahí): siempre es portal caído, nunca
        // presupuesto.
        causa: 'SII_NO_DISPONIBLE',
        motivo:
          `El portal del SII no contestó para ${desde}${desde !== hasta ? `..${hasta}` : ''}: `
          + `${resultado.error.message}`,
      });
      return;
    }
    const respuesta = resultado;
    if (respuesta.excedeTope) {
      if (desde === hasta) {
        // El filtro por fecha se agotó: un solo día no se puede partir más. Con
        // `tipo_dte` puesto queda un eje MÁS FINO —folio o contraparte, según el
        // origen— y ahí es donde entra el tercer nivel de troceo; sin
        // `tipo_dte` ese eje no existe todavía (lo maneja el consumidor
        // pidiendo por tipo), y se registra la limitación de siempre.
        if (ctx.filtros.tipoDte != null) {
          if (!ctx.tercerNivelOn) {
            // Ver el comentario de `tercerNivelHabilitado` en ritmoSii.ts:
            // cada eje tiene SU PROPIA variable, así que el `motivo` nombra
            // la del eje que corresponde y sólo la de ese eje. El `motivo` se
            // ramifica por `ctx.filtros.origen` para no mandar a un
            // consumidor de `emitidos` (eje folio, ya verificado) a verificar
            // el eje de contraparte, que no tiene nada que ver con su
            // pedido.
            const esEmitidos = ctx.filtros.origen === 'ENV';
            const motivoEje = esEmitidos
              ? 'el eje de folio (emitidos) ya se verificó en vivo contra el SII real'
              : 'el eje de contraparte, que usan los recibidos, todavía NO se verificó contra el SII real';
            limitaciones.push({
              fechaDesde: desde,
              fechaHasta: hasta,
              tipoDte: ctx.filtros.tipoDte,
              // Ni presupuesto ni portal caído: es una decisión de
              // configuración (el flag apagado). Subir maxTramos o reintentar
              // no cambia nada; la acción está en el propio motivo.
              causa: 'OTRA',
              motivo: esEmitidos
                ? `El día ${desde} tiene más de ${TOPE_DOCUMENTOS_SII} documentos del tipo `
                  + `${ctx.filtros.tipoDte} y el tercer nivel de troceo por folio está DESACTIVADO `
                  + `por defecto: ${motivoEje}. Activalo con RESPALDO_XML_TERCER_NIVEL_FOLIO=1.`
                : `El día ${desde} tiene más de ${TOPE_DOCUMENTOS_SII} documentos del tipo `
                  + `${ctx.filtros.tipoDte} y el tercer nivel de troceo por contraparte está `
                  + `DESACTIVADO por defecto: ${motivoEje}. Activalo con `
                  + 'RESPALDO_XML_TERCER_NIVEL_CONTRAPARTE=1 recién después de verificar en vivo '
                  + 'el eje de contraparte con src/scripts/verificarRespaldoXml.ts '
                  + '(VERIF_TIPO_DTE + VERIF_CONTRAPARTE).',
            });
            return;
          }
          await this.trocearPorEjeFino(ctx, desde, tramos, limitaciones, maxTramos);
          return;
        }
        limitaciones.push({
          fechaDesde: desde,
          fechaHasta: hasta,
          // Ni presupuesto ni portal caído: el día genuinamente tiene más
          // documentos de los que el SII entrega por descarga, y el eje que
          // falta (tipo_dte) lo tiene que aportar el consumidor.
          causa: 'OTRA',
          motivo:
            `El día ${desde} tiene más de ${TOPE_DOCUMENTOS_SII} documentos y el SII no entrega más `
            + `por descarga. El filtro por fecha ya no se puede afinar: pedí ese día con tipo_dte `
            + `para partirlo por tipo de documento.`,
        });
        return;
      }
      const [primerFin, segundoInicio] = this.partirRango(desde, hasta);
      await this.acumularTramos(ctx, desde, primerFin, tramos, limitaciones, maxTramos);
      await this.acumularTramos(ctx, segundoInicio, hasta, tramos, limitaciones, maxTramos);
      return;
    }

    // Rango sin documentos (ver `vacio` en `RespuestaTramo`): no hay `SetDTE`
    // que entregar, así que no se agrega tramo ni limitación.
    if (respuesta.vacio) return;

    // El reset de `diasPortalCaidoDescarga` ya ocurrió dentro de
    // `descargarTramoSeguro` (sólo si `!excedeTope`, ver ahí el porqué).
    tramos.push({
      fechaDesde: desde,
      fechaHasta: hasta,
      // Conteo por TEXTO, no por nodos: contar de verdad obligaría a parsear el
      // XML entero, que es justamente lo que esta ruta no hace —entrega el
      // documento firmado tal cual—. Un `<DTE` dentro de un comentario o un
      // CDATA inflaría el número; en el `SetDTE` del SII no los hay. Es un dato
      // para dimensionar, no un conteo tributario: quien necesite el número
      // exacto lo saca del XML que ya tiene.
      documentos: (respuesta.xml.match(/<DTE[\s>]/g) ?? []).length,
      xml: respuesta.xml,
    });
  }

  // Espera el ritmo salvo en la primera llamada, y consume un lugar del
  // presupuesto de `maxTramos`. Repite las dos líneas que `acumularTramos` ya
  // hacía inline, para que el tercer nivel —que agrega varias llamadas
  // propias, listados incluidos— las pague igual: el tope protege al portal y
  // no puede haber una llamada que se lo salte.
  //
  // El chequeo de tope (`ctx.descargas >= maxTramos`) sigue viviendo en cada
  // call-site y NO acá: cada uno arma una limitación con un motivo propio
  // (folio único, lista de emisores pendientes, rango envolvente...) que
  // depende de datos que sólo ESE call-site tiene a mano (el folio que se
  // estaba por pedir, el emisor en curso, etc.). Absorber el chequeo acá
  // obligaría a `consumirPresupuesto` a devolver esos datos también, o a
  // que el caller arme la limitación DESPUÉS de enterarse de que no había
  // presupuesto —lo mismo que hace hoy, con un paso extra—.
  //
  // Lo que SÍ se vuelve estructural: si algún call-site nuevo olvidara ese
  // chequeo (violando la invariante documentada en `descargarListaDeGrupos`),
  // esta función revienta en vez de dejar pasar una llamada de más contra el
  // portal — `ctx.descargas` nunca puede llegar a esta línea siendo ya
  // `>= maxTramos`.
  private async consumirPresupuesto(ctx: { descargas: number }, maxTramos: number): Promise<void> {
    if (ctx.descargas >= maxTramos) {
      throw new Error(
        'invariante rota: consumirPresupuesto() llamado con el presupuesto ya agotado '
        + `(descargas=${ctx.descargas}, maxTramos=${maxTramos}) — falta el chequeo previo `
        + 'de ctx.descargas >= maxTramos en el call-site.');
    }
    if (ctx.descargas > 0) await esperar(pausaConfigurada());
    ctx.descargas += 1;
  }

  // El tercer nivel de troceo: se llega acá sólo cuando un DÍA con `tipo_dte`
  // puesto sigue excediendo el tope, o sea que ni la fecha ni el tipo alcanzan
  // para bajar los 20 documentos por descarga del SII. Hace falta un eje MÁS
  // FINO, y ese eje depende de quién es dueño de la numeración:
  //
  //   - `ENV` (emitidos): el folio ordena, porque la empresa es la emisora y
  //     los folios de UN emisor no se repiten dentro de un mismo tipo de
  //     documento.
  //   - `RCP` (recibidos): los folios de distintos emisores SÍ colisionan (cada
  //     uno numera el suyo), así que el eje que sí separa es la CONTRAPARTE.
  //
  // Cada llamada del listado (paginado) y de la descarga cuenta contra
  // `maxTramos` y lleva la misma pausa que las demás — el tope protege al
  // portal, y el tercer nivel no es una excepción.
  private async trocearPorEjeFino(
    ctx: {
      rut: string; dv: string; filtros: FiltrosRespaldoXml; empresaRut: string; descargas: number;
      diasPortalCaidoListado: number; diasPortalCaidoDescarga: number;
    },
    dia: string,
    tramos: TramoRespaldoXml[],
    limitaciones: LimitacionRespaldoXml[],
    maxTramos: number
  ): Promise<void> {
    // Compartido por TODO este día+tipo (los tres call-sites de
    // `descargarListaDeGrupos` de acá abajo, incluidas las sucesivas
    // iteraciones del loop por emisor en RCP): es el contador de
    // `TOPE_FOLIOS_UNICOS_POR_DIA` — ver el comentario de esa constante.
    const contadorFolioUnico = { n: 0 };
    if (ctx.filtros.origen === 'ENV') {
      // El caller ya pidió UN folio exacto (`folioDesde === folioHasta`, o
      // sólo `folioDesde`). El intento que acaba de exceder el tope en
      // `acumularTramos` usó ese MISMO filtro (fecha+tipo+folio único), así
      // que listar el día y volver a pedir exactamente ese folio es repetir
      // dos llamadas cuyo resultado ya se conoce: es un dato roto, no un
      // sub-rango por afinar.
      if (ctx.filtros.folioDesde != null
          && (ctx.filtros.folioHasta ?? ctx.filtros.folioDesde) === ctx.filtros.folioDesde) {
        limitaciones.push(this.limitacionFolioUnico(
          dia, ctx.filtros.folioDesde, ctx.filtros.tipoDte, ctx.filtros.contraparteRut,
          ctx.filtros.razonSocial));
        return;
      }

      const documentos = await this.listarEmitidosDelDia(ctx, dia, limitaciones, maxTramos);
      if (documentos === null) return; // maxTramos se agotó listando; limitación ya cargada.

      // Defensivo: `parseHistorial` resuelve `tipoDte` igual que
      // `parseHistorialRecibidos`, y `DteEmitidoMipyme.tipoDte` existe igual
      // que del lado recibido. Si el CGI de emitidos ignorara `TPO_DOC` (el
      // mismo riesgo no verificado que justifica `RESPALDO_XML_TERCER_NIVEL`),
      // un día con folios de otro tipo se colaría en el agrupado por folio:
      // un tipo 33 (folios 10, 11) más un tipo 61 (folio 5000) agruparía
      // `[10, 11, 5000]` y pediría `FOLIO=10..5000` — un rango 500× más ancho
      // que bisecciona folios de dos tipos que nunca convergen. Filtrar acá
      // convierte ese barrido silencioso en cero folios de este tipo +
      // limitación explícita, igual que "el listado no devolvió ningún folio"
      // de más abajo.
      //
      // `|| d.tipoDte === 0`: sólo se descarta lo que tiene un tipo MAPEADO
      // que no coincide —el único caso donde este filtro protege contra un
      // CGI que ignora `TPO_DOC`—. Lo que `TIPO_DTE_NOMBRES` no supo mapear
      // (una variante de nombre que falta en el mapa, ya pasó en vivo) se
      // DEJA PASAR: descartarlo perdería documentos reales y el diagnóstico
      // de la limitación de "no devolvió ningún folio" apuntaría al portal en
      // vez de al mapa incompleto. Bajar de más ya se acepta en el resto del
      // troceo (ver el comentario sobre folios no contiguos); perder
      // documentos, no.
      const documentosDelTipo = documentos.filter(d => d.tipoDte === ctx.filtros.tipoDte || d.tipoDte === 0);
      const sinMapear = documentos.filter(d => d.tipoDte === 0).length;

      // El listado NO filtra por rango de folio (no lo soporta como filtro de
      // fecha/tipo), así que trae TODOS los folios del día+tipo. Se acota ACÁ
      // al `folioDesde`/`folioHasta` que pidió el llamador original antes de
      // agrupar: sin este paso, un grupo terminaría con extremos fuera del
      // rango pedido y `descargarGrupoConBiseccion` bajaría documentos de más.
      const folios = acotarPorFolio(
        [...new Set(documentosDelTipo.map(d => d.folio))].sort((a, b) => a - b),
        ctx.filtros
      );
      if (folios.length === 0) {
        const rango = ctx.filtros.folioDesde != null
          ? ` dentro del rango de folio pedido (${ctx.filtros.folioDesde}..${ctx.filtros.folioHasta ?? ctx.filtros.folioDesde})`
          : '';
        // El listado y la descarga no cuentan igual (documentado más arriba,
        // en `acumularTramos`): acá es el caso extremo donde la descarga dice
        // que sobran documentos y el listado no encuentra ni un folio del
        // mismo día y tipo (o ninguno dentro del rango de folio pedido). Sin
        // folios no hay por dónde agrupar.
        limitaciones.push({
          fechaDesde: dia, fechaHasta: dia, tipoDte: ctx.filtros.tipoDte,
          folioDesde: ctx.filtros.folioDesde, folioHasta: ctx.filtros.folioHasta,
          // El filtro exacto que hay que repetir incluye la contraparte y la
          // razón social si el llamador las fijó, aunque este camino no las
          // haya usado para nada.
          contraparteRut: ctx.filtros.contraparteRut,
          razonSocial: ctx.filtros.razonSocial,
          // Ni presupuesto ni portal caído: es un desacople de conteo entre
          // el listado y la descarga (documentado más arriba), un dato del
          // SII, no algo que maxTramos o un reintento arreglen.
          causa: 'OTRA',
          motivo:
            `El día ${dia} excede el tope de ${TOPE_DOCUMENTOS_SII} documentos en la descarga `
            + `(tipo ${ctx.filtros.tipoDte}), pero el listado de emitidos no devolvió ningún folio`
            + `${rango} para ese día y tipo. El listado y la descarga no cuentan igual; sin folios `
            + `no se puede trocear más fino.${notaTipoNoMapeado(sinMapear)}`,
        });
        return;
      }
      await this.descargarListaDeGrupos(
        ctx, dia, enGruposDeFolios(folios, TOPE_DOCUMENTOS_SII), {}, tramos, limitaciones, maxTramos, sinMapear,
        contadorFolioUnico);
      return;
    }

    // RCP: la contraparte es el eje. Se agrupan los folios por EMISOR y se
    // pide una descarga por emisor; sólo si un emisor por sí solo sigue
    // excediendo el tope se baja también por folio, igual que del lado ENV.

    // Espejo exacto del atajo de ENV: el caller ya pidió UN folio exacto y el
    // intento que acaba de exceder el tope en `acumularTramos` usó ese MISMO
    // filtro (fecha+tipo+folio, con o sin contraparte). Listar el día y volver
    // a pedir ese folio es repetir llamadas cuyo resultado ya se conoce.
    if (ctx.filtros.folioDesde != null
        && (ctx.filtros.folioHasta ?? ctx.filtros.folioDesde) === ctx.filtros.folioDesde) {
      limitaciones.push(this.limitacionFolioUnico(
        dia, ctx.filtros.folioDesde, ctx.filtros.tipoDte, ctx.filtros.contraparteRut,
        ctx.filtros.razonSocial));
      return;
    }

    const documentos = await this.listarRecibidosDelDia(ctx, dia, limitaciones, maxTramos);
    if (documentos === null) return;

    // Defensivo: `parseHistorialRecibidos` resuelve `tipoDte` con
    // `TIPO_DTE_NOMBRES[nombre] ?? 0`, así que un nombre de tipo desconocido
    // cae en `0`, no en `undefined` — un `d.tipoDte` de otro tipo pasaría
    // sin filtrar. Si el CGI de listado ignorara `TPO_DOC` (el mismo riesgo
    // no verificado que justifica `RESPALDO_XML_TERCER_NIVEL`), documentos
    // de otro tipo se colarían en el agrupado por emisor y la bisección
    // mezclaría folios de dos tipos que nunca convergen al granularse más.
    // Filtrar acá convierte ese barrido silencioso en cero folios de este
    // tipo + limitación explícita, igual que "el listado no devolvió ningún
    // emisor" de más abajo.
    //
    // `|| d.tipoDte === 0`: igual que del lado ENV, sólo se descarta lo que
    // tiene un tipo MAPEADO que no coincide. Lo que `TIPO_DTE_NOMBRES` no supo
    // mapear se deja pasar —descartarlo perdería documentos reales por un
    // nombre de variante que falta en el mapa, y el diagnóstico de "no
    // devolvió ningún emisor" apuntaría al portal en vez de al mapa—.
    const documentosDelTipo = documentos.filter(d => d.tipoDte === ctx.filtros.tipoDte || d.tipoDte === 0);
    const sinMapear = documentos.filter(d => d.tipoDte === 0).length;

    const foliosPorEmisor = new Map<string, number[]>();
    for (const d of documentosDelTipo) {
      const lista = foliosPorEmisor.get(d.emisorRut) ?? [];
      lista.push(d.folio);
      foliosPorEmisor.set(d.emisorRut, lista);
    }
    if (foliosPorEmisor.size === 0) {
      limitaciones.push({
        fechaDesde: dia, fechaHasta: dia, tipoDte: ctx.filtros.tipoDte,
        // Igual que el espejo del lado ENV: si el llamador pidió un rango de
        // folio, va acá también — es parte del filtro exacto que no se pudo
        // trocear más fino.
        folioDesde: ctx.filtros.folioDesde, folioHasta: ctx.filtros.folioHasta,
        // Ídem: el filtro exacto a repetir incluye la contraparte y la razón
        // social si el llamador las fijó, aunque este camino no las haya
        // usado para nada.
        contraparteRut: ctx.filtros.contraparteRut,
        razonSocial: ctx.filtros.razonSocial,
        // Mismo motivo que el espejo ENV: desacople de conteo entre listado
        // y descarga, no presupuesto ni portal caído.
        causa: 'OTRA',
        motivo:
          `El día ${dia} excede el tope de ${TOPE_DOCUMENTOS_SII} documentos en la descarga `
          + `(tipo ${ctx.filtros.tipoDte}), pero el listado de recibidos no devolvió ningún emisor `
          + `para ese día y tipo. El listado y la descarga no cuentan igual; sin emisores no se `
          + `puede trocear más fino.${notaTipoNoMapeado(sinMapear)}`,
      });
      return;
    }

    // Array indexable (no el `Map` directo) para poder listar los emisores
    // PENDIENTES por RUT cuando el presupuesto se agota entre uno y el
    // siguiente — un `for...of` sobre el `Map` no da esa posición.
    const entradas = [...foliosPorEmisor.entries()];
    for (let i = 0; i < entradas.length; i++) {
      const [emisorRut, foliosCrudos] = entradas[i];
      // Dedupe con `Set`, igual que ENV: el listado puede repetir un folio (una
      // fila por página, u otra razón del portal), y sin dedupe la bisección
      // llegaría a `[10],[10]` — dos descargas idénticas y dos limitaciones
      // iguales para el mismo folio. Después se acota al rango de folio que
      // pidió el llamador, por la misma razón que del lado ENV.
      const folios = acotarPorFolio(
        [...new Set(foliosCrudos)].sort((a, b) => a - b),
        ctx.filtros
      );
      // Sin folios de este emisor dentro del rango pedido: no hay nada que
      // bajar de él, y no es un fallo — es justo lo que el filtro de folio
      // pidió. No cuenta contra `maxTramos` porque no se intenta ninguna
      // descarga.
      if (folios.length === 0) continue;

      if (ctx.descargas >= maxTramos) {
        // Se agota el presupuesto entre un emisor y el siguiente: los que
        // quedan sin pedir se registran juntos, no uno por uno — no se
        // intentó ninguna descarga por ellos, así que no hay un folio
        // puntual que reportar. Se nombran los RUT pendientes (los primeros
        // 10, con un resumen si sobran) para que "acotá con contraparte_rut"
        // sea accionable y no una sugerencia a ciegas.
        const pendientes = entradas.slice(i).map(([rut]) => rut);
        const listados = pendientes.slice(0, 10).join(', ');
        const resto = pendientes.length > 10 ? ` y ${pendientes.length - 10} más` : '';
        // "Acotá con contraparte_rut" es un no-op cuando el caller YA la
        // fijó (el listado sólo trajo ESE emisor de entrada, y sin embargo
        // acá sigue habiendo "N emisores pendientes" — improbable en la
        // práctica con un solo RUT filtrado, pero la sugerencia no aplica
        // igual si algún día N > 1 con contraparte fijada).
        const sugerencia = ctx.filtros.contraparteRut != null
          ? 'Pedí este día con un maxTramos más alto.'
          : 'Pedí este día con un maxTramos más alto o acotá con contraparte_rut.';
        limitaciones.push({
          fechaDesde: dia, fechaHasta: dia, tipoDte: ctx.filtros.tipoDte,
          // Igual que `razonSocial` en las otras limitaciones de este mismo
          // día+tipo: si el llamador la fijó, el listado ya vino acotado por
          // ella (vía `RZN_SOC`), así que forma parte del filtro a repetir.
          // Ídem `contraparteRut`: sin este campo, un caller que ya la había
          // fijado la perdía al reintentar — los otros dos caminos de esta
          // misma función (`descargarListaDeGrupos`/`descargarGrupoConBiseccion`)
          // ya usan `overrideBase.contraparteRut ?? ctx.filtros.contraparteRut`
          // por la misma razón.
          razonSocial: ctx.filtros.razonSocial,
          contraparteRut: ctx.filtros.contraparteRut,
          causa: 'PRESUPUESTO_TRAMOS',
          motivo:
            `El respaldo de ${ctx.empresaRut} necesita más de ${maxTramos} tramos para trocear por `
            + `contraparte el ${dia} (tipo ${ctx.filtros.tipoDte}): quedaron ${pendientes.length} `
            + `emisores sin procesar (${listados}${resto}). ${sugerencia}${notaTipoNoMapeado(sinMapear)}`,
        });
        break;
      }
      // Mismo corte que en `acumularTramos`/`descargarGrupoConBiseccion`/
      // `descargarListaDeGrupos` (ver `limitacionPortalCaidoDescarga`): sin
      // este chequeo ACÁ, la descarga plana por emisor podría iterar todos
      // los emisores del día contra un portal caído antes de que
      // `acumularTramos` vuelva a mirar el contador.
      if (ctx.diasPortalCaidoDescarga >= DIAS_PORTAL_CAIDO_PARA_CORTAR) {
        const pendientes = entradas.slice(i).map(([rut]) => rut);
        const listados = pendientes.slice(0, 10).join(', ');
        const resto = pendientes.length > 10 ? ` y ${pendientes.length - 10} más` : '';
        limitaciones.push({
          fechaDesde: dia, fechaHasta: dia, tipoDte: ctx.filtros.tipoDte,
          razonSocial: ctx.filtros.razonSocial,
          contraparteRut: ctx.filtros.contraparteRut,
          causa: 'SII_NO_DISPONIBLE',
          motivo:
            `El portal del SII respondió su página de error genérica en ${ctx.diasPortalCaidoDescarga} `
            + `descargas consecutivas: parece estar caído. Quedaron ${pendientes.length} emisores sin `
            + `procesar del ${dia} (tipo ${ctx.filtros.tipoDte}) (${listados}${resto}); reintentá más `
            + `tarde.${notaTipoNoMapeado(sinMapear)}`,
        });
        break;
      }

      // Dos atajos que se saltan la descarga "plana" del emisor entero
      // porque ya se sabe (o se sospecha con fundamento) que va a exceder:
      //   - El caller YA fijó `contraparteRut`: el listado sólo trae ESE
      //     emisor, así que la plana repetiría fecha+tipo+contraparte
      //     exactos — la misma llamada que acaba de exceder en
      //     `acumularTramos`. Es una llamada condenada, no una sospecha.
      //   - El listado muestra MÁS de `TOPE_DOCUMENTOS_SII` folios para este
      //     emisor: listado y descarga no cuentan igual (documentado en
      //     `acumularTramos`), así que esto es una HEURÍSTICA, no una
      //     certeza, y sólo tiene sentido cuando el listado va POR ENCIMA del
      //     tope. `>`, no `>=`: con EXACTAMENTE el tope (20 folios), la plana
      //     SÍ cabe si los conteos coinciden —el caso más común—, así que
      //     tratarla como condenada de entrada tiraría una llamada segura
      //     (sin combinar folio con tipo_dte, la parte NO verificada del
      //     tercer nivel) a cambio de nada: el camino de grupos hace la MISMA
      //     única llamada de todos modos para un grupo de ≤20 folios. Con
      //     `>`, si la plana falla igual (conteos no coinciden), el `if` de
      //     abajo la manda a agrupar — una llamada de más, el mismo costo que
      //     ya paga hoy cualquier grupo que se biseccione de más.
      if (ctx.filtros.contraparteRut != null || folios.length > TOPE_DOCUMENTOS_SII) {
        await this.descargarListaDeGrupos(
          ctx, dia, enGruposDeFolios(folios, TOPE_DOCUMENTOS_SII), { contraparteRut: emisorRut },
          tramos, limitaciones, maxTramos, sinMapear, contadorFolioUnico);
        continue;
      }

      await this.consumirPresupuesto(ctx, maxTramos);
      // Descarga PLANA del emisor entero (sin agrupar por folio): mismo
      // wrapper que las otras dos superficies de descarga por tramo — ver
      // `descargarTramoSeguro` para el porqué de que sea uno solo.
      const resultado = await this.descargarTramoSeguro(ctx, dia, dia, { contraparteRut: emisorRut });
      if ('error' in resultado) {
        limitaciones.push({
          fechaDesde: dia, fechaHasta: dia, tipoDte: ctx.filtros.tipoDte,
          contraparteRut: emisorRut, razonSocial: ctx.filtros.razonSocial,
          causa: 'SII_NO_DISPONIBLE',
          motivo:
            `El portal del SII no contestó para el emisor ${emisorRut} del ${dia}: `
            + `${resultado.error.message}`,
        });
        continue;
      }
      const respuesta = resultado;
      if (respuesta.excedeTope) {
        // Igual que ENV: el grupo que se intenta primero es de a lo sumo
        // `TOPE_DOCUMENTOS_SII` folios, no el emisor entero — con 45 folios de
        // un mismo emisor, pedir el grupo completo de entrada excede seguro y
        // gasta el presupuesto en una llamada condenada a fallar.
        await this.descargarListaDeGrupos(
          ctx, dia, enGruposDeFolios(folios, TOPE_DOCUMENTOS_SII), { contraparteRut: emisorRut },
          tramos, limitaciones, maxTramos, sinMapear, contadorFolioUnico);
        continue;
      }
      if (respuesta.vacio) continue;
      tramos.push({
        fechaDesde: dia,
        fechaHasta: dia,
        documentos: (respuesta.xml.match(/<DTE[\s>]/g) ?? []).length,
        xml: respuesta.xml,
      });
    }
  }

  // Folios de UN día y tipo, del lado emitido. Pagina el mismo listado que usa
  // `listDteEmitidos` pero SIN volver a seleccionar la empresa (ya está
  // seleccionada por `respaldoXml`) y contando cada página contra `maxTramos`.
  // `null` si el presupuesto se agotó a mitad de la paginación: la limitación
  // ya queda cargada por el llamador de esta función.
  private async listarEmitidosDelDia(
    ctx: {
      filtros: FiltrosRespaldoXml; empresaRut: string; descargas: number;
      diasPortalCaidoListado: number;
    },
    dia: string,
    limitaciones: LimitacionRespaldoXml[],
    maxTramos: number
  ): Promise<DteEmitidoMipyme[] | null> {
    const documentos: DteEmitidoMipyme[] = [];
    let pagina = 1;
    for (;;) {
      if (ctx.descargas >= maxTramos) {
        limitaciones.push({
          fechaDesde: dia, fechaHasta: dia, tipoDte: ctx.filtros.tipoDte,
          razonSocial: ctx.filtros.razonSocial,
          causa: 'PRESUPUESTO_TRAMOS',
          motivo:
            `El listado de folios emitidos del ${dia} (tipo ${ctx.filtros.tipoDte}) necesita más de `
            + `${maxTramos} tramos para leerse completo y quedó a mitad de camino. Pedí este día con `
            + `un maxTramos más alto.`,
        });
        return null;
      }
      if (pagina > TOPE_PAGINAS_LISTADO) {
        // Motivo DISTINTO del de arriba a propósito: acá el presupuesto no se
        // agotó, es el LISTADO el que es demasiado grande para leerse entero
        // dentro de un tope razonable. Subir `maxTramos` no resuelve esto —
        // seguiría leyendo página tras página del mismo día enorme—; lo que
        // sirve es acotar lo que el propio CGI de listado filtra.
        limitaciones.push({
          fechaDesde: dia, fechaHasta: dia, tipoDte: ctx.filtros.tipoDte,
          razonSocial: ctx.filtros.razonSocial,
          // Ni presupuesto (el comentario de arriba ya lo aclara: subir
          // maxTramos no alcanza) ni portal caído. No hay una causa dedicada
          // para "listado demasiado grande" todavía, así que se marca como
          // genérica; el motivo trae la acción específica (acotar por
          // contraparte_rut/razon_social).
          causa: 'OTRA',
          motivo:
            `El listado de folios emitidos del ${dia} (tipo ${ctx.filtros.tipoDte}) tiene más de `
            + `${TOPE_PAGINAS_LISTADO} páginas: es demasiado grande para leerlo entero. Subir `
            + `maxTramos no alcanza acá; acotá con contraparte_rut o razon_social para que el `
            + `propio listado del SII devuelva menos filas.`,
        });
        return null;
      }
      await this.consumirPresupuesto(ctx, maxTramos);
      const html = await this.http.get(HISTORIAL_URL, this.params({
        tipoDte: ctx.filtros.tipoDte,
        fechaDesde: dia,
        fechaHasta: dia,
        // Igual que en `descargarTramo`: el listado tampoco filtra con el DV
        // pegado. Un `contraparteRut` crudo ("con o sin DV" es el contrato
        // público) le da al CGI de listado un valor que no matchea nada, el
        // listado vuelve vacío, y `trocearPorEjeFino` lo lee como "no hay
        // folios de esta contraparte" en vez de ir a buscarlos.
        receptorRut: ctx.filtros.contraparteRut ? soloCuerpoRut(ctx.filtros.contraparteRut) : undefined,
        // Sin esto, `params` mandaba `RZN_SOC: ''` hardcodeado: un pedido con
        // `razon_social` filtraba en el intento inicial (`descargarTramo`) pero
        // NO en este listado, que volvía con los folios de TODAS las
        // contrapartes del día — ensanchando de más el rango envolvente que
        // arma `trocearPorEjeFino`.
        razonSocial: ctx.filtros.razonSocial,
      }, pagina));
      // Dos asserts explícitos y separados: cada uno chequea UNA cosa (ver el
      // comentario de `assertNoPaginaDeErrorDelPortal`), y ninguno esconde al
      // otro detrás de un nombre que sólo anuncia el primero.
      this.assertEmpresaSeleccionada(html);
      // Se captura ACÁ, no en `acumularTramos`: es donde se sabe que el
      // fallo es "este DÍA, este LISTADO" y se puede armar la limitación con
      // esa precisión, siguiendo el mismo patrón que los otros dos
      // `return null` de esta función (tope de tramos, listado demasiado
      // grande). Dejar escapar el error se llevaría puesto el arreglo
      // `tramos` ya acumulado por días anteriores.
      try {
        this.assertNoPaginaDeErrorDelPortal(html);
      } catch (e) {
        if (!(e instanceof PortalSiiNoDisponible)) throw e;
        // Cuenta contra el corte temprano de `DIAS_PORTAL_CAIDO_PARA_CORTAR`
        // (ver esa constante y el chequeo en `acumularTramos`): días
        // CONSECUTIVOS con esta misma página son la señal de que el portal
        // está caído, no de que este día puntual tiene un problema.
        ctx.diasPortalCaidoListado += 1;
        limitaciones.push({
          fechaDesde: dia, fechaHasta: dia, tipoDte: ctx.filtros.tipoDte,
          razonSocial: ctx.filtros.razonSocial,
          // A propósito NO dice "el listado no devolvió ningún folio": ese
          // motivo es para un día genuinamente vacío o mal filtrado. Acá el
          // listado no llegó a contestar — el portal devolvió su propia
          // página de error—, así que el motivo tiene que decir eso y
          // apuntar a reintentar, no a revisar el filtro.
          causa: 'SII_NO_DISPONIBLE',
          motivo:
            `El listado de folios emitidos del ${dia} (tipo ${ctx.filtros.tipoDte}) no se pudo leer: `
            + `${e.message}`,
        });
        return null;
      }
      // Esta PÁGINA SÍ contestó bien: rompe la racha de fallos de LISTADO,
      // pero no toca `diasPortalCaidoDescarga` (son CGI distintos). El reset
      // es por página leída, no por día completo: un día cuya página 1 lee
      // bien y cuya página 2 devuelve la página de error resetea acá antes
      // de que la página 2 incremente, y el contador queda neto en 1 para
      // ese día. No cambia el comportamiento observable del corte (varios
      // días consecutivos que fallen en la misma página igual acumulan hasta
      // `DIAS_PORTAL_CAIDO_PARA_CORTAR`), pero el conteo real es de páginas,
      // no de días.
      ctx.diasPortalCaidoListado = 0;
      documentos.push(...this.parseHistorial(html));
      const totalPaginas = this.parseTotalPaginas(html);
      if (totalPaginas == null || pagina >= totalPaginas) break;
      pagina += 1;
    }
    return documentos;
  }

  // Igual que `listarEmitidosDelDia`, del lado recibido: la contraparte acá es
  // el EMISOR, no el receptor (la empresa misma).
  private async listarRecibidosDelDia(
    ctx: {
      filtros: FiltrosRespaldoXml; empresaRut: string; descargas: number;
      diasPortalCaidoListado: number;
    },
    dia: string,
    limitaciones: LimitacionRespaldoXml[],
    maxTramos: number
  ): Promise<DteRecibidoMipyme[] | null> {
    const documentos: DteRecibidoMipyme[] = [];
    let pagina = 1;
    for (;;) {
      if (ctx.descargas >= maxTramos) {
        limitaciones.push({
          fechaDesde: dia, fechaHasta: dia, tipoDte: ctx.filtros.tipoDte,
          razonSocial: ctx.filtros.razonSocial,
          causa: 'PRESUPUESTO_TRAMOS',
          motivo:
            `El listado de emisores recibidos del ${dia} (tipo ${ctx.filtros.tipoDte}) necesita más `
            + `de ${maxTramos} tramos para leerse completo y quedó a mitad de camino. Pedí este día `
            + `con un maxTramos más alto.`,
        });
        return null;
      }
      if (pagina > TOPE_PAGINAS_LISTADO) {
        // Mismo motivo distinto que del lado ENV: acotar con contraparte_rut
        // o razon_social, no subir maxTramos, que no resuelve un listado
        // demasiado grande.
        limitaciones.push({
          fechaDesde: dia, fechaHasta: dia, tipoDte: ctx.filtros.tipoDte,
          razonSocial: ctx.filtros.razonSocial,
          // Mismo caso que el espejo ENV: sin causa dedicada todavía, se
          // marca genérica y el motivo trae la acción específica.
          causa: 'OTRA',
          motivo:
            `El listado de emisores recibidos del ${dia} (tipo ${ctx.filtros.tipoDte}) tiene más de `
            + `${TOPE_PAGINAS_LISTADO} páginas: es demasiado grande para leerlo entero. Subir `
            + `maxTramos no alcanza acá; acotá con contraparte_rut o razon_social para que el `
            + `propio listado del SII devuelva menos filas.`,
        });
        return null;
      }
      await this.consumirPresupuesto(ctx, maxTramos);
      const html = await this.http.get(HISTORIAL_RECIBIDOS_URL, this.paramsRecibidos({
        tipoDte: ctx.filtros.tipoDte,
        fechaDesde: dia,
        fechaHasta: dia,
        // Mismo motivo que en `listarEmitidosDelDia`: el listado tampoco
        // acepta el RUT con DV pegado.
        emisorRut: ctx.filtros.contraparteRut ? soloCuerpoRut(ctx.filtros.contraparteRut) : undefined,
        // Mismo motivo que en `listarEmitidosDelDia`: sin esto el listado de
        // recibidos pedía una descarga por CADA emisor del día (no sólo los
        // que matchean `razon_social`) — el barrido de llamadas inútiles que
        // el flag del tercer nivel existe para evitar, con el flag prendido.
        razonSocial: ctx.filtros.razonSocial,
      }, pagina));
      // Dos asserts explícitos y separados: cada uno chequea UNA cosa (ver el
      // comentario de `assertNoPaginaDeErrorDelPortal`), y ninguno esconde al
      // otro detrás de un nombre que sólo anuncia el primero.
      this.assertEmpresaSeleccionada(html);
      // Mismo motivo que en `listarEmitidosDelDia`: se captura ACÁ para no
      // perder el arreglo `tramos` de los días anteriores que ya bajaron bien.
      try {
        this.assertNoPaginaDeErrorDelPortal(html);
      } catch (e) {
        if (!(e instanceof PortalSiiNoDisponible)) throw e;
        ctx.diasPortalCaidoListado += 1;
        limitaciones.push({
          fechaDesde: dia, fechaHasta: dia, tipoDte: ctx.filtros.tipoDte,
          razonSocial: ctx.filtros.razonSocial,
          // A propósito NO dice "el listado no devolvió ningún emisor": ese
          // motivo es para un día genuinamente vacío o mal filtrado. Acá el
          // portal ni llegó a contestar el listado.
          causa: 'SII_NO_DISPONIBLE',
          motivo:
            `El listado de emisores recibidos del ${dia} (tipo ${ctx.filtros.tipoDte}) no se pudo `
            + `leer: ${e.message}`,
        });
        return null;
      }
      // Rompe la racha de fallos de LISTADO; no toca `diasPortalCaidoDescarga`.
      ctx.diasPortalCaidoListado = 0;
      documentos.push(...this.parseHistorialRecibidos(html));
      const totalPaginas = this.parseTotalPaginas(html);
      if (totalPaginas == null || pagina >= totalPaginas) break;
      pagina += 1;
    }
    return documentos;
  }

  // Un folio único que por sí solo excede el tope, o que ya se sabe condenado
  // de antemano (ver el atajo de `trocearPorEjeFino` para un `folio_desde`
  // sin rango): es un dato roto, no hay forma de afinar más. Se factoriza acá
  // porque los dos call-sites arman el mismo mensaje.
  private limitacionFolioUnico(
    dia: string, folio: number, tipoDte: number | undefined, contraparteRut: string | undefined,
    razonSocial: string | undefined = undefined, sinMapear: number = 0
  ): LimitacionRespaldoXml {
    const contraparte = contraparteRut ? ` (contraparte ${contraparteRut})` : '';
    return {
      fechaDesde: dia, fechaHasta: dia, tipoDte,
      contraparteRut, razonSocial, folioDesde: folio, folioHasta: folio,
      // Ni presupuesto ni portal caído: es un dato roto (un folio que por sí
      // solo excede el tope), no hay acción de reintento ni de subir
      // maxTramos que lo resuelva.
      causa: 'OTRA',
      motivo:
        `El folio ${folio} del ${dia}${contraparte} excede por sí solo el tope de `
        + `${TOPE_DOCUMENTOS_SII} documentos del SII: es un único folio y el filtro ya no se `
        + `puede afinar más. El listado y la descarga no cuentan igual para este caso puntual.`
        + `${notaTipoNoMapeado(sinMapear)}`,
    };
  }

  // Baja un grupo de folios de a lo sumo `TOPE_DOCUMENTOS_SII` (viene ya
  // acotado por el llamador) con `folioDesde`/`folioHasta` en los extremos del
  // grupo. Si la descarga IGUAL excede el tope —el listado y la descarga no
  // cuentan igual, ver el comentario de `acumularTramos`— se bisecta el grupo
  // por la MITAD DEL ARREGLO (no por valor de folio, que puede tener huecos)
  // hasta llegar a un solo folio. Un folio único que por sí solo excede el
  // tope es un dato roto: no hay forma de afinar más, y queda como limitación
  // con el folio exacto.
  // El mismo motivo con el que `descargarGrupoConBiseccion` colapsa los hermanos
  // que quedan sin intentar dentro de UNA bisección, factorizado para que
  // `descargarListaDeGrupos` arme la MISMA limitación cuando lo que colapsa
  // es una lista entera de grupos (ver ahí el motivo del colapso).
  private limitacionPresupuestoFolios(
    ctx: { filtros: FiltrosRespaldoXml; empresaRut: string },
    dia: string,
    folioDesde: number,
    folioHasta: number,
    contraparteRut: string | undefined,
    maxTramos: number,
    sinMapear: number = 0
  ): LimitacionRespaldoXml {
    const contraparte = contraparteRut ? ` (contraparte ${contraparteRut})` : '';
    return {
      fechaDesde: dia, fechaHasta: dia, tipoDte: ctx.filtros.tipoDte,
      // `ctx.filtros.razonSocial` directo (no un parámetro propio, como
      // `contraparteRut`): a diferencia de la contraparte, la razón social no
      // tiene un `overrideBase` por grupo — el filtro es siempre el del
      // llamador original.
      contraparteRut, razonSocial: ctx.filtros.razonSocial, folioDesde, folioHasta,
      causa: 'PRESUPUESTO_TRAMOS',
      // `folioDesde`/`folioHasta` acá son el ENVOLVENTE (`Math.min`/`Math.max`)
      // de los folios PENDIENTES, no necesariamente contiguo: con huecos entre
      // grupos (p.ej. folios 100..101 y 900..901 pendientes), el rango sale
      // 100..901 aunque los folios de en medio ya se hayan bajado o sean de
      // otro tipo. Repetir este rango es seguro —vuelve a traer documentos ya
      // guardados o ajenos, nunca los pierde— pero baja de más; no es "el
      // filtro exacto" que prometen otras limitaciones de este mismo tipo.
      motivo:
        `El respaldo de ${ctx.empresaRut} necesita más de ${maxTramos} tramos para bajar los `
        + `folios ${folioDesde}..${folioHasta} del ${dia}${contraparte} (rango envolvente de los `
        + `folios pendientes, puede incluir folios ya bajados o de otro tipo). Pedí un maxTramos `
        + `más alto o acotá el rango de folios. Si lo que agota el presupuesto es la DISPERSIÓN de `
        + `la numeración (folios muy separados entre sí) y no la cantidad de documentos, subir `
        + `maxTramos puede no alcanzar ni con el techo absoluto: ahí lo que corresponde es acotar `
        + `el rango de folios pedido.${notaTipoNoMapeado(sinMapear)}`,
    };
  }

  // Se arma cuando `TOPE_FOLIOS_UNICOS_POR_DIA` limitaciones de folio único
  // ya se acumularon para este día+eje (ver el comentario de la constante):
  // colapsa TODO lo que falta —el folio que se estaba por reportar más lo que
  // seguía pendiente en la bisección— en una sola, con el mismo criterio de
  // rango ENVOLVENTE que `limitacionPresupuestoFolios`. El motivo es DISTINTO
  // del de esa función a propósito: acá no se agotó `maxTramos`, se agotó el
  // presupuesto de limitaciones individuales, y subir `maxTramos` no cambia
  // nada si el problema real es que el CGI ignora el filtro de folio.
  private limitacionDemasiadosFoliosUnicos(
    ctx: { filtros: FiltrosRespaldoXml; empresaRut: string },
    dia: string,
    folioDesde: number,
    folioHasta: number,
    contraparteRut: string | undefined,
    sinMapear: number = 0
  ): LimitacionRespaldoXml {
    const contraparte = contraparteRut ? ` (contraparte ${contraparteRut})` : '';
    return {
      fechaDesde: dia, fechaHasta: dia, tipoDte: ctx.filtros.tipoDte,
      contraparteRut, razonSocial: ctx.filtros.razonSocial, folioDesde, folioHasta,
      // NO 'PRESUPUESTO_TRAMOS': el comentario de arriba de esta función ya
      // lo dice — acá no se agotó `maxTramos`, y subirlo no cambia nada si el
      // CGI está ignorando el filtro de folio. Marcarlo como presupuesto
      // induciría al consumidor a la acción que NO arregla esto.
      causa: 'OTRA',
      motivo:
        `El respaldo de ${ctx.empresaRut} acumuló más de ${TOPE_FOLIOS_UNICOS_POR_DIA} folios `
        + `que exceden por sí solos el tope del ${dia}${contraparte}: se corta acá para no seguir `
        + `intentando descargas condenadas. Los folios ${folioDesde}..${folioHasta} (rango `
        + `envolvente de los pendientes, puede incluir folios ya bajados o de otro tipo) quedaron `
        + `sin bajar. Si esto se repite, revisá si el SII está respetando el filtro de folio antes `
        + `de seguir con RESPALDO_XML_TERCER_NIVEL prendido.${notaTipoNoMapeado(sinMapear)}`,
    };
  }

  // Mismo corte que `DIAS_PORTAL_CAIDO_PARA_CORTAR` en `acumularTramos`, pero
  // para la descarga por folio del tercer nivel: sin este chequeo ACÁ, el
  // contador se incrementa (en el catch de `descargarGrupoConBiseccion`) pero
  // nadie lo mira una vez que la recursión entró al tercer nivel de un día,
  // porque `acumularTramos` no vuelve a correr hasta que el día completo
  // termine. Con un día de cientos de folios y el portal caído, eso es
  // cientos de llamadas consecutivas contra un portal que no contesta — la
  // rama donde MÁS llamadas se hacen, y la que el corte más necesita cubrir.
  private limitacionPortalCaidoDescarga(
    ctx: { filtros: FiltrosRespaldoXml },
    dia: string,
    folioDesde: number,
    folioHasta: number,
    contraparteRut: string | undefined,
    dias: number,
    sinMapear: number = 0
  ): LimitacionRespaldoXml {
    const contraparte = contraparteRut ? ` (contraparte ${contraparteRut})` : '';
    return {
      fechaDesde: dia, fechaHasta: dia, tipoDte: ctx.filtros.tipoDte,
      contraparteRut, razonSocial: ctx.filtros.razonSocial, folioDesde, folioHasta,
      // NO 'PRESUPUESTO_TRAMOS': esto es el portal caído, un fallo
      // TRANSITORIO. Subir `maxTramos` contra un portal caído es el barrido
      // de llamadas que ritmoSii.ts documenta como la causa del bloqueo —
      // marcarlo como presupuesto induciría exactamente esa acción dañina.
      causa: 'SII_NO_DISPONIBLE',
      motivo:
        `El portal del SII respondió su página de error genérica en ${dias} descargas de folio `
        + `consecutivas del ${dia}${contraparte}: parece estar caído, no ser un problema puntual de `
        + `este grupo. Los folios ${folioDesde}..${folioHasta} (rango envolvente de los pendientes, `
        + `puede incluir folios ya bajados o de otro tipo) quedaron sin bajar; reintentá más `
        + `tarde.${notaTipoNoMapeado(sinMapear)}`,
    };
  }

  // Aplica el chequeo de `maxTramos` ENTRE grupos hermanos (no sólo dentro de
  // la bisección de uno, que ya resuelve `descargarGrupoConBiseccion` con su
  // pila): sin esto, con el presupuesto agotado a mitad de una lista de
  // grupos, cada grupo restante entraba igual a `descargarGrupoConBiseccion`, veía
  // el presupuesto agotado y empujaba SU PROPIA limitación — por ejemplo
  // `21..40` y después `41..45` en vez de una sola `21..45`. Se colapsan acá,
  // ANTES de entrar a cada grupo.
  //
  // Invariante que hay que mantener si se agrega algún path nuevo acá o en
  // `descargarGrupoConBiseccion`: NINGÚN llamado a `descargarTramo` puede
  // saltarse `consumirPresupuesto` antes. Hoy se cumple porque tanto la
  // plana por emisor (en `trocearPorEjeFino`) como cada listado (paginado)
  // pasan por `consumirPresupuesto` o por el chequeo de `ctx.descargas` de
  // acá arriba — es la pausa que protege al portal contra el bloqueo por
  // patrón de uso, y no puede haber una llamada que se la salte. Ya no queda
  // sólo en este comentario: `consumirPresupuesto` revienta si algún path
  // nuevo la llama con el presupuesto ya agotado, en vez de dejarlo pasar.
  private async descargarListaDeGrupos(
    ctx: {
      rut: string; dv: string; filtros: FiltrosRespaldoXml; empresaRut: string; descargas: number;
      diasPortalCaidoDescarga: number;
    },
    dia: string,
    grupos: number[][],
    overrideBase: { contraparteRut?: string },
    tramos: TramoRespaldoXml[],
    limitaciones: LimitacionRespaldoXml[],
    maxTramos: number,
    sinMapear: number = 0,
    contadorFolioUnico: { n: number } = { n: 0 }
  ): Promise<void> {
    for (let i = 0; i < grupos.length; i++) {
      if (ctx.descargas >= maxTramos) {
        const restantes = grupos.slice(i).flat();
        // `?? ctx.filtros.contraparteRut`: del lado ENV `overrideBase` es
        // `{}` aunque el caller haya fijado `contraparte_rut` — ese filtro
        // vive en `ctx.filtros`, no en el override (que ahí sólo lleva
        // folios). Sin el fallback, la limitación sale sin el
        // `contraparte_rut` que hace falta para repetir el pedido exacto.
        limitaciones.push(this.limitacionPresupuestoFolios(
          ctx, dia, Math.min(...restantes), Math.max(...restantes),
          overrideBase.contraparteRut ?? ctx.filtros.contraparteRut, maxTramos, sinMapear));
        return;
      }
      // Mismo corte que en `acumularTramos` (ver `limitacionPortalCaidoDescarga`):
      // sin este chequeo ACÁ, entre un grupo y el siguiente nadie mira el
      // contador que `descargarGrupoConBiseccion` viene incrementando.
      if (ctx.diasPortalCaidoDescarga >= DIAS_PORTAL_CAIDO_PARA_CORTAR) {
        const restantes = grupos.slice(i).flat();
        limitaciones.push(this.limitacionPortalCaidoDescarga(
          ctx, dia, Math.min(...restantes), Math.max(...restantes),
          overrideBase.contraparteRut ?? ctx.filtros.contraparteRut, ctx.diasPortalCaidoDescarga, sinMapear));
        return;
      }
      // Mismo criterio que el chequeo de `maxTramos` de arriba, pero para el
      // OTRO presupuesto que puede agotarse primero: el de limitaciones de
      // folio único (ver `TOPE_FOLIOS_UNICOS_POR_DIA`). Si ya se llegó al
      // tope DENTRO de un grupo anterior, ni vale la pena intentar los grupos
      // que quedan —cada uno terminaría en el mismo destino—, así que se
      // colapsan acá los que faltan sin gastar más llamadas.
      if (contadorFolioUnico.n >= TOPE_FOLIOS_UNICOS_POR_DIA) {
        const restantes = grupos.slice(i).flat();
        limitaciones.push(this.limitacionDemasiadosFoliosUnicos(
          ctx, dia, Math.min(...restantes), Math.max(...restantes),
          overrideBase.contraparteRut ?? ctx.filtros.contraparteRut, sinMapear));
        return;
      }
      await this.descargarGrupoConBiseccion(
        ctx, dia, grupos[i], overrideBase, tramos, limitaciones, maxTramos, sinMapear, contadorFolioUnico);
    }
  }

  private async descargarGrupoConBiseccion(
    ctx: {
      rut: string; dv: string; filtros: FiltrosRespaldoXml; empresaRut: string; descargas: number;
      diasPortalCaidoDescarga: number;
    },
    dia: string,
    folios: number[],
    overrideBase: { contraparteRut?: string },
    tramos: TramoRespaldoXml[],
    limitaciones: LimitacionRespaldoXml[],
    maxTramos: number,
    sinMapear: number = 0,
    contadorFolioUnico: { n: number } = { n: 0 }
  ): Promise<void> {
    // Iterativo con una PILA (no recursión) para poder COLAPSAR los grupos
    // hermanos que quedan sin intentar cuando se agota `maxTramos` a mitad de
    // la bisección: sin esto, cada hoja pendiente empujaba su propia
    // limitación (hasta ~10 del mismo motivo, con folios distintos) en vez de
    // una sola que cubra el rango combinado. Se apila DERECHA y después
    // IZQUIERDA para que la izquierda salga primero al hacer `pop()` — el
    // mismo orden que tenía la recursión original (`await izquierda();
    // await derecha();`), así que el orden de las descargas no cambia.
    const pendientes: number[][] = [folios];

    while (pendientes.length > 0) {
      if (ctx.descargas >= maxTramos) {
        const restantes = pendientes.flat();
        // Mismo fallback que en `descargarListaDeGrupos`: del lado ENV
        // `overrideBase` no lleva `contraparte_rut` aunque el caller lo haya
        // fijado (vive en `ctx.filtros`).
        limitaciones.push(this.limitacionPresupuestoFolios(
          ctx, dia, Math.min(...restantes), Math.max(...restantes),
          overrideBase.contraparteRut ?? ctx.filtros.contraparteRut, maxTramos, sinMapear));
        return;
      }
      // Mismo tope de folios-único que en `descargarListaDeGrupos`, chequeado
      // ACÁ TAMBIÉN porque una sola bisección (sin pasar por esa función,
      // p.ej. un grupo único de ENV) puede por sí sola acumular más de
      // `TOPE_FOLIOS_UNICOS_POR_DIA` hojas de folio único.
      if (contadorFolioUnico.n >= TOPE_FOLIOS_UNICOS_POR_DIA) {
        const restantes = pendientes.flat();
        limitaciones.push(this.limitacionDemasiadosFoliosUnicos(
          ctx, dia, Math.min(...restantes), Math.max(...restantes),
          overrideBase.contraparteRut ?? ctx.filtros.contraparteRut, sinMapear));
        return;
      }
      // El catch de más abajo incrementa `ctx.diasPortalCaidoDescarga`, pero
      // sin este chequeo nadie lo mira acá dentro: el único lugar que lo
      // comparaba contra `DIAS_PORTAL_CAIDO_PARA_CORTAR` era la entrada de
      // `acumularTramos`, y esta pila no vuelve a pasar por ahí hasta agotar
      // TODOS los folios pendientes del día. Con un día de cientos de folios y
      // el portal caído, eso es cientos de llamadas consecutivas contra un
      // portal que no contesta: exactamente lo que el corte existe para evitar.
      if (ctx.diasPortalCaidoDescarga >= DIAS_PORTAL_CAIDO_PARA_CORTAR) {
        const restantes = pendientes.flat();
        limitaciones.push(this.limitacionPortalCaidoDescarga(
          ctx, dia, Math.min(...restantes), Math.max(...restantes),
          overrideBase.contraparteRut ?? ctx.filtros.contraparteRut, ctx.diasPortalCaidoDescarga, sinMapear));
        return;
      }

      const grupo = pendientes.pop()!;
      const folioDesde = grupo[0];
      const folioHasta = grupo[grupo.length - 1];

      await this.consumirPresupuesto(ctx, maxTramos);
      // Mismo wrapper que las otras dos superficies de descarga por tramo —
      // ver `descargarTramoSeguro`.
      const resultado = await this.descargarTramoSeguro(ctx, dia, dia, { ...overrideBase, folioDesde, folioHasta });
      if ('error' in resultado) {
        // Mismo campo (folioDesde/folioHasta) que `limitacionPresupuestoFolios`
        // pero motivo propio: acá no se agotó el presupuesto, el portal no
        // contestó para este rango de folios puntual.
        limitaciones.push({
          fechaDesde: dia, fechaHasta: dia, tipoDte: ctx.filtros.tipoDte,
          contraparteRut: overrideBase.contraparteRut ?? ctx.filtros.contraparteRut,
          razonSocial: ctx.filtros.razonSocial,
          folioDesde, folioHasta,
          causa: 'SII_NO_DISPONIBLE',
          motivo:
            `El portal del SII no contestó para los folios ${folioDesde}..${folioHasta} del ${dia}: `
            + `${resultado.error.message}`,
        });
        continue;
      }
      const respuesta = resultado;
      if (respuesta.excedeTope) {
        if (grupo.length === 1) {
          limitaciones.push(this.limitacionFolioUnico(
            dia, folioDesde, ctx.filtros.tipoDte, overrideBase.contraparteRut ?? ctx.filtros.contraparteRut,
            ctx.filtros.razonSocial, sinMapear));
          contadorFolioUnico.n += 1;
          continue;
        }
        const mitad = Math.floor(grupo.length / 2);
        pendientes.push(grupo.slice(mitad));      // derecha: se procesa DESPUÉS
        pendientes.push(grupo.slice(0, mitad));   // izquierda: queda en el tope de la pila
        continue;
      }
      // El reset de `diasPortalCaidoDescarga` ya ocurrió dentro de
      // `descargarTramoSeguro` (sólo si `!excedeTope`).

      // `grupo` es una LISTA DISCRETA de folios (los extremos pedidos como
      // rango son sólo el filtro más económico en llamadas: pedir folio por
      // folio multiplicaría las llamadas contra un portal que bloquea por
      // NÚMERO de llamadas, no por contenido de una llamada). Con huecos de
      // folio, el rango completo puede traer documentos vecinos del mismo
      // día y tipo que el listado no mostró —anulados que igual respondió el
      // CGI, u otra razón—, pero son documentos REALES de esta empresa: no
      // hay over-conteo posible porque `enGrupos` parte una lista ORDENADA en
      // rangos disjuntos por construcción, así que ningún documento cae en
      // dos grupos. Se guardan tal cual: el XML firmado NO se reescribe para
      // sacarlos —el `SetDTE` lleva `Caratula` y `Signature` propios del
      // envío completo, y un documento se identifica por `IdDoc><Folio>`, no
      // por el primer `<Folio>` del bloque (una nota de crédito trae otro en
      // `<Referencia>`)— así que sería fácil corromper el respaldo por
      // intentar acotarlo. Respaldar de más no rompe nada; reescribir un XML
      // tributario firmado sí. Ver también la nota en docs/integracion-api.md.
      if (respuesta.vacio) continue;
      tramos.push({
        fechaDesde: dia,
        fechaHasta: dia,
        documentos: (respuesta.xml.match(/<DTE[\s>]/g) ?? []).length,
        xml: respuesta.xml,
      });
    }
  }

  // ÚNICO punto por el que puede pasar una descarga de tramo: cuatro rondas
  // seguidas de review encontraron la MISMA clase de bug —un call-site nuevo
  // de `descargarTramo` sin su propio try/catch, que se lleva puestos los
  // tramos hermanos ya bajados cuando el portal devuelve su página de
  // error— cada vez en una superficie distinta (la descarga principal, la
  // descarga por folio del tercer nivel, la descarga plana por emisor). Ya
  // no alcanza con parchear una por una: este wrapper hace el catch y el
  // conteo de `diasPortalCaidoDescarga` una sola vez, así que agregar un
  // call-site nuevo que se olvide de la protección deja de ser posible por
  // descuido — el único camino hacia `descargarTramo` es a través de acá.
  // `descargarTramo` en sí queda privado y SIN otro llamador en el archivo;
  // un test en `mipymeRespaldoXml.test.ts` (`grep`-eando el código fuente)
  // verifica que siga siendo así, para que la invariante no dependa sólo de
  // este comentario si alguien agrega un call-site nuevo sin pasar por acá.
  //
  // El caller decide qué hacer con el resultado —seguir bisectando o armar
  // SU PROPIA limitación— porque cada superficie conoce datos que este
  // método no tiene (el folio, la contraparte, el emisor); centralizar eso
  // acá obligaría a este wrapper a conocer la forma de cinco limitaciones
  // distintas. Se devuelve el error atrapado, no un `null` genérico, para
  // que el caller arme su mensaje con `error.message` sin tener que volver a
  // capturar nada.
  private async descargarTramoSeguro(
    ctx: { rut: string; dv: string; filtros: FiltrosRespaldoXml; diasPortalCaidoDescarga: number },
    desde: string,
    hasta: string,
    overrides?: Partial<Pick<FiltrosRespaldoXml, 'folioDesde' | 'folioHasta' | 'contraparteRut'>>
  ): Promise<RespuestaTramo | { error: PortalSiiNoDisponible }> {
    let respuesta: RespuestaTramo;
    try {
      respuesta = await this.descargarTramo(ctx, desde, hasta, overrides);
    } catch (e) {
      // Se re-lanza cualquier OTRA cosa (el propio "no es un SetDTE" de
      // `descargarTramo`, un bug real, lo que sea): un catch ancho acá
      // convertiría un error nuestro en una limitación silenciosa, que es
      // justo la clase de fallo que este PR entero existe para sacar a la
      // luz. Sólo `PortalSiiNoDisponible` tiene un diagnóstico conocido y
      // reintentable que vale la pena cargar como limitación en vez de
      // hacer explotar la corrida entera.
      if (!(e instanceof PortalSiiNoDisponible)) throw e;
      ctx.diasPortalCaidoDescarga += 1;
      return { error: e };
    }
    // El reset va DESPUÉS del chequeo de `excedeTope`, no antes: un rango (o
    // grupo de folios) intermedio que excede el tope es sólo una parada de
    // la bisección, no una confirmación de que el día en curso está sano.
    // Verificado en vivo: con un split parejo, cada nodo intermedio que
    // exceda el tope resetearía la racha de fallos ANTES de que las hojas
    // lleguen a acumular `DIAS_PORTAL_CAIDO_PARA_CORTAR` seguidos, dejando
    // el corte CIEGO para siempre en un rango ancho con el portal realmente
    // caído. Sólo una descarga que trae contenido real es evidencia de que
    // el portal está respondiendo.
    if (!respuesta.excedeTope) ctx.diasPortalCaidoDescarga = 0;
    return respuesta;
  }

  private async descargarTramo(
    ctx: { rut: string; dv: string; filtros: FiltrosRespaldoXml },
    desde: string,
    hasta: string,
    // El tercer nivel de troceo pide el MISMO día con un folio o una
    // contraparte más finos que los filtros originales del caller (que pueden
    // no traer ninguno de los dos). No se muta `ctx.filtros` — cada grupo de
    // folios necesita su propio recorte y los hermanos no tienen por qué
    // compartirlo.
    overrides?: Partial<Pick<FiltrosRespaldoXml, 'folioDesde' | 'folioHasta' | 'contraparteRut'>>
  ): Promise<RespuestaTramo> {
    const f: FiltrosRespaldoXml = overrides ? { ...ctx.filtros, ...overrides } : ctx.filtros;
    const comunes = {
      RUT_EMP: ctx.rut,
      DV_EMP: ctx.dv,
      // El portal quiere la contraparte SIN dígito verificador, igual que
      // `RUT_EMP`/`DV_EMP` van separados. Un RUT con guión acá no filtra: el CGI
      // no encuentra coincidencias y devuelve un respaldo vacío, que se lee
      // exactamente igual que "este período no tuvo documentos".
      RUT_RECP: f.contraparteRut ? soloCuerpoRut(f.contraparteRut) : '',
      FOLIO: f.folioDesde != null ? String(f.folioDesde) : '',
      RZN_SOC: f.razonSocial ?? '',
      FEC_DESDE: desde,
      FEC_HASTA: hasta,
      TPO_DOC: f.tipoDte != null ? String(f.tipoDte) : '',
      ESTADO: '',
      ORDEN: '',
    };
    // Si se pidió `folioDesde` sin `folioHasta`, se repite el mismo valor para
    // que el rango sea ese folio exacto y no "de ahí en adelante": el CGI lee un
    // `FOLIOHASTA` vacío como sin límite superior.
    const folioHasta = f.folioHasta ?? f.folioDesde;

    // `lista_documentos.cgi` fija la búsqueda del lado del servidor. Sin este
    // POST, `download.cgi` no tiene contexto y devuelve una página de error.
    // `latin1` en las dos llamadas: `RZN_SOC` es texto libre y estos CGI leen
    // ISO-8859-1. Con UTF-8, "Muñoz" viaja como `Mu%C3%B1oz`, el portal lo lee
    // como `MuÃ±oz` y devuelve cero documentos — el respaldo vacío que se
    // confunde con "este período no tuvo documentos". Las razones sociales
    // chilenas con ñ y tildes son la norma, no el borde.
    const listado = await this.http.postForm(LISTA_DOCUMENTOS_URL, {
      ...comunes, TPO_ARCHIVO: 'dte', ORIGEN: f.origen, NUM_PAG: '1',
      // `FOLIOHASTA` va también acá y no sólo en la descarga: este POST fija el
      // contexto de búsqueda del lado del servidor, y sin el extremo superior la
      // búsqueda queda "de ese folio en adelante" aunque la descarga después lo
      // recorte. Que las dos llamadas pidan lo mismo es lo que evita depender de
      // cuál de las dos manda.
      FOLIOHASTA: folioHasta != null ? String(folioHasta) : '',
    }, { charset: 'latin1' });

    // FUERA DE ALCANCE: un tramo que supere el tope de respuesta del transporte
    // (MAX_RESPUESTA_BYTES en http.ts) falla duro y NO se bisecta — la partición
    // sólo reacciona al tope de 20 documentos del SII, que es un conteo, no un
    // tamaño. Haría falta que 20 DTE sumaran varios MiB de detalle; los tramos
    // reales medidos van por 130 KB. Si alguna vez aparece, el síntoma es un
    // error de transporte y el arreglo es bisecar también ante ese error.
    const { contenido, contentType } = await this.http.getBinario(DOWNLOAD_URL, {
      ...comunes, ORIGEN: f.origen, DOWNLOAD: 'XML',
      FOLIOHASTA: folioHasta != null ? String(folioHasta) : '',
    }, { charset: 'latin1' });

    // El XML viene declarado ISO-8859-1 y así se decodifica. Pasarlo por UTF-8
    // rompería las razones sociales con acentos, que son la mayoría, y el daño
    // es silencioso: el string sigue siendo un string.
    //
    // Se mira igual lo que DECLARA el servidor, en el Content-Type o en el
    // prólogo del propio XML: si el SII algún día sirve UTF-8, forzar latin1
    // rompería los acentos con el mismo silencio, sólo que al revés. Latin1
    // queda de default porque es lo que responde hoy, verificado.
    const prologo = contenido.subarray(0, 200).toString('latin1');
    const declarado = (
      /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ??
      /encoding=["']([\w-]+)["']/i.exec(prologo)?.[1] ?? ''
    ).toLowerCase();
    const texto = /^utf-?8$/.test(declarado)
      ? contenido.toString('utf-8')
      : contenido.toString('latin1');

    // El corte por volumen llega como PÁGINA, no como error HTTP: el CGI
    // responde 200 con HTML. Reconocerlo es lo que permite trocear en vez de
    // fallar.
    //
    // PERO la misma página sale cuando el filtro no trae NINGÚN documento:
    // verificado en vivo (2026-11-23) con una empresa recién inscrita en
    // Facturación Gratuita, sin historial en el portal. El listado informaba
    // `cant_reg value="0"` y "No hay resultados", y `download.cgi` contestó
    // igual "demasiados Documentos electrónicos(mas de 20)", con código
    // `02.35.209.-1.946.23`. Leído literal, el troceo bisecta hasta el día sin
    // converger nunca y devuelve un `LIMITE_CONOCIDO` falso — permanente para
    // el consumidor, sobre un período que simplemente está vacío.
    //
    // Se exigen las DOS señales para llamarlo vacío: el listado en cero Y esta
    // página. El listado solo no alcanza —un respaldo vacío es indistinguible
    // de "el período no tuvo documentos", así que no se declara por una única
    // fuente— y si la descarga trae un `SetDTE` a pesar del cero, manda el XML
    // (más abajo). Un listado sin `cant_reg` legible (`null`) NO cuenta como
    // cero: queda el comportamiento de siempre.
    if (/demasiados Documentos electr/i.test(texto)) {
      if (cantidadRegistrosListado(listado) === 0) return { xml: '', excedeTope: false, vacio: true };
      return { xml: '', excedeTope: true };
    }

    // La página de error genérica del portal (ver `assertNoPaginaDeErrorDelPortal`)
    // puede salir acá también, en vez del SetDTE: mismo síntoma que en el
    // historial, mismo tipo. Va ANTES del Error genérico de más abajo para que
    // ese caso puntual salga como `SII_NO_DISPONIBLE` y no como `ERROR` mudo.
    // Texto COMPLETO, no un slice: el título vive en el `<head>` y el aviso
    // al final del `<body>`, envueltos en el layout del portal — un slice que
    // corte entre los dos deja pasar la página sin detectarla.
    this.assertNoPaginaDeErrorDelPortal(texto);

    // Cualquier OTRA respuesta que no sea un SetDTE (y que no matcheó la
    // página de error de arriba) SÍ queda como Error genérico —o sea `ERROR`,
    // "reintentá"— y no como LimitacionConocida: verificado en vivo que es
    // TRANSITORIO. El mismo rango ancho respondió esta página una vez y el
    // XML completo al reintentarlo un minuto después, sin cambiar nada.
    if (!/<SetDTE/i.test(texto)) {
      const codigoSii = texto.slice(0, 4096).match(/CODIGO:\s*([\d.\-]+)/)?.[1];
      throw new Error(
        `El portal mipyme no devolvió un SetDTE para ${desde}..${hasta} `
        + `(Content-Type: ${contentType || 'sin declarar'})`
        + `${codigoSii ? `, código del SII ${codigoSii}` : ''}.`);
    }
    return { xml: texto, excedeTope: false };
  }

  // Parte [desde, hasta] en dos mitades contiguas: devuelve el fin de la primera
  // y el inicio de la segunda. Se opera en UTC a propósito — con fechas locales,
  // un cambio de horario de verano corre un día y el respaldo pierde o repite
  // documentos sin que nadie lo note.
  private partirRango(desde: string, hasta: string): [string, string] {
    const inicio = Date.parse(`${desde}T00:00:00Z`);
    const fin = Date.parse(`${hasta}T00:00:00Z`);
    // Se redondea HACIA ABAJO para que la primera mitad nunca quede vacía
    // cuando el rango son dos días.
    const medio = inicio + Math.floor((fin - inicio) / (2 * DIA_MS)) * DIA_MS;
    return [aIsoUtc(medio), aIsoUtc(medio + DIA_MS)];
  }

  private partirRut(rut: string): [string, string] {
    const [cuerpo, dv] = rut.split('-');
    if (!cuerpo || !dv) {
      throw new Error(`El RUT de la empresa tiene que venir con guión y dígito verificador; se recibió "${rut}".`);
    }
    return [cuerpo.replace(/\./g, ''), dv];
  }

  /**
   * Borradores de DTE de la empresa.
   *
   * Selecciona la empresa igual que las demás consultas, aunque el servicio viva
   * en otra aplicación. Una versión anterior no lo hacía, con el argumento de
   * que esa aplicación resuelve la empresa por su cuenta —tiene su propio
   * `rutEmpresa`—, pero lo que resuelve es la empresa ACTIVA de la sesión del
   * portal, que es la que dejó la última consulta. O sea que sin seleccionar,
   * esto devuelve los borradores de una empresa que depende de qué se llamó
   * antes: para un RUT que opera cinco, el resultado es arbitrario y nadie se
   * entera, porque un listado de otra empresa se lee perfectamente bien.
   */
  async listBorradores(empresaRut?: string): Promise<BorradorMipyme[]> {
    this.session.assertPuedeEntregarCookieJar();

    return this.session.conEmpresaExclusiva(async () => {
      const empresas = this.parseEmpresas(await this.http.get(SEL_EMPRESA_URL));
      const resuelta = this.resolverEmpresa(empresas, empresaRut);
      await this.http.postForm(SEL_EMPRESA_URL, { RUT_EMP: resuelta });
      return this.pedirBorradores();
    });
  }

  private async pedirBorradores(): Promise<BorradorMipyme[]> {
    const crudo = await this.http.get(BORRADORES_LISTADO_URL);

    let resp: unknown;
    try {
      resp = JSON.parse(crudo);
    } catch {
      // La misma página de error genérica del portal puede salir acá en vez
      // del JSON esperado: mismo síntoma que en el historial, mismo tipo. Va
      // ANTES del mensaje de "no devolvió JSON" de abajo —que hasta acá
      // apuntaba a "sesión caída", un diagnóstico equivocado para este caso
      // puntual— para que un integrador vea `SII_NO_DISPONIBLE` y no tenga
      // que adivinar si hay que reautenticar.
      this.assertNoPaginaDeErrorDelPortal(crudo);
      // El servidor de aplicaciones responde HTML en sus otros errores (404,
      // 500, la página de login). Sin este mensaje, el fallo llegaría como un
      // "Unexpected token <" que no dice nada de lo que pasó.
      throw new Error(
        'La aplicación de borradores del SII no devolvió JSON. Puede ser la sesión '
        + `caída o un cambio del servicio. Respuesta: ${crudo.slice(0, 200)}`);
    }

    const lista = this.datosDeSdi(resp);
    return lista.map(b => ({
      // `ehdr_CODIGO` es el identificador del borrador y `ptdc_CODIGO` el del
      // tipo de documento: los nombres salen de los logs del propio bundle.
      codigo: String(b.ehdr_CODIGO ?? ''),
      tipoDte: b.ptdc_CODIGO !== undefined && b.ptdc_CODIGO !== null
        ? Number(b.ptdc_CODIGO) : null,
      // El resto se publica entero y sin renombrar. Un borrador tiene decenas de
      // campos (`EFXP_*`) que dependen del tipo de documento, y elegir cuáles
      // exponer sería adivinar qué necesita el consumidor.
      campos: b,
    }));
  }

  // La respuesta SDI envuelve los datos y no siempre igual. Se acepta el arreglo
  // directo o dentro de `data`, y CUALQUIER otra forma es un error explícito:
  // devolver [] haría que "el SII contestó otra cosa" y "no hay borradores" se
  // lean idénticos.
  private datosDeSdi(resp: any): Record<string, unknown>[] {
    const datos = Array.isArray(resp) ? resp
      : Array.isArray(resp?.data) ? resp.data
        : Array.isArray(resp?.data?.data) ? resp.data.data : null;

    if (datos === null) {
      const respCode = resp?.metaData?.respCode ?? resp?.respCode;
      const msg = resp?.metaData?.msgError ?? resp?.msgError;
      throw new Error(
        'La aplicación de borradores del SII no devolvió una lista'
        + `${respCode !== undefined ? ` (respCode ${respCode})` : ''}`
        + `${msg ? `: ${String(msg).slice(0, 120)}` : '.'}`);
    }
    return datos;
  }

  // Emisión. `confirmar` es lo único que separa leer de emitir:
  //
  //   confirmar=false → llega hasta la previsualización y devuelve el documento
  //                     armado por el SII. NO emite. Es el default.
  //   confirmar=true  → firma, y eso es un acto tributario real e irreversible
  //                     que notifica al receptor.
  //
  // Los dos pasos van dentro de la MISMA sección crítica a propósito. La
  // empresa activa es estado del servidor: si la previsualización y la firma
  // fueran dos llamadas separadas, otra consulta podría cambiar de empresa en
  // el medio y la firma emitiría desde un contribuyente distinto del que se
  // previsualizó, sin ningún error visible. Por eso tampoco se expone un
  // `firmar(campos)` público: el estado que hace válido a ese `campos` sólo
  // existe adentro de esta sección.
  async emitirDte(params: EmitirDteParams, confirmar = false): Promise<PrevisualizacionDte | DteEmitido> {
    if (!TIPOS_SOPORTADOS.includes(params.tipoDte as (typeof TIPOS_SOPORTADOS)[number])) {
      throw new Error(
        `El tipo de documento ${params.tipoDte} no está soportado: sólo se relevó el formulario ` +
        `de ${TIPOS_SOPORTADOS.join(', ')}. El portal ofrece más tipos (52 guía, 46 factura de ` +
        `compra, 43 liquidación, 110 exportación), pero emitirlos exigiría adivinar sus campos.`
      );
    }
    this.session.assertPuedeEntregarCookieJar();
    // Emitir de verdad exige certificado: la clave tributaria autentica pero no
    // firma, y la firma electrónica avanzada sale del certificado.
    //
    // Este chequeo es imprescindible desde que `assertPuedeEntregarCookieJar`
    // dejó de exigir certificado (ahora la clave también produce el jar). Sin
    // él, una sesión con clave llegaba hasta el POST de firma del portal — y
    // emitir un DTE es un acto tributario irreversible, así que el fallo tiene
    // que ocurrir ANTES de tocar la red, no a mitad del intento.
    //
    // Sólo cuando se va a firmar: la previsualización (`confirmar=false`) no
    // firma nada y funciona bien con clave.
    if (confirmar) this.session.assertPuedeFirmar();

    return this.session.conEmpresaExclusiva(() => this.prepararYEmitir(params, confirmar));
  }

  /**
   * Guarda un DTE como BORRADOR (no lo emite: no es un acto tributario, es
   * reversible). Con `confirmar=false` (default) SIMULA: prepara los campos pero
   * NO postea al CGI de grabado, y devuelve el resumen de lo que se guardaría.
   * Con `confirmar=true` graba el borrador (`mipeGrabaBorrador.cgi`). Si viene
   * `borradorId` (EHDR_CODIGO), edita ese borrador en vez de crear uno nuevo.
   *
   * NO exige certificado: un borrador no se firma. Alcanza la sesión.
   */
  async guardarBorrador(params: EmitirDteParams, confirmar = false, borradorId?: string): Promise<BorradorGuardado> {
    if (!TIPOS_SOPORTADOS.includes(params.tipoDte as (typeof TIPOS_SOPORTADOS)[number])) {
      throw new Error(
        `El tipo de documento ${params.tipoDte} no está soportado para borrador: sólo se relevó el `
        + `formulario de ${TIPOS_SOPORTADOS.join(', ')}.`);
    }
    this.session.assertPuedeEntregarCookieJar();
    return this.session.conEmpresaExclusiva(() => this.prepararYGuardarBorrador(params, confirmar, borradorId));
  }

  // Sel empresa + form + emisor + validación + campos. Lo comparten la emisión y
  // el guardado de borrador: es el mismo formulario del portal, así que un
  // borrador se arma con exactamente los campos que se emitirían.
  private async prepararCampos(params: EmitirDteParams): Promise<{
    empresaRut: string; emisor: EmisorFormulario; totales: TotalesDte; campos: Record<string, string>;
  }> {
    const empresas = this.parseEmpresas(await this.http.get(SEL_EMPRESA_URL));
    const empresaRut = this.resolverEmpresa(empresas, params.empresaRut);
    await this.http.postForm(SEL_EMPRESA_URL, { RUT_EMP: empresaRut });

    const query: Record<string, string> = { PTDC_CODIGO: String(params.tipoDte) };
    // La nota de crédito "en blanco" es la que sirve para cualquier
    // referencia; sin la plantilla, el CGI devuelve el formulario de factura.
    if (params.tipoDte === 61) query.TIPO_PLANTILLA = 'NC_BLANCO';

    const formHtml = await this.http.get(FORM_EMISION_URL, query);
    this.assertEmpresaSeleccionada(formHtml);
    const emisor = parseEmisorDesdeFormulario(formHtml);

    const totales = calcularTotales(params.lineas);
    this.validarEmision(params, emisor, totales);
    return { empresaRut, emisor, totales, campos: this.armarCamposEmision(params, emisor, totales) };
  }

  private async prepararYGuardarBorrador(
    params: EmitirDteParams, confirmar: boolean, borradorId?: string
  ): Promise<BorradorGuardado> {
    // La preparación (sel empresa, form, validación) es PRE-POST: no grabó nada,
    // así que cualquier error acá es seguro de liberar en la red anti-doble-click.
    const prep = await (async () => {
      try { return await this.prepararCampos(params); }
      catch (e) { throw marcarSeguro(e); }
    })();
    const { empresaRut, emisor, totales, campos } = prep;
    const resumen: ResumenDte = {
      tipoDte: params.tipoDte, emisorRut: empresaRut, emisorRazonSocial: emisor.razonSocial,
      receptorRut: `${params.receptor.rut}-${params.receptor.dv}`, receptorRazonSocial: params.receptor.razonSocial,
      fechaEmision: campos.EFXP_FCH_EMIS ?? '', neto: totales.neto, iva: totales.iva, total: totales.total,
    };

    if (!confirmar) {
      // El dry-run valida CONTRA EL PORTAL, no sólo localmente: postea al preview
      // (ES_BORR=FALSE, que NO graba) igual que la previsualización de emitir, y
      // detecta un rechazo del SII antes de prometer que el grabado saldría. Sin
      // esto, un dry-run "ok" podía terminar en un confirmar:true rechazado.
      const previewHtml = await this.http.postForm(PREVIEW_URL, campos, { charset: 'latin1' });
      this.assertPrevisualizacionValida(previewHtml);
      return { guardado: false, resumen, borradorId: borradorId ?? null };
    }

    // Grabado real: el mismo form, con ES_BORR='TRUE' y el id del borrador a
    // editar (vacío = nuevo). Va a mipeGrabaBorrador.cgi, no al preview.
    const camposBorrador = { ...campos, ES_BORR: 'TRUE', EHDR_CODIGO: borradorId ?? '' };
    const html = await this.http.postForm(GRABA_BORRADOR_URL, camposBorrador, { charset: 'latin1' });
    // La página de éxito trae este texto (relevado de un grabado real). El SII
    // NO devuelve el id del borrador en esta respuesta, así que el éxito se
    // detecta por el mensaje, no por la presencia de un EHDR_CODIGO (que ante un
    // rechazo al EDITAR volvería igual y daría un falso positivo). Ante un
    // rechazo el CGI devuelve el formulario, sin este texto.
    if (!GRABADO_OK.test(html)) {
      // Sin el mensaje de éxito hay dos casos, y sólo uno es seguro de liberar:
      //  - RECHAZO determinístico: el CGI devuelve el formulario de emisión (con
      //    ES_BORR/VIEW_EFXP). No grabó nada → marcar seguro para reintentar.
      //  - AMBIGUO: ni éxito ni el form de vuelta (una variante de mensaje no
      //    cubierta, un HTML inesperado). El grabado PUDO salir, así que NO se
      //    marca: la reserva se mantiene y no se arriesga un segundo borrador.
      const volvioElForm = /name=["']?ES_BORR["']?|VIEW_EFXP|mipeDisplayPreView/i.test(html);
      if (volvioElForm) {
        throw marcarSeguro(new EscrituraRechazadaPorSii(
          'El SII rechazó el guardado del borrador (devolvió el formulario). '
          + 'Revisá los datos del documento; NO se guardó.'));
      }
      throw new EscrituraRechazadaPorSii(
        'Respuesta inesperada del SII al guardar el borrador: no trae ni la confirmación de '
        + 'éxito ni el formulario de rechazo. Pudo haberse grabado o no; verificá con list-borradores.');
    }
    // El id sólo se conoce cuando se EDITÓ (el que entró); en un borrador nuevo
    // el SII no lo devuelve acá y hay que buscarlo con list-borradores.
    return { guardado: true, resumen, borradorId: borradorId ?? null };
  }

  // El cuerpo de la emisión, YA dentro de la sección crítica. Vive aparte para
  // que `verificarFirma` pueda encadenar la previsualización y la firma sin
  // soltar el candado en el medio: la empresa activa es estado del servidor, y
  // soltarlo dejaría que otra consulta la cambiara entre un paso y el
  // siguiente.
  private async prepararYEmitir(
    params: EmitirDteParams,
    confirmar: boolean
  ): Promise<PrevisualizacionDte | DteEmitido> {
    const { empresaRut, emisor, totales, campos } = await this.prepararCampos(params);
    const previewHtml = await this.http.postForm(PREVIEW_URL, campos, { charset: 'latin1' });
    // El CGI no responde con un error cuando el documento no le sirve:
    // devuelve el formulario de vuelta. Sin este chequeo, un rechazo se lee
    // como una previsualización correcta y el paso siguiente firma vacío.
    this.assertPrevisualizacionValida(previewHtml);

    const camposFirma = parseCamposFormulario(previewHtml, 'PreViewDTE');
    const resumen: ResumenDte = {
      tipoDte: params.tipoDte,
      emisorRut: empresaRut,
      emisorRazonSocial: emisor.razonSocial,
      receptorRut: `${params.receptor.rut}-${params.receptor.dv}`,
      receptorRazonSocial: params.receptor.razonSocial,
      // Del documento normalizado por el SII, no de lo que mandamos: si el
      // portal ajustó algo, el resumen tiene que mostrar lo que se va a
      // firmar.
      fechaEmision: camposFirma.EFXP_FCH_EMIS ?? '',
      neto: parseInt(camposFirma.EFXP_MNT_NETO ?? '0', 10),
      iva: parseInt(camposFirma.EFXP_IVA ?? '0', 10),
      total: parseInt(camposFirma.EFXP_MNT_TOTAL ?? '0', 10),
    };

    if (!confirmar) return { emitido: false, resumen, campos: camposFirma };

    // A partir de acá se emite. Tres pasos: el portal arma el XML, el SII lo
    // firma con el certificado centralizado, y el último POST lo envía.
    const firmaHtml = await this.http.postForm(FIRMA_URL, camposFirma, { charset: 'latin1' });
    const folio = await this.firmarYEnviar(firmaHtml);
    return { emitido: true, folio, resumen };
  }

  // Los tres pasos finales, los que efectivamente emiten. Se hace en un método
  // aparte para que el camino sin `confirmar` no pueda entrar acá por descuido.
  private async firmarYEnviar(firmaHtml: string): Promise<number> {
    const { campos, firmado, folio } = await this.firmar(firmaHtml);
    if (!firmado.ok) {
      throw new Error(
        `El SII no firmó el documento. Respondió: ${firmado.detalle}. ` +
        'Suele ser la clave del certificado (SII_CERT_CLAVE_SII). NO se emitió nada.'
      );
    }

    const envio = await this.http.postForm(
      SEND_XML_URL,
      { ...campos, txtSignText: firmado.xml },
      { charset: 'latin1' }
    );

    this.assertEnvioAceptado(envio);
    // Se devuelve el folio PROPUESTO (el de la página de firma), no el asignado:
    // la respuesta de mipeSendXML.cgi no está relevada, así que no se puede leer
    // el folio real de ahí. La tool marca esta salvedad y manda a verificar
    // contra el historial. No afirmar el folio con certeza evita repetir el
    // falso positivo del "folio 21". Cuando se releve el envío, leer el folio de
    // `envio` en vez de reusar el propuesto.
    return folio;
  }

  // Todo el camino hasta la firma, sin enviar. Lo comparten la emisión y
  // `verificarFirma`: si fueran dos implementaciones, la verificación podría dar
  // verde sobre un camino distinto del que emite, que es peor que no tenerla.
  private async firmar(firmaHtml: string): Promise<{
    campos: Record<string, string>;
    folio: number;
    certId: string;
    firmado: { ok: boolean; xml: string; detalle: string };
  }> {
    const campos = parseCamposFormulario(firmaHtml, 'frmSign');
    const xml = campos.txtPlainText;
    const folio = campos.EFXP_FOLIO;
    if (!xml || !folio) {
      throw new Error(
        'El portal no devolvió el XML del documento ni su folio en la página de firma. ' +
        'NO se emitió nada.'
      );
    }

    // La clave se exige ANTES de consultar el certificado: sin ella no se puede
    // firmar, y preguntar primero evita una consulta a la red para terminar
    // fallando igual.
    const clave = this.claveCertificado();
    // El certificado es de la PERSONA autenticada, no de la empresa emisora: es
    // quien firma. Por eso sale de la identidad de la sesión y no de empresaRut.
    const { rut, dv } = this.session.identidad();
    const certId = await this.certificadoCentralizado(rut, dv);

    // El SII firma el XML con el certificado que el contribuyente le tiene
    // cargado. La clave sale del entorno, nunca de los parámetros de la tool.
    const respuesta = await this.http.postForm(
      FIRMA_DIGITAL_URL,
      { nombre: certId, dato: xml, rut, dv, clave, ...NODO_FIRMA_DTE },
      { charset: 'latin1' }
    );

    // El endpoint devuelve el XML firmado; cualquier otra cosa es un rechazo, y
    // enviarla igual mandaría basura al SII como documento tributario.
    const ok = /<Signature|<DTE/i.test(respuesta);
    return {
      campos,
      folio: parseInt(folio, 10),
      certId,
      firmado: { ok, xml: respuesta, detalle: respuesta.slice(0, 200) },
    };
  }

  // Comprueba que la configuración de firma sirve —que hay certificado
  // centralizado y que SII_CERT_CLAVE_SII es la clave correcta— SIN emitir.
  //
  // Se puede porque `postFirmaDigital.cgi` firma pero no emite: el que emite es
  // el POST siguiente, `mipeSendXML.cgi`, al que esta función no llega nunca.
  // Sin esto, la única manera de saber si la clave es la correcta sería emitir
  // un documento tributario real, que es justo lo que no se puede hacer para
  // probar.
  //
  // Arma un documento de verdad porque el SII firma ese XML y no uno cualquiera;
  // el documento queda sin emitir y su folio sin tomar (el SII lo asigna al
  // firmar y enviar, no antes).
  //
  // No lanza cuando la firma falla: devuelve el detalle. Quien verifica una
  // configuración quiere el motivo, no una excepción.
  async verificarFirma(params: EmitirDteParams): Promise<{
    firmaValida: boolean;
    certId?: string;
    detalle: string;
  }> {
    this.session.assertPuedeEntregarCookieJar();
    // Firma un XML de verdad contra el SII (no emite, pero firma), así que exige
    // certificado por el mismo motivo que `emitirDte`: la clave tributaria
    // autentica y no firma. Antes alcanzaba el guard del cookie jar porque ése
    // exigía certificado; ahora que la clave también lo produce, hay que pedirlo
    // acá explícitamente.
    this.session.assertPuedeFirmar();

    return this.session.conEmpresaExclusiva(async () => {
      const previa = await this.prepararYEmitir(params, false);
      if (previa.emitido) {
        // Defensa contra un futuro cambio de `prepararYEmitir`: acá jamás debe
        // venir un documento emitido.
        throw new Error('verificarFirma recibió un documento emitido; abortando por seguridad.');
      }

      const firmaHtml = await this.http.postForm(FIRMA_URL, previa.campos, { charset: 'latin1' });
      const { certId, firmado } = await this.firmar(firmaHtml);
      return {
        firmaValida: firmado.ok,
        certId,
        detalle: firmado.ok
          ? 'El SII firmó el documento de prueba: la clave y el certificado son correctos. ' +
            'No se emitió nada.'
          : `El SII no firmó: ${firmado.detalle}`,
      };
    });
  }

  private claveCertificado(): string {
    const clave = this.session.claveCertificadoSii();
    if (!clave) {
      throw new Error(
        'Falta SII_CERT_CLAVE_SII: la clave del certificado digital que el contribuyente ' +
        'tiene cargado EN EL SII, con la que el SII firma el documento. No se usa ' +
        'SII_CERT_PASSWORD en su lugar aunque esté configurada: ese es el certificado local, ' +
        'que puede ser otro archivo o el mismo cargado con otra clave. Si son la misma clave, ' +
        'configurá igual esta variable.'
      );
    }
    return clave;
  }

  private async certificadoCentralizado(rut: string, dv: string): Promise<string> {
    const respuesta = await this.http.get(CERT_DIGITAL_URL, { rut, dv });
    let certs: Array<{ nombre?: string }> = [];
    try {
      certs = JSON.parse(respuesta);
    } catch {
      throw new Error(
        `No se pudo consultar el certificado digital centralizado; el SII respondió ` +
        `${respuesta.slice(0, 120)}. NO se emitió nada.`
      );
    }
    const certId = certs?.[0]?.nombre;
    if (!certId) {
      throw new Error(
        'Este RUT no tiene un certificado digital cargado en el SII (certificado ' +
        'centralizado), que es lo que permite firmar los DTE del portal desde acá. ' +
        'La otra modalidad del portal firma con un plug-in del navegador y no se puede ' +
        'replicar por HTTP. NO se emitió nada.'
      );
    }
    return certId;
  }

  // El criterio de éxito del envío está fijado con lo que el portal responde
  // cuando rechaza, que es lo mismo que en los otros pasos: una página con un
  // alert(). Se prefiere fallar ante lo desconocido antes que dar por emitido un
  // documento que no lo está — la lección del folio 21.
  private assertEnvioAceptado(html: string): void {
    const alerta = /alert\s*\(\s*'((?:[^'\\]|\\.)*)'\s*\)/i.exec(html)?.[1];
    if (alerta) {
      throw new Error(
        `El SII rechazó el envío del documento: ${decodificarEntidades(alerta.replace(/\\n/g, ' ').trim())}.`
      );
    }
    if (/name=["']frmSign["']/i.test(html)) {
      throw new Error(
        'El portal volvió a pedir la firma, así que el documento NO se emitió. ' +
        'Revisá la clave del certificado antes de reintentar.'
      );
    }
  }

  // Reproduce las validaciones del `validaFacEx()` del portal ANTES de postear.
  // No es redundante: un POST inválido no falla, devuelve el formulario de
  // vuelta, así que sin esto el error aparecería como "no se pudo previsualizar"
  // sin decir qué campo faltaba.
  private validarEmision(params: EmitirDteParams, emisor: EmisorFormulario, totales: TotalesDte): void {
    const faltan: string[] = [];
    const exigir = (valor: string | undefined, glosa: string) => {
      if (!valor || valor.trim().length === 0) faltan.push(glosa);
    };

    exigir(emisor.razonSocial, 'Razón Social del contribuyente emisor');
    exigir(emisor.giro, 'Giro del contribuyente emisor');
    exigir(emisor.acteco, 'Código de Actividad Económica del emisor');
    exigir(emisor.direccion, 'Dirección del contribuyente emisor');
    exigir(emisor.comuna, 'Comuna del contribuyente emisor');
    exigir(params.ciudadEmisor ?? emisor.ciudad ?? emisor.comuna, 'Ciudad del contribuyente emisor');

    exigir(params.receptor.razonSocial, 'Razón Social del contribuyente receptor');
    exigir(params.receptor.giro, 'Giro del contribuyente receptor');
    exigir(params.receptor.direccion, 'Dirección del contribuyente receptor');
    exigir(params.receptor.comuna, 'Comuna del contribuyente receptor');
    exigir(params.receptor.ciudad, 'Ciudad del contribuyente receptor');
    if (!rutEsValido(params.receptor.rut, params.receptor.dv)) {
      faltan.push(`RUT receptor inválido (${params.receptor.rut}-${params.receptor.dv})`);
    }

    if (params.lineas.length === 0) faltan.push('Al menos una línea de detalle');
    params.lineas.forEach((linea, i) => {
      exigir(linea.nombre, `Nombre del ítem ${i + 1} del detalle`);
      if (linea.nombre && linea.nombre.length > 25) {
        faltan.push(`El nombre del ítem ${i + 1} supera los 25 caracteres que acepta el portal`);
      }
      if (!(linea.cantidad >= 1)) faltan.push(`Cantidad del ítem ${i + 1} debe ser mayor a 0`);
      if (!(linea.precioUnitario >= 0)) faltan.push(`Precio del ítem ${i + 1} debe ser mayor o igual a 0`);
    });

    if (totales.total < 1) faltan.push('El total del documento debe ser mayor a 0');
    // El caso que hace fallar una prueba de $1: IVA = round(neto * 0,19), así
    // que con neto 1 o 2 el IVA da 0 y el portal rechaza. Se explica acá en vez
    // de dejar que el CGI devuelva el formulario sin decir por qué.
    if (params.tipoDte === 33 && totales.iva < 1) {
      faltan.push(
        `El IVA debe ser mayor a 0 y con un neto de ${totales.neto} da 0 ` +
        `(IVA = redondeo del 19% del neto). El neto mínimo emisible en una factura afecta es 3.`
      );
    }

    if (params.tipoDte === 61) {
      const ref = params.referencias?.[0];
      // Una nota de crédito sin referencia no dice qué documento corrige: el
      // portal la exige y el SII la necesita para cruzarla.
      if (!ref) {
        faltan.push('Una nota de crédito exige al menos una referencia al documento que corrige');
      } else {
        if (!(ref.folio > 0)) faltan.push('El folio de la referencia debe ser numérico y mayor a 0');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(ref.fecha)) faltan.push('La fecha de la referencia debe ser AAAA-MM-DD');
        if (!ref.codigo) faltan.push('El código de la referencia (1 anula, 2 corrige texto, 3 corrige montos)');
      }
    }

    if (faltan.length > 0) {
      throw new Error(
        `El portal mipyme rechazaría este documento. Falta o está mal: ${faltan.join('; ')}.`
      );
    }
  }

  // El POST reproduce lo que manda el navegador: 53 campos para una factura de
  // una línea, medido serializando el formulario real. Los checkbox sin marcar
  // NO viajan (por eso no aparecen acá), y los valores del emisor se reenvían
  // tal como el portal los entregó.
  private armarCamposEmision(
    params: EmitirDteParams,
    emisor: EmisorFormulario,
    totales: TotalesDte
  ): Record<string, string> {
    const campos: Record<string, string> = {
      esCRED_EC: 'FALSE',
      esFACT_TUR: 'FALSE',
      PTDC_CODIGO: String(params.tipoDte),
      CANT_DET: String(params.lineas.length),
      EFXP_CDG_SII_SUCUR: emisor.codigoSucursal,
      ES_BORR: 'FALSE',
      EHDR_CODIGO: '',
      EFXP_FCH_EMIS: params.fechaEmision ?? emisor.fechaEmision,
      EFXP_RZN_SOC: emisor.razonSocial,
      EFXP_DIR_ORIGEN_DEFUALT: '',
      EFXP_DIR_ORIGEN: emisor.direccion,
      EFXP_CMNA_ORIGEN: emisor.comuna,
      EFXP_CIUDAD_ORIGEN: params.ciudadEmisor ?? emisor.ciudad ?? emisor.comuna,
      // "Del Giro" en los dos: es el default del portal y el caso normal.
      EFXP_TIPOVENTA_SELECT: '1',
      EFXP_EMAIL_EMISOR: emisor.email,
      EFXP_FONO_EMISOR: '',
      EFXP_GIRO_EMIS: emisor.giro,
      EFXP_ACTECO: emisor.acteco,
      EFXP_ACTECO_SELECT: emisor.acteco,
      EFXP_RUT_RECEP: params.receptor.rut,
      EFXP_DV_RECEP: params.receptor.dv,
      EFXP_RZN_SOC_RECEP: params.receptor.razonSocial,
      EFXP_TIPOCOMPRA_SELECT: '1',
      EFXP_DIR_RECEP_DEFUALT: '',
      EFXP_DIR_RECEP: params.receptor.direccion,
      EFXP_CMNA_RECEP: params.receptor.comuna,
      EFXP_CIUDAD_RECEP: params.receptor.ciudad,
      EFXP_GIRO_RECEP_DEFUALT: '',
      EFXP_GIRO_RECEP: params.receptor.giro,
      EFXP_CONTACTO: '',
      EFXP_RUT_SOLICITA: '',
      EFXP_DV_SOLICITA: '',
      EFXP_RUT_TRANSPORTE: '',
      EFXP_DV_TRANSPORTE: '',
      EFXP_PATENTE: '',
      EFXP_RUT_CHOFER: '',
      EFXP_DV_CHOFER: '',
      EFXP_NOMBRE_CHOFER: '',
      EFXP_FMA_PAGO: String(params.formaPago ?? 2),
      EFXP_SUBTOTAL: String(totales.neto),
      EFXP_PCT_DESC: '0',
      EFXP_MNT_DESC: '0',
      IVA_TEMP: '',
      MNT_NETO_TEMP: '',
      EFXP_MNT_NETO: String(totales.neto),
      EFXP_TASA_IVA: '19',
      EFXP_IVA: String(totales.iva),
      EFXP_MNT_TOTAL: String(totales.total),
    };

    // Las líneas van numeradas con dos dígitos desde 01.
    params.lineas.forEach((linea, i) => {
      const n = String(i + 1).padStart(2, '0');
      campos[`EFXP_NMB_${n}`] = linea.nombre;
      campos[`EFXP_QTY_${n}`] = String(linea.cantidad);
      campos[`EFXP_UNMD_${n}`] = linea.unidad ?? '';
      campos[`EFXP_PRC_${n}`] = String(linea.precioUnitario);
      campos[`EFXP_PCTD_${n}`] = '';
      campos[`EFXP_SUBT_${n}`] = String(totales.subtotales[i]);
    });

    // El bloque de referencias sólo viaja si hay referencias, y entonces con su
    // checkbox marcado: sin REF_SI_NO el CGI ignora los campos.
    if (params.referencias && params.referencias.length > 0) {
      campos.REF_SI_NO = 'SiChecked';
      params.referencias.slice(0, 3).forEach((ref, i) => {
        const n = String(i + 1).padStart(3, '0');
        campos[`EFXP_TPO_DOC_REF_${n}`] = String(ref.tipoDoc);
        campos[`EFXP_FOLIO_REF_${n}`] = String(ref.folio);
        campos[`EFXP_FCH_REF_${n}`] = ref.fecha;
        campos[`EFXP_RAZON_REF_${n}`] = ref.razon ?? '';
        campos[`EFXP_IND_GLOBAL_${n}`] = '';
        if (ref.codigo) campos[`EFXP_CODIGO_REF_${n}`] = String(ref.codigo);
      });
    }

    return campos;
  }

  // El CGI responde 200 aunque rechace el documento, así que el código de
  // respuesta no distingue nada. La marca es de qué página se trata.
  //
  // Cuando rechaza, devuelve una página <TITLE>Redireccionando</TITLE> cuyo
  // único contenido útil es un `alert('Debe ingresar el campo : X')` seguido de
  // un `history.go(-1)`. O sea: **el motivo del rechazo viaja dentro del
  // JavaScript**, y quedarse con el título reporta "devolvió Redireccionando",
  // que no dice nada. Se extrae el alert.
  private assertPrevisualizacionValida(html: string): void {
    if (/name=["']PreViewDTE["']/i.test(html)) return;

    const alerta = /alert\s*\(\s*'((?:[^'\\]|\\.)*)'\s*\)/i.exec(html)?.[1];
    const motivo = alerta
      ? decodificarEntidades(alerta.replace(/\\n/g, ' ').trim())
      : `devolvió "${decodificarEntidades(/<title>([^<]*)<\/title>/i.exec(html)?.[1] ?? 'una página desconocida')}"`;

    throw new Error(
      `El portal mipyme rechazó el documento: ${motivo}. NO se emitió nada.`
    );
  }

  // Con una sola empresa no hay ambigüedad y se resuelve sola, que es el
  // comportamiento que tenía el camino de navegador. Con varias hay que elegir:
  // el error da las dos salidas (parámetro o variable de entorno) y la lista, del
  // mismo modo que SessionManager.selectEmpresa — son las empresas del propio
  // contribuyente autenticado, las mismas que devuelve sii_mipyme_list_empresas.
  private resolverEmpresa(empresas: Empresa[], pedida?: string): string {
    if (pedida) {
      if (!empresas.some(e => e.rut === pedida)) {
        // El problema es QUIÉN autentica, no `pedida` ni la clave — ver el
        // comentario de EmpresaNoAutorizada en erroresConsulta.ts. La acción de
        // fondo es la misma en los dos subcasos (autenticar con la credencial
        // de alguien que sí tenga `pedida` en su selector, o pedir el permiso
        // en el portal); lo único que cambia es el diagnóstico.
        const accion =
          `No lo arregla reintentar: hace falta autenticar con la credencial de alguien que sí ` +
          `tenga ${pedida} habilitada en su selector del portal mipyme, o pedir ese permiso ahí.`;
        if (empresas.length === 0) {
          // Este `if` es defensivo: hoy `parseEmpresas` ya rechaza el combo
          // vacío antes de llegar acá (ver `SelectorEmpresasVacio` en
          // parseEmpresas), así que este camino no debería ejecutarse en
          // producción. Se cubre igual para que `resolverEmpresa` sea correcto
          // por sí sola si algún día la llama alguien con una lista vacía sin
          // pasar por `parseEmpresas`.
          throw new SelectorEmpresasVacio(
            `El RUT autenticado no tiene ninguna empresa en su selector del portal mipyme, así ` +
            `que no puede leer los documentos de ${pedida}. El selector de empresas es un permiso ` +
            `a nivel de PERSONA, no de la empresa pedida. ${accion}`
          );
        }
        throw new EmpresaNoAutorizada(
          `El RUT autenticado no tiene a ${pedida} entre las empresas de su selector del portal ` +
          `mipyme (trae ${empresas.length} ${empresas.length === 1 ? 'empresa distinta' : 'empresas distintas'}). ` +
          `${accion}`
        );
      }
      return pedida;
    }
    if (empresas.length === 1) return empresas[0].rut;
    throw new Error(
      `Este RUT opera ${empresas.length} empresas en el portal mipyme: pasá empresa_rut en la ` +
      `llamada o configura SII_EMPRESA_RUT, con uno de: ${empresas.map(e => e.rut).join(', ')}`
    );
  }

  private params(filtros: FiltrosDteEmitidos, pagina: number): Record<string, string> {
    return {
      RUT_RECP: filtros.receptorRut ?? '',
      FOLIO: filtros.folio ? String(filtros.folio) : '',
      RZN_SOC: filtros.razonSocial ?? '',
      FEC_DESDE: filtros.fechaDesde ? this.aFechaSii(filtros.fechaDesde) : '',
      FEC_HASTA: filtros.fechaHasta ? this.aFechaSii(filtros.fechaHasta) : '',
      TPO_DOC: filtros.tipoDte ? String(filtros.tipoDte) : '',
      ESTADO: '',
      ORDEN: '',
      NUM_PAG: String(pagina),
    };
  }

  // Los nombres de los parámetros salen de la URL que arma el propio portal:
  // `RUT_EMI` acá contra `RUT_RECP` en emitidos. El resto coincide.
  private paramsRecibidos(filtros: FiltrosDteRecibidos, pagina: number): Record<string, string> {
    return {
      RUT_EMI: filtros.emisorRut ?? '',
      FOLIO: filtros.folio ? String(filtros.folio) : '',
      RZN_SOC: filtros.razonSocial ?? '',
      FEC_DESDE: filtros.fechaDesde ? this.aFechaSii(filtros.fechaDesde) : '',
      FEC_HASTA: filtros.fechaHasta ? this.aFechaSii(filtros.fechaHasta) : '',
      TPO_DOC: filtros.tipoDte ? String(filtros.tipoDte) : '',
      ESTADO: '',
      ORDEN: '',
      NUM_PAG: String(pagina),
    };
  }

  private aFechaSii(iso: string): string {
    const [y, m, d] = iso.split('-');
    return `${d}/${m}/${y}`;
  }

  // El CGI responde 200 con un alert() de JavaScript cuando falta el paso de
  // selección de empresa. Es un fallo reconocible y hay que reportarlo como tal:
  // dejarlo pasar devolvería cero documentos, que se lee como "esta empresa no
  // emitió nada" en un período que puede tener cientos.
  private assertEmpresaSeleccionada(html: string): void {
    if (/no ha seleccionado una Empresa/i.test(html)) {
      const codigo = html.match(/CODIGO:\s*([\d.\-]+)/)?.[1] ?? 'sin código';
      throw new Error(
        `El portal mipyme respondió que no ha seleccionado una Empresa (código ${codigo}). ` +
        `La selección se perdió entre el POST y la consulta: reintentá la operación.`
      );
    }
  }

  // El portal responde 200 con esta página —título «Error al contribuyente» y
  // «Por el momento no se puede responder a sus requerimientos»— en vez del
  // HTML/JSON/PDF que se esperaba, medido en vivo contra `mipeAdminDocsRcp.cgi`
  // para una empresa de alto volumen. Sin este chequeo, cada superficie que
  // sólo sabe leer lo que espera (filas, un `Content-Type: application/pdf`,
  // un `SetDTE`, JSON) no encuentra nada reconocible ahí adentro y lo lee como
  // "vacío" o como un fallo genérico —cero documentos, cero folios, "no
  // devolvió JSON"— en vez de fallar por lo que es: un error transitorio del
  // portal, disfrazado de dato legítimo o de bug propio.
  //
  // Vive SOLO, sin depender de `assertEmpresaSeleccionada` ni fundirse con
  // ella (ver el comentario en los call-sites del historial): es un tipo de
  // error DISTINTO —no se sabe que falta la selección de empresa, se sabe que
  // el portal no pudo responder.
  //
  // A propósito NO se enumeran acá los call-sites ni su cantidad: esa cuenta
  // envejece cada vez que se agrega una superficie nueva y ya quedó vieja
  // más de una vez. La invariante que importa es otra: cualquier llamada al
  // portal que pueda recibir esta página tiene que pasar por este assert (o,
  // si es parte de la acumulación de tramos del respaldo XML, por
  // `descargarTramoSeguro`, el único wrapper por el que `descargarTramo`
  // puede llamarse — ver su comentario para el porqué).
  //
  // FUERA de esta lista, a propósito: `emitirDte`/`guardarBorrador`
  // (`PREVIEW_URL`/`FIRMA_URL`/`GRABA_BORRADOR_URL`). Esas rutas de ESCRITURA
  // ya tienen su propio lector de errores, `assertPrevisualizacionValida`,
  // que no asume ninguna forma fija de página: lee el `alert()` de JavaScript
  // que el CGI manda ante CUALQUIER rechazo (de negocio o de portal) y lo
  // reporta tal cual, palabra por palabra, en vez de intentar reconocer casos
  // puntuales. Si esta misma página de error apareciera ahí, ya sale con su
  // propio mensaje («Por el momento no se puede responder...») en vez de
  // silenciarse — no hace falta esta detección para que no sea muda. Lo que
  // SÍ falta, y es una brecha real y no cerrada por este PR, es la
  // CLASIFICACIÓN: hoy sale como `Error` genérico ("el portal rechazó el
  // documento"), no como `PortalSiiNoDisponible`/`SII_NO_DISPONIBLE`, así que
  // un consumidor no puede distinguir todavía "el SII no está respondiendo,
  // reintentá" de "tu documento tiene un dato inválido, corregilo" en estas
  // dos rutas de escritura. No se cierra en esta ronda porque escribir es más
  // delicado que leer: hay que confirmar que reconocer esta página ACÁ no
  // reclasifique por error un rechazo de negocio legítimo como reintentable,
  // y eso pide mirar en vivo qué otros `alert()` puede mandar el CGI de
  // emisión — no está relevado.
  //
  // Detección por TÍTULO + FRASE, no por el `CODIGO:` (que sí se extrae, sólo
  // para citarlo en el mensaje): esos octetos parecen llevar datos de sesión o
  // de servidor y variar entre corridas, así que atar la detección a un
  // código puntual la rompería en la próxima corrida real.
  //
  // La búsqueda corre sobre TEXTO NORMALIZADO, no sobre el HTML crudo: el
  // marcado de esta página no es contrato del SII y puede cambiar sin aviso
  // (una palabra envuelta en `<b>`, un `&nbsp;` en vez de espacio, la frase
  // partida en varias líneas con sangría) sin que el AVISO en sí cambie. Se
  // sacan los tags (reemplazados por un espacio, no por nada — pegar
  // "Error al<br>contribuyente" en una sola palabra sería el mismo problema
  // al revés) y se reusa `decodificar` (entidades comunes + colapso de
  // espacios), el mismo que ya usan los parsers de historial para las celdas.
  // Las dos frases clave no llevan tildes, así que la lista de entidades de
  // `decodificar` es cinturón sobre tirantes más que una necesidad medida.
  //
  // Normalizar amplía lo que puede matchear, así que la doble condición —las
  // DOS frases, no una sola— importa más todavía acá que en una búsqueda
  // sobre HTML crudo: exigir sólo el título dejaría pasar cualquier historial
  // legítimo cuya razón social o texto libre dijera "Error al contribuyente"
  // por otro motivo (un nombre de fantasía, un observación copiada). Las dos
  // frases juntas, aunque cada una por separado sea más común, es la
  // combinación que en la práctica sólo produce esta página.
  //
  // Corre sobre el texto COMPLETO (`descargarTramo`/`dtePdf` no le pasan un
  // slice, ver esos call-sites): medido, esta normalización + las dos regex
  // tardan ~19ms sobre un SetDTE de 3,3 MB, irrelevante frente a los ~2s de
  // la llamada HTTP que lo trajo. Si `maxTramos` sube mucho más de lo que
  // hoy permite `MAX_TRAMOS_ABSOLUTO`, vale remedir.
  private assertNoPaginaDeErrorDelPortal(html: string): void {
    const texto = this.decodificar(html.replace(/<[^>]*>/g, ' '));
    if (/Error al contribuyente/i.test(texto)
        && /no se puede responder a sus requerimientos/i.test(texto)) {
      const codigo = texto.match(/CODIGO:\s*([\d.\-]+)/)?.[1];
      throw new PortalSiiNoDisponible(
        `El portal mipyme respondió con su página de error («Por el momento no se puede ` +
        `responder a sus requerimientos»)${codigo ? ` (código ${codigo})` : ''}. Es un fallo ` +
        `transitorio del portal del SII, no una empresa sin documentos: reintentá la ` +
        `operación más tarde.`
      );
    }
  }

  private parseEmpresas(html: string): Empresa[] {
    const empresas: Empresa[] = [];
    // El texto se corta con un LOOKAHEAD, no consumiendo el `<`. Los `<option>`
    // del SII no cierran, así que un patrón que se coma el `<` del siguiente
    // avanza el lastIndex más allá de su apertura y se saltea una empresa de
    // cada dos: cinco en el combo, tres devueltas, sin ningún error. Medido
    // contra el portal real. La fixture conserva los `<option>` sin cerrar.
    for (const m of html.matchAll(/<option value="([^"]+)"[^>]*>([^<]*)(?=<)/g)) {
      const rut = m[1].trim();
      if (!/^\d{5,}-[\dkK]$/.test(rut)) continue;
      // El texto de la opción repite el RUT al final ("EMPRESA SPA 22222222-2"):
      // se quita para que el nombre sea sólo el nombre.
      const nombre = this.decodificar(m[2]).replace(/\s*\d{5,}-[\dkK]\s*$/, '').trim();
      empresas.push({ rut, nombre: nombre || rut });
    }

    // Un combo sin opciones NO es sólo "esta persona no opera ninguna empresa":
    // también puede ser el CGI devolviendo otra página (sesión caída, WAF,
    // rediseño), y el HTML del combo no alcanza para distinguir los dos casos.
    // Sigue viajando como fallo — no como `[]`, que los volvería indistinguibles
    // de "esta empresa no tiene documentos" más adelante en el flujo — pero ya
    // no como `Error` pelado: en la práctica medida contra el portal real, este
    // caso coincide con el permiso a nivel de persona que describe
    // `EmpresaNoAutorizada` en erroresConsulta.ts (RUT de la empresa, no de
    // quien la administra), así que se clasifica con su código propio y un
    // `detalle` accionable en vez de viajar como `ERROR` mudo. El mensaje deja
    // constancia de que, si el motivo real fuera una sesión caída, un reintento
    // sí podría andar — eso no se puede confirmar sólo con este HTML.
    if (empresas.length === 0) {
      throw new SelectorEmpresasVacio(
        'El portal mipyme no devolvió ninguna empresa en la página de selección. Lo más probable ' +
        'es que el RUT autenticado no opere ninguna empresa en ese portal: el selector es un ' +
        'permiso a nivel de PERSONA, no de empresa, y no lo arregla reintentar — hace falta ' +
        'autenticar con la credencial de alguien que sí tenga la empresa buscada en su selector ' +
        'del portal mipyme, o pedir ese permiso ahí. (Con menor probabilidad, puede ser una sesión ' +
        'perdida justo antes de leer el combo; si esto no se repite en corridas posteriores, fue eso.)'
      );
    }
    return empresas;
  }

  // ATENCIÓN al `<td>` sin cerrar: la celda del RUT del receptor viene como
  // `<td>77777777-7<td>RAZON SOCIAL</td>`, o sea HTML malformado que manda el
  // propio SII. Cortar cada celda en `</td>` **o** en el `<td` siguiente es lo
  // que hace que salgan las 8 columnas del header; exigir el cierre devuelve 7,
  // pierde el RUT y corre todo un lugar, dejando `receptorRut` poblado con la
  // razón social y sin ningún error visible. Hay una fixture que conserva la
  // malformación y un test que fija las 8 columnas.
  private parseHistorial(html: string): DteEmitidoMipyme[] {
    const docs: DteEmitidoMipyme[] = [];
    // Filas que SON de datos (traen el link al detalle) pero que el parser no
    // logró representar. No se pueden saltear en silencio: si el CGI cambia el
    // href o el orden de las columnas, cien documentos se convertirían en una
    // lista vacía que se lee como "esta empresa no emitió nada". Es el mismo
    // vacío ambiguo que el proyecto cierra en el RCV y en Consultas DTE.
    let filasNoInterpretadas = 0;

    for (const fila of html.matchAll(/<tr[\s\S]*?<\/tr>/gi)) {
      const bruto = fila[0];
      // Marca de fila de datos, independiente de que el parseo salga bien: es el
      // enlace de la columna "Ver". Así el encabezado y las filas decorativas no
      // cuentan como fallos, y una fila de datos que no rinde sí.
      const esFilaDeDatos = /mipeGesDocEmi\.cgi/i.test(bruto);

      const celdas = [...bruto.matchAll(/<td[^>]*>([\s\S]*?)(?=<\/td>|<td)/gi)]
        .map(c => this.decodificar(c[1].replace(/<[^>]*>/g, ' ')).trim());

      // [0]=Ver (link, sin texto) [1]=RUT receptor [2]=razón social
      // [3]=tipo de documento [4]=folio [5]=fecha [6]=monto [7]=estado
      const codigo = bruto.match(/[?&]CODIGO=(\d+)/)?.[1];
      if (celdas.length < 8 || !/^\d+$/.test(celdas[4]) || !codigo) {
        if (esFilaDeDatos) filasNoInterpretadas++;
        continue;
      }

      docs.push({
        receptorRut: celdas[1],
        receptorNombre: celdas[2],
        tipoDteNombre: celdas[3],
        tipoDte: TIPO_DTE_NOMBRES[celdas[3]] ?? 0,
        folio: parseInt(celdas[4], 10),
        // El HTML trae AAAA-MM-DD y montos sin separador de miles, a diferencia
        // de la tabla renderizada (dd/mm/aaaa con puntos). Se preserva el
        // formato del origen en vez de reformatear.
        fecha: celdas[5],
        monto: parseInt(celdas[6].replace(/\./g, ''), 10) || 0,
        estado: celdas[7],
        codigo,
      });
    }

    if (filasNoInterpretadas > 0) {
      throw new Error(
        `El portal mipyme devolvió ${filasNoInterpretadas} fila(s) de documentos que este parser ` +
        `no pudo interpretar (se interpretaron ${docs.length}). El formato del historial pudo ` +
        `cambiar: revisar el parseo antes de confiar en el resultado.`
      );
    }
    return docs;
  }

  // Igual que el de emitidos, con dos diferencias que vienen del portal: la
  // marca de fila de datos es `mipeGesDocRcp.cgi` y la contraparte es el EMISOR.
  // Se repite el cuerpo en vez de parametrizar el de emitidos: son dos tablas
  // distintas del SII que hoy coinciden en forma, y unificarlas haría que un
  // cambio en una arrastrara silenciosamente a la otra.
  private parseHistorialRecibidos(html: string): DteRecibidoMipyme[] {
    const docs: DteRecibidoMipyme[] = [];
    let filasNoInterpretadas = 0;

    for (const fila of html.matchAll(/<tr[\s\S]*?<\/tr>/gi)) {
      const bruto = fila[0];
      const esFilaDeDatos = /mipeGesDocRcp\.cgi/i.test(bruto);

      const celdas = [...bruto.matchAll(/<td[^>]*>([\s\S]*?)(?=<\/td>|<td)/gi)]
        .map(c => this.decodificar(c[1].replace(/<[^>]*>/g, ' ')).trim());

      // [0]=Ver (link) [1]=RUT emisor [2]=razón social [3]=tipo de documento
      // [4]=folio [5]=fecha [6]=monto [7]=estado
      const codigo = bruto.match(/[?&]CODIGO=(\d+)/)?.[1];
      if (celdas.length < 8 || !/^\d+$/.test(celdas[4]) || !codigo) {
        if (esFilaDeDatos) filasNoInterpretadas++;
        continue;
      }

      docs.push({
        emisorRut: celdas[1],
        emisorNombre: celdas[2],
        tipoDteNombre: celdas[3],
        tipoDte: TIPO_DTE_NOMBRES[celdas[3]] ?? 0,
        folio: parseInt(celdas[4], 10),
        fecha: celdas[5],
        monto: parseInt(celdas[6].replace(/\./g, ''), 10) || 0,
        estado: celdas[7],
        codigo,
      });
    }

    // Mismo criterio que emitidos: una fila que ES de datos y que el parser no
    // supo leer no se saltea en silencio. Cien documentos convertidos en lista
    // vacía se leen como "esta empresa no recibió nada".
    if (filasNoInterpretadas > 0) {
      throw new Error(
        `El portal mipyme devolvió ${filasNoInterpretadas} fila(s) de documentos recibidos que ` +
        `este parser no pudo interpretar (se interpretaron ${docs.length}). El formato del ` +
        `historial pudo cambiar: revisar el parseo antes de confiar en el resultado.`
      );
    }
    return docs;
  }

  // El total de páginas se cuenta de los ENLACES de paginación (`NUM_PAG=n`), no
  // de la leyenda "Página 1 de 3": medido contra el portal real, esa leyenda
  // viaja DENTRO de un comentario HTML, así que cualquier limpieza de tags la
  // borra — la primera versión de esto devolvía null en vivo mientras el test
  // pasaba contra una fixture que la tenía visible.
  //
  // Null cuando no hay enlaces y no se puede afirmar nada. No se devuelve 1:
  // asegurar "hay una sola página" sin saberlo haría que un historial largo
  // parezca completo, que es el vacío ambiguo de siempre.
  private parseTotalPaginas(html: string): number | null {
    const paginas = [...html.matchAll(/[?&]NUM_PAG=(\d+)/g)].map(m => parseInt(m[1], 10));
    if (paginas.length === 0) return null;
    return Math.max(...paginas);
  }

  // Las entidades HTML de los CGI legacy vienen sin decodificar. Sólo se
  // traducen las que aparecen en estos campos (nombres de empresa y de tipos de
  // documento); no hace falta un decodificador general.
  //
  // `&amp;` va ÚLTIMO y tiene que seguir yendo último: si se resolviera primero,
  // un `&amp;aacute;` del origen quedaría como `&aacute;` y la pasada siguiente
  // lo convertiría en `á`, decodificando dos veces algo que el SII escribió
  // escapado. Cualquier entidad nueva se agrega ARRIBA de esa línea.
  private decodificar(texto: string): string {
    return texto
      .replace(/&aacute;/g, 'á').replace(/&eacute;/g, 'é').replace(/&iacute;/g, 'í')
      .replace(/&oacute;/g, 'ó').replace(/&uacute;/g, 'ú').replace(/&ntilde;/g, 'ñ')
      .replace(/&Aacute;/g, 'Á').replace(/&Eacute;/g, 'É').replace(/&Iacute;/g, 'Í')
      .replace(/&Oacute;/g, 'Ó').replace(/&Uacute;/g, 'Ú').replace(/&Ntilde;/g, 'Ñ')
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
      .replace(/\s+/g, ' ');
  }
}
