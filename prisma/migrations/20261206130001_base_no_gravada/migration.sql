-- Parte sin IGV (exonerada, inafecta o no gravada) de un comprobante que
-- también tiene parte gravada: la boleta del supermercado que lleva fruta junto
-- a productos con IGV. SUNAT la declara en la casilla 120 (compras) o 105/109
-- (ventas); sumada a la base, inflaba la 107/100.
--
-- A partir de ahora:
--   importeTotal = baseImponible + igv + baseNoGravada + otrosCargos.
-- Los comprobantes ya guardados quedan en 0, que es lo que valían hasta hoy.

-- AlterTable
ALTER TABLE `vouchers`
  ADD COLUMN `baseNoGravada` DECIMAL(12, 2) NOT NULL DEFAULT 0.00;
