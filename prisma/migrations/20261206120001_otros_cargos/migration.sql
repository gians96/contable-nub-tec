-- ICBPER, recargos y otros tributos o cargos del comprobante (columna «Otros
-- Trib/Cargos» del SIRE). Van en el importe total pero no en la base ni en el
-- IGV, así que no pueden sumarse a la base sin falsear las casillas del 0621.
--
-- A partir de ahora: importeTotal = baseImponible + igv + otrosCargos.
-- Los comprobantes ya guardados quedan en 0, que es lo que valían hasta hoy.

-- AlterTable
ALTER TABLE `vouchers`
  ADD COLUMN `otrosCargos` DECIMAL(12, 2) NOT NULL DEFAULT 0.00;
