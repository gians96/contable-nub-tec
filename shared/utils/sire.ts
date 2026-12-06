/**
 * Lectura de la propuesta del Registro de Ventas (RVIE) y de Compras (RCE) del
 * SIRE de SUNAT, venga de un .xlsx exportado o de la tabla del portal copiada
 * y pegada.
 *
 * Lo usan `scripts/importar-sunat.ts` (archivos) y `/api/import/sire` (texto
 * pegado). No toca la base de datos: convierte filas en comprobantes y deja
 * anotado por qué descarta las que descarta.
 *
 * Decisiones que conviene conocer:
 *
 * - **El importe total se reconstruye como base + IGV + otros cargos** (ISC,
 *   ICBPER, «Otros Trib/Cargos»), que es cómo lo arma SUNAT en «Total CP». Los
 *   otros cargos van en su propio campo: sumarlos a la base falsearía las
 *   casillas del 0621. Si aun así no cuadra con «Total CP», queda un aviso.
 * - **Los comprobantes dados de baja se omiten**: importe 0 y sin efecto.
 * - **Moneda extranjera**: el comprobante no guarda moneda, así que se pasa a
 *   soles con el tipo de cambio que informa SUNAT.
 */
import { round2 } from './tax'
import {
  calcularDetraccion,
  detraccionPorTipoOperacion,
  tasaDetraccionSugerida,
  nombreCodigoDetraccion,
} from './detracciones'

// ─── CATÁLOGOS SUNAT ───────────────────────────────────

/** Catálogo 01 de SUNAT → enum `TipoComprobante`. */
export const SIRE_TIPO_COMPROBANTE: Record<string, string> = {
  '01': 'FACTURA',
  '02': 'RECIBO_HONORARIOS',
  '03': 'BOLETA',
  '07': 'NOTA_CREDITO',
  '08': 'NOTA_DEBITO',
  '12': 'TICKET',
}

/** Catálogo 06 de SUNAT → enum `TipoDocumento`. */
export const SIRE_TIPO_DOCUMENTO: Record<string, string> = {
  '1': 'DNI',
  '4': 'CE',
  '6': 'RUC',
}

export const SIRE_CLASIFICACION_POR_DEFECTO = { destino: 'GASTO_ADMIN', subcategoria: 'OTRO' }

// ─── UTILIDADES ────────────────────────────────────────

/** Normaliza un encabezado para poder comparar «Razón Social» con «Razon Social». */
export function normSire(valor: unknown): string {
  return String(valor ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]/g, '')
}

/** Importe de una celda: número, o texto con separador de miles («1,234.56»). */
function nreal(valor: unknown): number {
  if (valor == null || valor === '') return 0
  const n = typeof valor === 'number' ? valor : Number(String(valor).trim().replace(/,/g, ''))
  return Number.isFinite(n) ? n : 0
}

const MS_DIA = 86_400_000
/** Día 0 de las fechas seriales de Excel (con su 29/02/1900 inexistente). */
const EPOCA_EXCEL = Date.UTC(1899, 11, 30)

/**
 * Fecha UTC a medianoche, como la guarda la aplicación. Acepta lo que trae un
 * .xlsx (serial o Date) y lo que trae el portal pegado («05/10/2026»).
 */
export function fechaSire(valor: unknown): Date | null {
  if (valor instanceof Date) {
    return new Date(Date.UTC(valor.getFullYear(), valor.getMonth(), valor.getDate()))
  }
  const texto = String(valor ?? '').trim()
  if (!texto) return null

  let m = texto.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/)
  if (m) return fechaValida(Number(m[3]), Number(m[2]), Number(m[1]))
  m = texto.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (m) return fechaValida(Number(m[1]), Number(m[2]), Number(m[3]))

  const serial = Number(texto)
  if (!Number.isFinite(serial) || serial <= 0) return null
  return new Date(EPOCA_EXCEL + Math.floor(serial) * MS_DIA)
}

function fechaValida(y: number, m: number, d: number): Date | null {
  const f = new Date(Date.UTC(y, m - 1, d))
  return f.getUTCMonth() === m - 1 && f.getUTCDate() === d ? f : null
}

/** El correlativo se guarda como lo imprime el comprobante: F001-00000003. */
export function correlativoSire(valor: unknown): string | null {
  const texto = String(valor ?? '').trim()
  if (!texto) return null
  return /^\d+$/.test(texto) ? texto.padStart(8, '0') : texto
}

/** El export de SUNAT antepone «DE: » a algunos nombres. */
function limpiarRazonSocial(valor: unknown): string {
  return String(valor ?? '').trim().replace(/^DE:\s*/i, '').trim()
}

/**
 * Tasas de ley a las que se pega el porcentaje deducido. La Ley 31556
 * (restaurantes, hoteles y alojamientos MYPE) va al 10% en 2025-2026 y al 12%
 * desde 2027; ver `PRESETS_IGV` en `regimenes.ts`.
 */
const TASAS_DE_LEY = [
  { tasa: 18, regimen: 'GENERAL' },
  { tasa: 10, regimen: 'LEY_31556' },
  { tasa: 12, regimen: 'LEY_31556' },
]

/**
 * Tasa de IGV deducida de los importes ya declarados.
 *
 * El cociente `igv / base` no basta: en una factura de S/ 0,50 el redondeo a
 * céntimos lo desvía hasta el 19,05%. Por eso se compara en soles —la tasa de
 * ley que reproduce el IGV declarado—, primero exacto y luego con un céntimo de
 * holgura, para que un consumo pequeño de restaurante no caiga en el 18% por
 * redondeo. El cociente queda como red de seguridad.
 */
export function deducirIgvSire(base: number, igv: number) {
  if (!base || !igv) return { afectoIgv: false, igvPercent: 0, regimenIgv: 'EXONERADO' }

  const desvio = (tasa: number) => Math.abs(round2(base * tasa / 100) - igv)
  const pct = igv / base * 100
  const hallada =
    TASAS_DE_LEY.find(({ tasa }) => desvio(tasa) < 0.005) ??
    TASAS_DE_LEY.find(({ tasa }) => desvio(tasa) <= 0.01) ??
    TASAS_DE_LEY.find(({ tasa }) => Math.abs(pct - tasa) <= 0.5)
  if (hallada) return { afectoIgv: true, igvPercent: hallada.tasa, regimenIgv: hallada.regimen }
  return { afectoIgv: true, igvPercent: round2(pct), regimenIgv: 'GENERAL' }
}

/** Aviso para revisar una operación con la tasa reducida de restaurantes y hoteles. */
function avisoLey31556(
  etiqueta: string, c: { regimenIgv: string; igvPercent: number }, venta: boolean, bit: BitacoraSire
) {
  if (c.regimenIgv !== 'LEY_31556') return
  bit.avisos.push(venta
    ? `${etiqueta}: IGV ${c.igvPercent}% de la Ley 31556 (restaurantes y hoteles); va a las casillas 154/155`
    : `${etiqueta}: proveedor con IGV ${c.igvPercent}% de la Ley 31556 (restaurante u hotel); va a las casillas 156/157. Si no está inscrito como MYPE beneficiaria, la operación va al 18%`)
}

// ─── TABLA ─────────────────────────────────────────────

export interface TablaSire {
  nombre: string
  filas: unknown[][]
  /**
   * Desplazamiento de los datos respecto de la cabecera. La propuesta del SIRE
   * —el .xlsx y también la tabla del portal— a veces trae los datos corridos
   * una columna a la derecha; leerla sin corregirlo mete la serie en «Tipo CP».
   */
  shift: number
  columna: (nombre: string) => number
}

/** Primera fila = cabecera. `null` si no parece una propuesta del SIRE. */
export function tablaSire(nombre: string, filasConCabecera: unknown[][]): TablaSire | null {
  if (filasConCabecera.length < 2) return null

  const cabecera = filasConCabecera[0]!.map(normSire)
  const filas = filasConCabecera.slice(1)

  const idxSerie = cabecera.indexOf('seriedelcdp')
  if (idxSerie < 0) return null

  // La serie es la firma más reconocible: 3 o 4 caracteres alfanuméricos que
  // empiezan por letra (F001, E001, FC01, F243).
  let shift = 0
  let mejor = 0
  for (const candidato of [0, 1, -1, 2]) {
    const aciertos = filas.filter(f =>
      /^[A-Z][A-Z0-9]{2,3}$/i.test(String(f[idxSerie + candidato] ?? '').trim())
    ).length
    if (aciertos > mejor) { mejor = aciertos; shift = candidato }
  }

  return {
    nombre,
    filas,
    shift,
    columna: (buscado: string) => {
      const i = cabecera.indexOf(normSire(buscado))
      return i < 0 ? -1 : i + shift
    },
  }
}

/** Qué registro es, por sus columnas de importes. */
export function tipoDeTablaSire(cabecera: unknown[]): 'VENTA' | 'COMPRA' | null {
  const cols = new Set(cabecera.map(normSire))
  if (cols.has('bigravadodg') || cols.has('igvipmdg')) return 'COMPRA'
  if (cols.has('bigravada') || cols.has('valorfacturadoexportacion')) return 'VENTA'
  return null
}

// ─── CONVERSIÓN DE FILAS A COMPROBANTES ────────────────

export interface ComprobanteSire {
  origen: string
  year: number
  month: number
  fecha: Date
  tipoMovimiento: 'VENTA' | 'COMPRA'
  tipoComprobante: string
  serie: string | null
  numero: string | null
  tipoDocumento: string
  rucDni: string | null
  razonSocial: string | null
  afectoIgv: boolean
  igvPercent: number
  regimenIgv: string
  importeTotal: number
  baseImponible: number
  igv: number
  /**
   * Parte sin IGV de un comprobante mixto. Si todo el comprobante es sin IGV,
   * va en `baseImponible` con régimen exonerado y esto queda en 0.
   */
  baseNoGravada: number
  /** ISC, ICBPER y otros tributos o cargos: en el total, fuera de base e IGV. */
  otrosCargos: number
  destinoTributario: string
  subcategoria: string
  creditoFiscalIgv: boolean
  detraccion: boolean
  detraccionCodigo: string | null
  detraccionPorcentaje: number
  detraccionMonto: number
  observacion: string
}

/** Lo que se descarta y lo que conviene revisar, en texto para el usuario. */
export interface BitacoraSire {
  omitidos: string[]
  avisos: string[]
}

/** Identidad de un comprobante: dos filas con la misma clave son el mismo documento. */
export function claveComprobanteSire(c: {
  tipoMovimiento: string
  tipoComprobante: string
  serie: string | null
  numero: string | null
  rucDni: string | null
}): string {
  return [c.tipoMovimiento, c.tipoComprobante, c.serie ?? '', c.numero ?? '', c.rucDni ?? ''].join('|')
}

function celda(t: TablaSire, fila: unknown[], nombre: string): string {
  const i = t.columna(nombre)
  return i < 0 ? '' : String(fila[i] ?? '').trim()
}

/** El periodo declarado manda sobre la fecha de emisión cuando SUNAT lo informa. */
function periodoDe(t: TablaSire, fila: unknown[], fecha: Date): { year: number; month: number } {
  const m = celda(t, fila, 'Periodo').match(/^(\d{4})-?(\d{2})$/)
  if (m) return { year: Number(m[1]), month: Number(m[2]) }
  return { year: fecha.getUTCFullYear(), month: fecha.getUTCMonth() + 1 }
}

function estaDeBaja(t: TablaSire, fila: unknown[]): boolean {
  for (const nombre of ['Desc. Comp', 'Est. Comp']) {
    const valor = celda(t, fila, nombre).toUpperCase()
    if (valor === 'BAJA' || valor === '2') return true
  }
  // El portal no siempre alinea las últimas columnas con su cabecera; la
  // palabra BAJA no aparece en ninguna otra celda.
  return fila.some(v => String(v ?? '').trim().toUpperCase() === 'BAJA')
}

/** El CAR: RUC del emisor + tipo + serie + número, 27 caracteres. */
function carDe(t: TablaSire, fila: unknown[]): string {
  const directo = celda(t, fila, 'CAR SUNAT')
  if (/^\d{13}[A-Z0-9]{4}\d{10}$/i.test(directo)) return directo
  const hallado = fila.find(v => /^\d{13}[A-Z0-9]{4}\d{10}$/i.test(String(v ?? '').trim()))
  return hallado ? String(hallado).trim() : directo
}

/**
 * Factor a soles. `null` si la fila viene en moneda extranjera sin un tipo de
 * cambio con el que convertirla.
 */
function factorSoles(t: TablaSire, fila: unknown[]): { factor: number; moneda: string } | null {
  const moneda = (celda(t, fila, 'Moneda') || 'PEN').toUpperCase()
  if (moneda === 'PEN') return { factor: 1, moneda }
  const tc = nreal(celda(t, fila, 'Tipo Cambio') || celda(t, fila, 'Tipo de Cambio'))
  return tc > 0 ? { factor: tc, moneda } : null
}

function notaTotal(
  etiqueta: string, totalSunat: number, total: number, otros: number, notas: string[], bit: BitacoraSire
) {
  if (otros !== 0) {
    notas.push(`Incluye S/ ${otros.toFixed(2)} de ISC, ICBPER u otros tributos y cargos, fuera de la base y del IGV`)
  }
  // Si aun así no cuadra con SUNAT hay una columna que no se está leyendo.
  const diferencia = round2(totalSunat - total)
  if (totalSunat !== 0 && Math.abs(diferencia) >= 0.01) {
    notas.push(`Total SUNAT S/ ${totalSunat.toFixed(2)}; registrado S/ ${total.toFixed(2)}`)
    bit.avisos.push(`${etiqueta}: total SUNAT S/ ${totalSunat.toFixed(2)} vs registrado S/ ${total.toFixed(2)} (dif. S/ ${diferencia.toFixed(2)}); revisar a mano`)
  }
}

export function convertirVentaSire(
  t: TablaSire, fila: unknown[], nFila: number, bit: BitacoraSire
): ComprobanteSire | null {
  const fecha = fechaSire(fila[t.columna('Fecha de emisión')])
  const serie = celda(t, fila, 'Serie del CDP') || null
  const numero = correlativoSire(celda(t, fila, 'Nro CP o Doc. Nro Inicial (Rango)'))
  const etiqueta = `${t.nombre} fila ${nFila} (${serie ?? '?'}-${numero ?? '?'})`

  if (!fecha) { bit.omitidos.push(`${etiqueta}: sin fecha de emisión`); return null }
  if (estaDeBaja(t, fila)) { bit.omitidos.push(`${etiqueta}: comprobante dado de baja`); return null }
  const conv = factorSoles(t, fila)
  if (!conv) { bit.omitidos.push(`${etiqueta}: en moneda extranjera sin tipo de cambio`); return null }
  const k = conv.factor
  const v = (nombre: string) => nreal(celda(t, fila, nombre)) * k

  // Una nota de crédito trae sus importes en «BI Gravada» o en «Dscto BI»,
  // según cómo la haya emitido el sistema de facturación. Se suman los dos.
  const gravada = round2(v('BI Gravada') + v('Dscto BI'))
  const igv = round2(v('IGV / IPM') + v('Dscto IGV / IPM'))
  const noGravada = round2(v('Mto Exonerado') + v('Mto Inafecto') + v('Valor Facturado Exportación'))
  // Un comprobante mixto (parte gravada y parte exonerada) separa las dos: la
  // exonerada va a la casilla 105, no a la 100 con la gravada.
  const mixto = gravada !== 0 && noGravada !== 0
  const base = mixto ? gravada : round2(gravada + noGravada)
  const baseNoGravada = mixto ? noGravada : 0
  const otrosCargos = round2(v('ISC') + v('ICBPER') + v('Otros Tributos'))
  const total = round2(base + igv + baseNoGravada + otrosCargos)

  if (total === 0) { bit.omitidos.push(`${etiqueta}: importe 0`); return null }

  const tipoCp = celda(t, fila, 'Tipo CP/Doc.').padStart(2, '0')
  const { year, month } = periodoDe(t, fila, fecha)

  const notas: string[] = []
  const car = carDe(t, fila)
  notas.push(`Importado del registro de ventas SUNAT${car ? ` · CAR ${car}` : ''}`)
  if (conv.moneda !== 'PEN') notas.push(`Emitido en ${conv.moneda}, convertido a soles con T.C. ${k}`)
  notaTotal(etiqueta, round2(v('Total CP')), total, otrosCargos, notas, bit)

  // Lo único que el registro dice sobre la detracción es el tipo de operación:
  // avisa de que la hay, no de cuánto. La tasa entra como sugerencia.
  const codigoDetraccion = detraccionPorTipoOperacion(celda(t, fila, 'Tipo Operación'))
  const tasaDetraccion = codigoDetraccion ? (tasaDetraccionSugerida(codigoDetraccion) ?? 0) : 0
  const montoDetraccion = codigoDetraccion ? calcularDetraccion(total, tasaDetraccion).monto : 0
  if (codigoDetraccion) {
    notas.push(`Detracción sugerida ${tasaDetraccion}% (${nombreCodigoDetraccion(codigoDetraccion)}); confirmar contra la constancia de depósito`)
    bit.avisos.push(`${etiqueta}: sujeta a detracción según SUNAT; tasa ${tasaDetraccion}% asumida del catálogo`)
  }

  const igvInfo = deducirIgvSire(gravada, igv)
  avisoLey31556(etiqueta, igvInfo, true, bit)

  return {
    origen: etiqueta,
    year, month, fecha,
    tipoMovimiento: 'VENTA',
    tipoComprobante: SIRE_TIPO_COMPROBANTE[tipoCp] ?? 'OTRO',
    serie,
    numero,
    tipoDocumento: SIRE_TIPO_DOCUMENTO[celda(t, fila, 'Tipo Doc Identidad')] ?? 'OTRO',
    rucDni: celda(t, fila, 'Nro Doc Identidad') || null,
    razonSocial: limpiarRazonSocial(celda(t, fila, 'Apellidos Nombres/ Razón Social')) || null,
    ...igvInfo,
    importeTotal: total,
    baseImponible: base,
    igv,
    baseNoGravada,
    otrosCargos,
    destinoTributario: 'VENTA',
    subcategoria: 'OTRO',
    creditoFiscalIgv: false,
    detraccion: !!codigoDetraccion,
    detraccionCodigo: codigoDetraccion,
    detraccionPorcentaje: tasaDetraccion,
    detraccionMonto: montoDetraccion,
    observacion: notas.join('. '),
  }
}

/**
 * `clasificar` devuelve el destino de un proveedor conocido; sin él, o si no lo
 * conoce, la compra entra como gasto administrativo.
 */
export function convertirCompraSire(
  t: TablaSire, fila: unknown[], nFila: number, bit: BitacoraSire,
  clasificar?: (ruc: string | null) => { destino: string; subcategoria: string } | null | undefined
): ComprobanteSire | null {
  const fecha = fechaSire(fila[t.columna('Fecha de emisión')])
  const serie = celda(t, fila, 'Serie del CDP') || null
  const numero = correlativoSire(celda(t, fila, 'Nro CP o Doc. Nro Inicial (Rango)'))
  const etiqueta = `${t.nombre} fila ${nFila} (${serie ?? '?'}-${numero ?? '?'})`

  if (!fecha) { bit.omitidos.push(`${etiqueta}: sin fecha de emisión`); return null }
  if (estaDeBaja(t, fila)) { bit.omitidos.push(`${etiqueta}: comprobante dado de baja`); return null }
  const conv = factorSoles(t, fila)
  if (!conv) { bit.omitidos.push(`${etiqueta}: en moneda extranjera sin tipo de cambio`); return null }
  const k = conv.factor
  const v = (nombre: string) => nreal(celda(t, fila, nombre)) * k

  // DG = destinado a operaciones gravadas, DGNG = a gravadas y no gravadas,
  // DNG = solo a no gravadas. Únicamente las dos primeras dan crédito fiscal.
  const baseDg = v('BI Gravado DG')
  const igvDg = v('IGV/IPM DG')
  const baseDgng = v('BI Gravado DGNG')
  const igvDgng = v('IGV/IPM DGNG')
  const baseDng = v('BI Gravado DNG')
  const igvDng = v('IGV/IPM DNG')
  const adqNg = v('Valor Adq. NG')

  // La boleta del supermercado trae productos con IGV y fruta exonerada: SUNAT
  // manda la parte sin IGV («Valor Adq. NG») a la casilla 120, no a la 107.
  const gravado = round2(baseDg + baseDgng + baseDng)
  const mixto = gravado !== 0 && adqNg !== 0
  const base = mixto ? gravado : round2(gravado + adqNg)
  const baseNoGravada = mixto ? round2(adqNg) : 0
  const igv = round2(igvDg + igvDgng + igvDng)
  const otrosCargos = round2(v('ISC') + v('ICBPER') + v('Otros Trib/Cargos'))
  const total = round2(base + igv + baseNoGravada + otrosCargos)

  if (total === 0) { bit.omitidos.push(`${etiqueta}: importe 0`); return null }

  const tipoCp = celda(t, fila, 'Tipo CP/Doc').padStart(2, '0')
  const { year, month } = periodoDe(t, fila, fecha)

  const rucDni = celda(t, fila, 'Nro Doc Identidad') || null
  const clasificacion = clasificar?.(rucDni) || SIRE_CLASIFICACION_POR_DEFECTO

  const notas: string[] = []
  const car = carDe(t, fila)
  notas.push(`Importado del registro de compras SUNAT${car ? ` · CAR ${car}` : ''}`)
  if (conv.moneda !== 'PEN') notas.push(`Emitido en ${conv.moneda}, convertido a soles con T.C. ${k}`)
  notaTotal(etiqueta, round2(v('Total CP')), total, otrosCargos, notas, bit)

  // En el registro de compras la columna «Detracción» trae la constancia o una
  // marca, nunca el porcentaje: se deja señalado y a completar a mano.
  const marcaDetraccion = celda(t, fila, 'Detracción')
  const detraccion = marcaDetraccion !== '' && !/^0+(\.0+)?$/.test(marcaDetraccion)
  if (detraccion) {
    notas.push(`Detracción informada por SUNAT (${marcaDetraccion}); falta código, tasa y constancia`)
    bit.avisos.push(`${etiqueta}: compra con detracción "${marcaDetraccion}"; completar tasa y constancia a mano`)
  }

  const igvInfo = deducirIgvSire(baseDg + baseDgng, igv)
  avisoLey31556(etiqueta, igvInfo, false, bit)

  return {
    origen: etiqueta,
    year, month, fecha,
    tipoMovimiento: 'COMPRA',
    tipoComprobante: SIRE_TIPO_COMPROBANTE[tipoCp] ?? 'OTRO',
    serie,
    numero,
    tipoDocumento: SIRE_TIPO_DOCUMENTO[celda(t, fila, 'Tipo Doc Identidad')] ?? 'OTRO',
    rucDni,
    razonSocial: limpiarRazonSocial(celda(t, fila, 'Apellidos Nombres/ Razon Social')) || null,
    ...igvInfo,
    importeTotal: total,
    baseImponible: base,
    igv,
    baseNoGravada,
    otrosCargos,
    destinoTributario: clasificacion.destino,
    subcategoria: clasificacion.subcategoria,
    // Lo destinado solo a operaciones no gravadas no da crédito fiscal.
    creditoFiscalIgv: igvInfo.afectoIgv && igvDng === 0,
    detraccion,
    detraccionCodigo: null,
    detraccionPorcentaje: 0,
    detraccionMonto: 0,
    observacion: notas.join('. '),
  }
}

// ─── TEXTO PEGADO DESDE EL PORTAL ──────────────────────

/** Una línea con al menos tantos tabuladores abre un registro nuevo. */
const TABS_POR_REGISTRO = 5

/**
 * Texto copiado de la tabla del portal → filas de celdas, cabecera incluida.
 *
 * Al copiar, el navegador parte algunas celdas en líneas sueltas (en ventas,
 * «Est. Comp», «Desc. Comp», el tipo de operación y el CAR salen cada uno en su
 * línea). Una línea con pocos tabuladores es, por tanto, la continuación de la
 * fila anterior y sus valores son las celdas siguientes.
 */
export function filasDePegadoSire(texto: string): unknown[][] {
  const lineas = texto.replace(/\r\n?/g, '\n').split('\n')
  const filas: string[][] = []
  let cabeceraVista = false

  for (const linea of lineas) {
    const tabs = (linea.match(/\t/g) ?? []).length
    const celdas = linea.split('\t').map(c => c.trim())

    if (!cabeceraVista) {
      if (tabs >= TABS_POR_REGISTRO && celdas.some(c => normSire(c) === 'seriedelcdp')) {
        filas.push(celdas)
        cabeceraVista = true
      }
      continue
    }

    if (tabs >= TABS_POR_REGISTRO) {
      filas.push(celdas)
    } else if (filas.length > 1 && linea.trim() !== '') {
      filas[filas.length - 1]!.push(...celdas)
    }
  }
  return filas
}

export interface ResultadoSire extends BitacoraSire {
  tipoMovimiento: 'VENTA' | 'COMPRA' | null
  comprobantes: ComprobanteSire[]
  error?: string
}

/**
 * Texto pegado → comprobantes, sin repetidos. Decide por las columnas si es el
 * registro de ventas o el de compras.
 */
export function parsearSire(texto: string): ResultadoSire {
  const bit: BitacoraSire = { omitidos: [], avisos: [] }
  const vacio = (error: string): ResultadoSire =>
    ({ tipoMovimiento: null, comprobantes: [], ...bit, error })

  const filas = filasDePegadoSire(texto)
  if (filas.length === 0) {
    return vacio('No se encontró la cabecera del SIRE. Copia la tabla completa, con la fila de títulos («Serie del CDP», «Fecha de emisión»…).')
  }
  const tipo = tipoDeTablaSire(filas[0]!)
  if (!tipo) return vacio('La tabla no parece del Registro de Ventas ni del de Compras del SIRE.')

  const tabla = tablaSire('Pegado', filas)
  if (!tabla) return vacio('La tabla pegada no tiene filas de comprobantes.')

  const comprobantes: ComprobanteSire[] = []
  const vistos = new Set<string>()
  tabla.filas.forEach((fila, i) => {
    const c = tipo === 'VENTA'
      ? convertirVentaSire(tabla, fila, i + 1, bit)
      : convertirCompraSire(tabla, fila, i + 1, bit)
    if (!c) return
    const clave = claveComprobanteSire(c)
    if (vistos.has(clave)) { bit.omitidos.push(`${c.origen}: repetido en lo pegado`); return }
    vistos.add(clave)
    comprobantes.push(c)
  })

  return { tipoMovimiento: tipo, comprobantes, ...bit }
}
