/**
 * Importa los archivos de propuesta del Registro de Ventas y Compras de SUNAT
 * (SIRE) a los comprobantes de una empresa.
 *
 * Uso:
 *   bun scripts/importar-sunat.ts --ruc 10765096133 archivo1.xlsx archivo2.xlsx
 *   bun scripts/importar-sunat.ts --ruc 10765096133 archivo.xlsx --apply
 *
 * Sin `--apply` no escribe nada: imprime lo que haría. **Ejecuta siempre el
 * ensayo primero**, porque `DATABASE_URL` apunta a la contabilidad real.
 *
 * Por qué un script y no el importador de `/importar-exportar`: ese espera el
 * formato que exporta la propia aplicación. Los archivos de SUNAT traen otro
 * juego de columnas, notas de crédito en negativo, comprobantes dados de baja y
 * —en algunos exports— los datos desplazados una columna respecto de la
 * cabecera. Todo eso se resuelve aquí y no ensuciando el importador general.
 *
 * Decisiones que conviene conocer antes de leer el código:
 *
 * - **El importe total se reconstruye como base + IGV**, no se copia de
 *   «Total CP». SUNAT incluye ahí el ICBPER (la bolsa plástica), que esta
 *   aplicación no modela; copiarlo descuadraría base + IGV = total, que es la
 *   invariante que sostiene el resumen mensual y el 0621. La diferencia queda
 *   anotada en la observación del comprobante.
 * - **`modoManual = true`.** La base y el IGV son los que SUNAT ya tiene
 *   declarados; recalcularlos desde el total mueve céntimos (una factura de
 *   este lote se desvía en S/ 0,01).
 * - **Los comprobantes dados de baja se omiten**: importe 0 y sin efecto.
 */
import * as XLSX from 'xlsx'
import { PrismaClient } from '@prisma/client'
import { PrismaMariaDb } from '@prisma/adapter-mariadb'
import { mariaPoolConfigFromDatabaseUrl } from '../server/utils/mariaAdapterOptions'
import { round2 } from '../shared/utils/tax'
import {
  tablaSire,
  normSire,
  convertirVentaSire,
  convertirCompraSire,
  SIRE_CLASIFICACION_POR_DEFECTO,
  type TablaSire,
  type ComprobanteSire,
  type BitacoraSire,
} from '../shared/utils/sire'

// ─── ARGUMENTOS ────────────────────────────────────────

const args = process.argv.slice(2)
const apply = args.includes('--apply')
/**
 * Vuelve a escribir importes y detracción sobre los comprobantes que ya
 * existan, en vez de saltárselos. Para re-sincronizar cuando SUNAT corrige la
 * propuesta. No toca la clasificación tributaria, que se ajusta a mano.
 */
const actualizar = args.includes('--actualizar')
const rucIdx = args.indexOf('--ruc')
const ruc = rucIdx >= 0 ? args[rucIdx + 1] : undefined
const archivos = args.filter((a, i) =>
  !a.startsWith('--') && i !== rucIdx + 1
)

if (!ruc || archivos.length === 0) {
  console.error('Uso: bun scripts/importar-sunat.ts --ruc <RUC> <archivo.xlsx> [...] [--apply]')
  process.exit(1)
}

// ─── CLASIFICACIÓN POR PROVEEDOR ───────────────────────

/**
 * Destino tributario y subcategoría por RUC de proveedor.
 *
 * SUNAT no dice para qué se compró: solo quien lleva el negocio lo sabe. Esta
 * tabla evita que todo caiga en «Gasto administrativo» y deje el costo de
 * ventas en cero. Lo que no esté aquí usa `SIRE_CLASIFICACION_POR_DEFECTO`.
 */
const CLASIFICACION_COMPRAS: Record<string, { destino: string; subcategoria: string }> = {
  '20610599991': { destino: 'COSTO_VENTAS', subcategoria: 'PRODUCTO' },   // FARMASI S.A.C.
  '10258342874': { destino: 'COSTO_VENTAS', subcategoria: 'PRODUCTO' },   // CHIPANA CARRASCO WILMAN
  '20512528458': { destino: 'GASTO_ADMIN', subcategoria: 'FLETE' },       // SHALOM EMPRESARIAL (courier)
  '20602868495': { destino: 'GASTO_ADMIN', subcategoria: 'LICENCIA' },    // DIGITALZ PERU (facturación electrónica)
  '20605555153': { destino: 'GASTO_ADMIN', subcategoria: 'LICENCIA' },    // NUBE TECNOLOGICA (SaaS)
  '20611842920': { destino: 'GASTO_ADMIN', subcategoria: 'EQUIPO_PRUEBAS' }, // KREAR3D.COM
}


// ─── PARÁMETROS TRIBUTARIOS ────────────────────────────

/** Régimen con el que se dan de alta los años que aún no tengan parámetros. */
const REGIMEN = 'RMT' as const

/** UIT por año (D.S. del MEF). Se amplía cuando el MEF publique la siguiente. */
const UIT_POR_ANIO: Record<number, number> = {
  2024: 5150,
  2025: 5350,
  2026: 5350,
}

// ─── LECTURA DE UNA HOJA ───────────────────────────────

// Catálogos, desplazamiento de columnas y conversión de filas viven en
// `shared/utils/sire.ts`, compartidos con el pegado desde la web.
function leerHoja(ws: XLSX.WorkSheet, nombre: string): TablaSire | null {
  const filas = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null, blankrows: false }) as unknown[][]
  return tablaSire(nombre, filas)
}

type Comprobante = ComprobanteSire

const bitacora: BitacoraSire = { omitidos: [], avisos: [] }
const { omitidos, avisos } = bitacora

function clasificar(ruc: string | null) {
  const c = ruc ? CLASIFICACION_COMPRAS[ruc] : undefined
  if (!c) avisos.push(`proveedor ${ruc} sin clasificación; entra como ${SIRE_CLASIFICACION_POR_DEFECTO.destino}`)
  return c
}

// ─── LECTURA DE LOS ARCHIVOS ───────────────────────────

const comprobantes: Comprobante[] = []

for (const archivo of archivos) {
  const wb = XLSX.readFile(archivo)
  console.log(`\n=== ${archivo.split(/[\\/]/).pop()} ===`)

  for (const nombreHoja of wb.SheetNames) {
    const hoja = leerHoja(wb.Sheets[nombreHoja]!, nombreHoja)
    if (!hoja) { console.log(`  - ${nombreHoja}: sin datos reconocibles, se omite`); continue }

    const esVenta = normSire(nombreHoja).includes('venta')
    const antes = comprobantes.length

    hoja.filas.forEach((fila, i) => {
      const c = esVenta
        ? convertirVentaSire(hoja, fila, i + 2, bitacora)
        : convertirCompraSire(hoja, fila, i + 2, bitacora, clasificar)
      if (c) comprobantes.push(c)
    })

    console.log(
      `  - ${nombreHoja}: ${hoja.filas.length} filas → ${comprobantes.length - antes} comprobantes` +
      (hoja.shift ? ` (datos desplazados ${hoja.shift} columna)` : '')
    )
  }
}

// ─── RESUMEN ───────────────────────────────────────────

const soles = (n: number) => n.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

console.log('\n=== COMPROBANTES A IMPORTAR ===')
const porPeriodo = new Map<string, Comprobante[]>()
for (const c of comprobantes) {
  const clave = `${c.year}-${String(c.month).padStart(2, '0')}`
  porPeriodo.set(clave, [...(porPeriodo.get(clave) ?? []), c])
}

for (const [periodo, lista] of [...porPeriodo.entries()].sort()) {
  console.log(`\n${periodo}`)
  for (const c of lista.sort((a, b) => +a.fecha - +b.fecha)) {
    console.log(
      `  ${c.fecha.toISOString().slice(0, 10)}  ${c.tipoMovimiento.padEnd(6)} ` +
      `${(c.serie ?? '').padEnd(4)}-${(c.numero ?? '').padEnd(8)} ` +
      `${(c.razonSocial ?? '').slice(0, 32).padEnd(32)} ` +
      `base ${soles(c.baseImponible).padStart(10)}  IGV ${soles(c.igv).padStart(9)}  ` +
      `total ${soles(c.importeTotal).padStart(10)}  ${c.destinoTributario}` +
      (c.detraccion ? `  [detracción ${c.detraccionPorcentaje}% = S/ ${soles(c.detraccionMonto)}]` : '')
    )
  }
  const ventas = lista.filter(c => c.tipoMovimiento === 'VENTA')
  const compras = lista.filter(c => c.tipoMovimiento === 'COMPRA')
  const suma = (l: Comprobante[], f: (c: Comprobante) => number) => round2(l.reduce((s, c) => s + f(c), 0))
  console.log(
    `  → ventas: base ${soles(suma(ventas, c => c.baseImponible))} · IGV ${soles(suma(ventas, c => c.igv))} | ` +
    `compras: base ${soles(suma(compras, c => c.baseImponible))} · IGV ${soles(suma(compras, c => c.igv))} | ` +
    `IGV del mes ${soles(round2(suma(ventas, c => c.igv) - suma(compras, c => c.igv)))}`
  )
}

if (avisos.length) {
  console.log('\n=== AVISOS (revisar) ===')
  for (const a of avisos) console.log('  ! ' + a)
}
if (omitidos.length) {
  console.log('\n=== FILAS OMITIDAS ===')
  for (const o of omitidos) console.log('  - ' + o)
}

// ─── ESCRITURA ─────────────────────────────────────────

const prisma = new PrismaClient({
  adapter: new PrismaMariaDb(mariaPoolConfigFromDatabaseUrl(process.env.DATABASE_URL!)),
})

const empresa = await prisma.company.findFirst({ where: { ruc } })
if (!empresa) {
  console.error(`\nNo existe ninguna empresa con RUC ${ruc}.`)
  await prisma.$disconnect()
  process.exit(1)
}
console.log(`\nEmpresa destino: #${empresa.id} ${empresa.razonSocial} (${empresa.ruc})`)

if (!apply) {
  console.log('\nEnsayo: no se escribió nada. Añade --apply para importar de verdad.')
  await prisma.$disconnect()
  process.exit(0)
}

// Sin fila en `tax_parameters` la aplicación cae a los valores por defecto
// (UIT 5 150, RMT), que no son los del año que se está importando. Se crea lo
// que falte y no se toca lo que ya exista: los parámetros son del contribuyente.
for (const year of [...new Set(comprobantes.map(c => c.year))].sort()) {
  const existe = await prisma.taxParameter.findFirst({ where: { companyId: empresa.id, year } })
  if (existe) {
    console.log(`  = parámetros ${year} ya definidos (${existe.regimen}, UIT S/ ${existe.uit})`)
    continue
  }
  const uit = UIT_POR_ANIO[year]
  if (!uit) {
    console.warn(`  ! sin UIT conocida para ${year}: define los parámetros en /configuracion`)
    continue
  }
  await prisma.taxParameter.create({
    data: { companyId: empresa.id, year, regimen: REGIMEN, uit, igvPercent: 18 },
  })
  console.log(`  + parámetros ${year} creados (${REGIMEN}, UIT S/ ${uit})`)
}

let creados = 0
let repetidos = 0
let actualizados = 0

for (const c of comprobantes) {
  // Idempotencia: el mismo documento del mismo emisor no se duplica, así que
  // relanzar el script tras un fallo a medias es seguro.
  const yaExiste = await prisma.voucher.findFirst({
    where: {
      companyId: empresa.id,
      tipoMovimiento: c.tipoMovimiento as any,
      serie: c.serie,
      numero: c.numero,
      rucDni: c.rucDni,
    },
  })
  if (yaExiste) {
    if (!actualizar) {
      repetidos++
      console.log(`  = ya existía: ${c.origen}`)
      continue
    }
    // Solo los importes y la detracción: la clasificación tributaria y las
    // notas pueden haberse ajustado a mano desde la aplicación.
    await prisma.voucher.update({
      where: { id: yaExiste.id },
      data: {
        fecha: c.fecha,
        year: c.year,
        month: c.month,
        afectoIgv: c.afectoIgv,
        igvPercent: c.igvPercent,
        regimenIgv: c.regimenIgv as any,
        importeTotal: c.importeTotal,
        baseImponible: c.baseImponible,
        igv: c.igv,
        baseNoGravada: c.baseNoGravada,
      otrosCargos: c.otrosCargos,
        detraccion: c.detraccion,
        detraccionCodigo: c.detraccionCodigo,
        detraccionPorcentaje: c.detraccionPorcentaje,
        detraccionMonto: c.detraccionMonto,
      },
    })
    actualizados++
    console.log(`  ~ actualizado: ${c.origen}`)
    continue
  }

  let partyId: number | null = null
  if (c.rucDni && c.razonSocial) {
    const party = await prisma.party.upsert({
      where: {
        companyId_tipoDocumento_numeroDocumento: {
          companyId: empresa.id,
          tipoDocumento: c.tipoDocumento as any,
          numeroDocumento: c.rucDni,
        },
      },
      create: {
        companyId: empresa.id,
        tipoDocumento: c.tipoDocumento as any,
        numeroDocumento: c.rucDni,
        razonSocial: c.razonSocial,
      },
      update: {},
    })
    partyId = party.id
  }

  await prisma.voucher.create({
    data: {
      companyId: empresa.id,
      year: c.year,
      month: c.month,
      fecha: c.fecha,
      tipoMovimiento: c.tipoMovimiento as any,
      tipoComprobante: c.tipoComprobante as any,
      serie: c.serie,
      numero: c.numero,
      partyId,
      rucDni: c.rucDni,
      razonSocial: c.razonSocial,
      afectoIgv: c.afectoIgv,
      igvPercent: c.igvPercent,
      regimenIgv: c.regimenIgv as any,
      importeTotal: c.importeTotal,
      baseImponible: c.baseImponible,
      igv: c.igv,
      baseNoGravada: c.baseNoGravada,
      otrosCargos: c.otrosCargos,
      // Los importes son los que SUNAT ya tiene declarados: recalcularlos desde
      // el total movería céntimos.
      modoManual: true,
      medioPago: 'TRANSFERENCIA',
      estadoPago: 'PAGADO',
      destinoTributario: c.destinoTributario as any,
      subcategoria: c.subcategoria as any,
      deducibleIr: c.destinoTributario !== 'NO_DEDUCIBLE',
      creditoFiscalIgv: c.creditoFiscalIgv,
      detraccion: c.detraccion,
      detraccionCodigo: c.detraccionCodigo,
      detraccionPorcentaje: c.detraccionPorcentaje,
      detraccionMonto: c.detraccionMonto,
      observacion: c.observacion,
    },
  })
  creados++
}

console.log(
  `\nImportados ${creados} comprobantes` +
  (actualizados ? `, actualizados ${actualizados}` : '') +
  (repetidos ? `, ${repetidos} ya existían` : '') + '.'
)
await prisma.$disconnect()
