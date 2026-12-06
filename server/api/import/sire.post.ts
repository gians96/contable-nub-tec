import type { DestinoTributario, Subcategoria } from '@prisma/client'
import {
  parsearSire,
  claveComprobanteSire,
  SIRE_CLASIFICACION_POR_DEFECTO,
  type ComprobanteSire,
} from '../../../shared/utils/sire'

/**
 * Importa la propuesta del SIRE pegada desde el portal de SUNAT.
 *
 * Body: `{ texto, confirmar?, clasificacion? }`.
 * - Sin `confirmar` no escribe nada: devuelve cada fila con su estado, para
 *   que el usuario la revise antes.
 * - `clasificacion` es `{ [rucProveedor]: { destino, subcategoria } }`: lo que
 *   el usuario eligió en la vista previa para los proveedores nuevos.
 *
 * Volver a pegar el mes entero es seguro: un comprobante que ya está
 * registrado no se vuelve a crear.
 */

type Estado = 'NUEVO' | 'REGISTRADO'

interface Clasificacion {
  destino: string
  subcategoria: string
  deducibleIr?: boolean
}

const DESTINOS_COMPRA = new Set(['COSTO_VENTAS', 'GASTO_ADMIN', 'GASTO_VENTA', 'NO_DEDUCIBLE'])

/**
 * La clave sin ceros a la izquierda en el número: un comprobante digitado a
 * mano como «F001-123» es el mismo que SUNAT informa como «F001-00000123».
 */
function claveLaxa(c: Parameters<typeof claveComprobanteSire>[0]): string {
  return claveComprobanteSire({
    ...c,
    serie: c.serie?.trim().toUpperCase() ?? null,
    numero: c.numero?.trim().replace(/^0+(?=.)/, '') ?? null,
    rucDni: c.rucDni?.trim() ?? null,
  })
}

export default defineEventHandler(async (event) => {
  const ctx = requireCtx(event)
  const body = await readBody(event)
  const texto = String(body?.texto ?? '')
  if (!texto.trim()) {
    throw createError({ statusCode: 400, message: 'Pega la tabla del SIRE' })
  }

  const r = parsearSire(texto)
  if (r.error || !r.tipoMovimiento) {
    throw createError({ statusCode: 400, message: r.error ?? 'No se pudo leer la tabla' })
  }
  const tipoMovimiento = r.tipoMovimiento

  // ─── Ya registrados ──────────────────────────────────
  const series = [...new Set(r.comprobantes.map(c => c.serie).filter((s): s is string => !!s))]
  const existentes = series.length
    ? await ctx.db.voucher.findMany({
        where: { tipoMovimiento, serie: { in: series } },
        select: { tipoMovimiento: true, tipoComprobante: true, serie: true, numero: true, rucDni: true },
      })
    : []
  const registrados = new Set(existentes.map(claveLaxa))

  // ─── Clasificación de compras ────────────────────────
  // SUNAT no dice para qué se compró. Se repite lo que el usuario decidió la
  // última vez para ese proveedor; solo los nuevos hay que clasificarlos.
  const historial = new Map<string, Clasificacion>()
  if (tipoMovimiento === 'COMPRA') {
    const rucs = [...new Set(r.comprobantes.map(c => c.rucDni).filter((s): s is string => !!s))]
    const previos = rucs.length
      ? await ctx.db.voucher.findMany({
          where: { tipoMovimiento: 'COMPRA', rucDni: { in: rucs } },
          select: { rucDni: true, destinoTributario: true, subcategoria: true, deducibleIr: true },
          orderBy: [{ fecha: 'desc' }, { id: 'desc' }],
        })
      : []
    for (const v of previos) {
      if (v.rucDni && !historial.has(v.rucDni)) {
        historial.set(v.rucDni, {
          destino: v.destinoTributario,
          subcategoria: v.subcategoria,
          deducibleIr: v.deducibleIr,
        })
      }
    }
  }

  const elegida = (ruc: string | null): Clasificacion | undefined => {
    const c = ruc ? body?.clasificacion?.[ruc] : undefined
    if (!c || !DESTINOS_COMPRA.has(c.destino)) return undefined
    return { destino: c.destino, subcategoria: c.subcategoria || 'OTRO' }
  }

  const filas = r.comprobantes.map((c) => {
    let clasificacion: Clasificacion | undefined
    let proveedorNuevo = false
    if (tipoMovimiento === 'COMPRA') {
      const previa = c.rucDni ? historial.get(c.rucDni) : undefined
      proveedorNuevo = !previa
      clasificacion = elegida(c.rucDni) ?? previa ?? SIRE_CLASIFICACION_POR_DEFECTO
    }
    const comprobante: ComprobanteSire = clasificacion
      ? {
          ...c,
          destinoTributario: clasificacion.destino,
          subcategoria: clasificacion.subcategoria,
          creditoFiscalIgv: c.creditoFiscalIgv && clasificacion.destino !== 'NO_DEDUCIBLE',
        }
      : c
    const estado: Estado = registrados.has(claveLaxa(c)) ? 'REGISTRADO' : 'NUEVO'
    return {
      comprobante,
      estado,
      proveedorNuevo,
      deducibleIr: clasificacion?.deducibleIr ?? comprobante.destinoTributario !== 'NO_DEDUCIBLE',
    }
  })

  const nuevos = filas.filter(f => f.estado === 'NUEVO')
  const totales = {
    baseImponible: round2(nuevos.reduce((s, f) => s + f.comprobante.baseImponible, 0)),
    igv: round2(nuevos.reduce((s, f) => s + f.comprobante.igv, 0)),
    importeTotal: round2(nuevos.reduce((s, f) => s + f.comprobante.importeTotal, 0)),
  }

  const respuesta = {
    tipoMovimiento,
    filas: filas.map(f => ({
      ...f.comprobante,
      fecha: f.comprobante.fecha.toISOString().slice(0, 10),
      estado: f.estado,
      proveedorNuevo: f.proveedorNuevo,
    })),
    omitidos: r.omitidos,
    avisos: r.avisos,
    totales,
    creados: 0,
  }

  if (!body?.confirmar || nuevos.length === 0) return respuesta

  // ─── Escritura ───────────────────────────────────────
  const porAnio = new Map<number, number>()
  for (const f of nuevos) porAnio.set(f.comprobante.year, (porAnio.get(f.comprobante.year) ?? 0) + 1)
  for (const [anio, n] of porAnio) await assertCupoVouchers(event, ctx, anio, n)

  // Mismas reglas que el alta manual: un comprobante que no las pasa no entra.
  for (const { comprobante: c } of nuevos) {
    const { valid, errors } = validateVoucherInput({ ...c, modoManual: true })
    if (!valid) {
      throw createError({ statusCode: 400, message: `${c.serie}-${c.numero}: ${errors.join('. ')}` })
    }
  }

  // Sin transacción: el cliente acotado no la expone. Si algo falla a medias,
  // volver a importar es seguro porque lo ya creado sale como registrado.
  const partes = new Map<string, number>()
  let creados = 0
  for (const { comprobante: c, deducibleIr } of nuevos) {
    let partyId: number | null = null
    if (c.rucDni && c.razonSocial && c.tipoDocumento !== 'OTRO') {
      const clave = `${c.tipoDocumento}|${c.rucDni}`
      partyId = partes.get(clave) ?? null
      if (partyId == null) {
        const party = await ctx.db.party.upsert({
          where: {
            companyId_tipoDocumento_numeroDocumento: {
              companyId: ctx.companyId,
              tipoDocumento: c.tipoDocumento as any,
              numeroDocumento: c.rucDni,
            },
          },
          create: {
            companyId: ctx.companyId,
            tipoDocumento: c.tipoDocumento as any,
            numeroDocumento: c.rucDni,
            razonSocial: c.razonSocial,
          },
          update: {},
        })
        partyId = party.id
        partes.set(clave, party.id)
      }
    }

    await ctx.db.voucher.create({
      data: {
        companyId: ctx.companyId,
        year: c.year,
        month: c.month,
        fecha: c.fecha,
        tipoMovimiento: c.tipoMovimiento,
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
        // La base y el IGV son los que SUNAT ya tiene: recalcularlos desde el
        // total movería céntimos.
        modoManual: true,
        medioPago: 'TRANSFERENCIA',
        estadoPago: 'PAGADO',
        destinoTributario: c.destinoTributario as DestinoTributario,
        subcategoria: c.subcategoria as Subcategoria,
        deducibleIr,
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

  await registrarAuditoria(
    event, 'CREAR', 'Voucher', null,
    `Importación SIRE ${tipoMovimiento === 'VENTA' ? 'ventas' : 'compras'}: ${creados} comprobantes · S/ ${totales.importeTotal.toFixed(2)}`,
    { claves: nuevos.map(f => claveComprobanteSire(f.comprobante)) }
  )

  return {
    ...respuesta,
    filas: respuesta.filas.map(f => ({ ...f, estado: 'REGISTRADO' as Estado, creado: f.estado === 'NUEVO' })),
    creados,
  }
})
