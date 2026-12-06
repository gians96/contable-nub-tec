import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parsearSire, deducirIgvSire } from '../shared/utils/sire'
import { round2, resumirMes } from '../shared/utils/tax'

// Copiados tal cual de la tabla del portal SIRE (RVIE y RCE, octubre 2026).
const fixture = (nombre: string) => readFileSync(join(import.meta.dir, 'fixtures', nombre), 'utf8')
const ventas = fixture('sire-ventas-pegado.txt')
const compras = fixture('sire-compras-pegado.txt')
const suma = (xs: number[]) => round2(xs.reduce((s, x) => s + x, 0))

describe('parsearSire: ventas pegadas', () => {
  const r = parsearSire(ventas)

  test('reconoce el registro de ventas', () => {
    expect(r.error).toBeUndefined()
    expect(r.tipoMovimiento).toBe('VENTA')
  })

  test('omite la factura dada de baja e importa la activa', () => {
    expect(r.comprobantes).toHaveLength(1)
    expect(r.omitidos.join('\n')).toContain('dado de baja')
    const c = r.comprobantes[0]!
    expect(c).toMatchObject({
      tipoComprobante: 'FACTURA', serie: 'FF01', numero: '00000002',
      rucDni: '20607431419', razonSocial: 'MAGIC CRAFTS E.I.R.L.', tipoDocumento: 'RUC',
      baseImponible: 63.56, igv: 11.44, importeTotal: 75, regimenIgv: 'GENERAL', igvPercent: 18,
      year: 2026, month: 10, detraccion: false,
    })
    expect(c.fecha.toISOString().slice(0, 10)).toBe('2026-10-05')
    expect(c.observacion).toContain('CAR 1076251607701FF010000000002')
  })
})

describe('parsearSire: compras pegadas', () => {
  const r = parsearSire(compras)

  test('reconoce el registro de compras y lee las seis', () => {
    expect(r.error).toBeUndefined()
    expect(r.tipoMovimiento).toBe('COMPRA')
    expect(r.comprobantes).toHaveLength(6)
    expect(r.omitidos).toHaveLength(0)
  })

  test('cuadra con los totales de SUNAT', () => {
    expect(suma(r.comprobantes.map(c => c.baseImponible))).toBe(314.81)
    expect(suma(r.comprobantes.map(c => c.igv))).toBe(56.67)
    expect(suma(r.comprobantes.map(c => c.importeTotal))).toBe(371.48)
    expect(r.comprobantes.every(c => c.creditoFiscalIgv && !c.detraccion)).toBe(true)
  })

  test('primera compra', () => {
    expect(r.comprobantes[0]).toMatchObject({
      serie: 'F805', numero: '00037969', rucDni: '20112273922', month: 10,
      baseImponible: 11.78, igv: 2.12, destinoTributario: 'GASTO_ADMIN',
    })
  })

  test('pegar lo mismo dos veces no duplica', () => {
    const doble = parsearSire(compras + compras.split('\n').slice(1).join('\n'))
    expect(doble.comprobantes).toHaveLength(6)
    expect(doble.omitidos.filter(o => o.includes('repetido'))).toHaveLength(6)
  })
})

describe('parsearSire: texto que no es del SIRE', () => {
  test('lo rechaza con un mensaje', () => {
    expect(parsearSire('hola\tmundo').error).toBeTruthy()
  })
})

describe('deducirIgvSire: tasa de restaurantes (Ley 31556)', () => {
  test('18% general', () => {
    expect(deducirIgvSire(11.78, 2.12)).toMatchObject({ regimenIgv: 'GENERAL', igvPercent: 18 })
  })
  test('10% de restaurante, también en consumos pequeños', () => {
    expect(deducirIgvSire(18.18, 1.82)).toMatchObject({ regimenIgv: 'LEY_31556', igvPercent: 10 })
    expect(deducirIgvSire(45.45, 4.55)).toMatchObject({ regimenIgv: 'LEY_31556', igvPercent: 10 })
    expect(deducirIgvSire(0.91, 0.09)).toMatchObject({ regimenIgv: 'LEY_31556', igvPercent: 10 })
    expect(deducirIgvSire(0.10, 0.01)).toMatchObject({ regimenIgv: 'LEY_31556', igvPercent: 10 })
  })
  test('12% desde 2027', () => {
    expect(deducirIgvSire(17.86, 2.14)).toMatchObject({ regimenIgv: 'LEY_31556', igvPercent: 12 })
  })
  test('sin IGV es exonerado', () => {
    expect(deducirIgvSire(50, 0)).toMatchObject({ regimenIgv: 'EXONERADO', afectoIgv: false })
  })
})

describe('parsearSire: compra a un restaurante', () => {
  // Misma tabla de compras con la primera fila cambiada a un consumo de S/ 50 al 10%.
  const texto = compras.replace(
    /11\.78\t2\.12(\t0\.00){8}\t13\.90/,
    '45.45\t4.55\t0.00\t0.00\t0.00\t0.00\t0.00\t0.00\t0.00\t0.00\t50.00',
  )
  const r = parsearSire(texto)

  test('entra con la tasa reducida, crédito fiscal y aviso de casillas', () => {
    expect(r.comprobantes[0]).toMatchObject({
      regimenIgv: 'LEY_31556', igvPercent: 10, baseImponible: 45.45, igv: 4.55,
      importeTotal: 50, creditoFiscalIgv: true,
    })
    expect(r.comprobantes.slice(1).every(c => c.regimenIgv === 'GENERAL')).toBe(true)
    expect(r.avisos.join('\n')).toContain('156/157')
  })
})

describe('parsearSire: compra con «Otros Trib/Cargos»', () => {
  // Noviembre 2026: SIGDELO trae S/ 2.04 de otros cargos fuera de la base y del IGV.
  const r = parsearSire(fixture('sire-compras-otros-cargos.txt'))

  test('el total cuadra con el de SUNAT y la base y el IGV no cambian', () => {
    expect(r.comprobantes).toHaveLength(4)
    const sigdelo = r.comprobantes.find(c => c.rucDni === '20538225763')!
    expect(sigdelo).toMatchObject({
      serie: 'FT02', numero: '00017134',
      baseImponible: 33.7, igv: 6.06, otrosCargos: 2.04, importeTotal: 41.8,
      regimenIgv: 'GENERAL', igvPercent: 18,
    })
    expect(round2(sigdelo.baseImponible + sigdelo.igv + sigdelo.otrosCargos)).toBe(sigdelo.importeTotal)
    expect(r.comprobantes.filter(c => c !== sigdelo).every(c => c.otrosCargos === 0)).toBe(true)
    expect(suma(r.comprobantes.map(c => c.importeTotal))).toBe(102.68)
    // Ya no queda ningún descuadre que avisar.
    expect(r.avisos.filter(a => a.includes('total SUNAT'))).toHaveLength(0)
  })
})

describe('compra mixta de supermercado (parte con IGV y parte exonerada)', () => {
  // Tottus FB55-26977, octubre 2026: S/ 40.50 gravados + 7.29 de IGV + 6.54 sin IGV (fruta, verdura…).
  const texto = compras.replace(
    /11\.78\t2\.12(\t0\.00){8}\t13\.90/,
    '40.50\t7.29\t0.00\t0.00\t0.00\t0.00\t6.54\t0.00\t0.00\t0.00\t54.33',
  )
  const r = parsearSire(texto)
  const tottus = r.comprobantes[0]!

  test('separa la parte sin IGV de la base gravada', () => {
    expect(tottus).toMatchObject({
      baseImponible: 40.5, igv: 7.29, baseNoGravada: 6.54, otrosCargos: 0, importeTotal: 54.33,
      regimenIgv: 'GENERAL', igvPercent: 18, creditoFiscalIgv: true,
    })
    expect(r.avisos.filter(a => a.includes('total SUNAT'))).toHaveLength(0)
  })

  test('en el resumen va a la casilla 120 y sigue siendo gasto', () => {
    const vouchers = r.comprobantes.map(c => ({ ...c, deducibleIr: true }))
    const resumen = resumirMes(vouchers, 2026, 10)
    // 107 = gravadas de las seis compras, sin la parte exonerada de Tottus.
    expect(resumen.baseComprasGravadas).toBe(round2(314.81 - 11.78 + 40.5))
    expect(resumen.igvComprasGravadas).toBe(round2(56.67 - 2.12 + 7.29))
    expect(resumen.comprasInternasNoGravadas).toBe(6.54)
    expect(resumen.comprasNoGravadas).toBe(0)
    // Para renta la compra entera es gasto.
    expect(resumen.gastoAdministracion).toBe(round2(314.81 - 11.78 + 40.5 + 6.54))
  })

  test('una compra entera sin IGV va a la 120, no a la 113', () => {
    const resumen = resumirMes([{
      tipoMovimiento: 'COMPRA', baseImponible: 30, igv: 0, importeTotal: 30, afectoIgv: false,
      regimenIgv: 'EXONERADO', creditoFiscalIgv: false, destinoTributario: 'GASTO_ADMIN',
    }], 2026, 10)
    expect(resumen.comprasInternasNoGravadas).toBe(30)
    expect(resumen.comprasNoGravadas).toBe(0)
  })
})
