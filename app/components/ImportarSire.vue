<template>
  <UiModal :model-value="modelValue" title="Pegar desde SUNAT (SIRE)" size="xl" @update:model-value="cerrar">
    <div class="space-y-4">
      <template v-if="!vista">
        <p class="text-sm text-content-soft">
          En el SIRE abre la propuesta del Registro de Ventas o de Compras, selecciona la tabla
          <strong>con su fila de títulos</strong>, cópiala y pégala aquí. El sistema reconoce si son ventas o compras,
          omite los comprobantes dados de baja y los que ya estén registrados.
        </p>
        <textarea
          v-model="texto"
          class="input-field h-64 font-mono text-xs"
          placeholder="Inc.&#9;Des. Per.&#9;Fecha de emisión&#9;…"
          spellcheck="false"
        />
      </template>

      <template v-else>
        <div class="flex flex-wrap items-center gap-3 text-sm">
          <span class="rounded-full px-3 py-1 font-semibold"
            :class="vista.tipoMovimiento === 'VENTA'
              ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200'
              : 'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-200'">
            Detectado: {{ vista.tipoMovimiento === 'VENTA' ? 'Ventas' : 'Compras' }}
          </span>
          <span class="text-content-soft">
            {{ nuevas.length }} nuevas · {{ vista.filas.length - nuevas.length }} ya registradas ·
            {{ vista.omitidos.length }} omitidas
          </span>
        </div>

        <div v-if="vista.creados" class="rounded-lg border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-800 dark:border-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-200">
          Se importaron {{ vista.creados }} comprobantes.
        </div>

        <div class="overflow-x-auto rounded-lg border border-line">
          <table class="w-full text-xs">
            <thead class="bg-surface-muted text-left text-content-muted">
              <tr>
                <th class="px-3 py-2">Estado</th>
                <th class="px-3 py-2">Fecha</th>
                <th class="px-3 py-2">Comprobante</th>
                <th class="px-3 py-2">{{ vista.tipoMovimiento === 'VENTA' ? 'Cliente' : 'Proveedor' }}</th>
                <th v-if="vista.tipoMovimiento === 'COMPRA'" class="px-3 py-2">Destino</th>
                <th class="px-3 py-2 text-right">Base</th>
                <th class="px-3 py-2 text-right">IGV</th>
                <th class="px-3 py-2 text-right">Total</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="f in vista.filas" :key="`${f.serie}-${f.numero}-${f.rucDni}`"
                class="border-t border-line" :class="{ 'opacity-50': f.estado === 'REGISTRADO' && !f.creado }">
                <td class="px-3 py-2 whitespace-nowrap">
                  <span v-if="f.creado" class="text-emerald-700 dark:text-emerald-300">Importado</span>
                  <span v-else-if="f.estado === 'REGISTRADO'" class="text-content-muted">Ya registrado</span>
                  <span v-else class="font-semibold text-brand-600">Nuevo</span>
                </td>
                <td class="px-3 py-2 whitespace-nowrap">{{ f.fecha }}</td>
                <td class="px-3 py-2 whitespace-nowrap">
                  {{ NOMBRES_COMPROBANTE[f.tipoComprobante] || f.tipoComprobante }} {{ f.serie }}-{{ f.numero }}
                  <span v-if="f.regimenIgv === 'LEY_31556'"
                    class="mt-1 block font-semibold text-amber-700 dark:text-amber-300"
                    title="Tasa reducida de la Ley 31556 para restaurantes, hoteles y alojamientos MYPE">
                    Restaurante/hotel · IGV {{ f.igvPercent }}%
                  </span>
                </td>
                <td class="px-3 py-2">
                  <div>{{ f.razonSocial }}</div>
                  <div class="text-content-muted">{{ f.rucDni }}</div>
                </td>
                <td v-if="vista.tipoMovimiento === 'COMPRA'" class="px-3 py-2">
                  <template v-if="f.estado === 'NUEVO' && f.rucDni && clasificacion[f.rucDni] && !vista.creados">
                    <select v-model="clasificacion[f.rucDni]!.destino" class="select-field py-1 text-xs"
                      @change="clasificacion[f.rucDni]!.subcategoria = 'OTRO'">
                      <option v-for="d in DESTINOS_COMPRA" :key="d" :value="d">{{ NOMBRES_DESTINO[d] }}</option>
                    </select>
                    <select v-model="clasificacion[f.rucDni]!.subcategoria" class="select-field mt-1 py-1 text-xs">
                      <option v-for="s in getSubcategoriasPorDestino(clasificacion[f.rucDni]!.destino)" :key="s" :value="s">
                        {{ NOMBRES_SUBCATEGORIA[s] || s }}
                      </option>
                    </select>
                    <span v-if="f.proveedorNuevo" class="mt-1 block text-amber-700 dark:text-amber-300">Proveedor nuevo: elige el destino</span>
                    <span v-else class="mt-1 block text-content-muted">Como tu última compra a este proveedor</span>
                  </template>
                  <template v-else>
                    {{ NOMBRES_DESTINO[f.destinoTributario] || f.destinoTributario }}
                    <span class="block text-content-muted">{{ NOMBRES_SUBCATEGORIA[f.subcategoria] || f.subcategoria }}</span>
                  </template>
                </td>
                <td class="px-3 py-2 text-right tabular-nums">{{ formatMoney(f.baseImponible) }}</td>
                <td class="px-3 py-2 text-right tabular-nums">{{ formatMoney(f.igv) }}</td>
                <td class="px-3 py-2 text-right tabular-nums">
                  {{ formatMoney(f.importeTotal) }}
                  <span v-if="f.baseNoGravada" class="block text-content-muted" title="Parte sin IGV (exonerada o inafecta): casilla 120 en compras">
                    incl. {{ formatMoney(f.baseNoGravada) }} sin IGV
                  </span>
                  <span v-if="f.otrosCargos" class="block text-content-muted" title="ICBPER, recargos u otros tributos y cargos: en el total, sin IGV">
                    incl. {{ formatMoney(f.otrosCargos) }} otros cargos
                  </span>
                </td>
              </tr>
              <tr v-if="!vista.filas.length">
                <td colspan="8" class="px-3 py-4 text-center text-content-muted">No hay comprobantes con importe en lo pegado.</td>
              </tr>
            </tbody>
            <tfoot v-if="nuevas.length && !vista.creados" class="border-t border-line font-semibold">
              <tr>
                <td :colspan="vista.tipoMovimiento === 'COMPRA' ? 5 : 4" class="px-3 py-2">Total a importar</td>
                <td class="px-3 py-2 text-right tabular-nums">{{ formatMoney(vista.totales.baseImponible) }}</td>
                <td class="px-3 py-2 text-right tabular-nums">{{ formatMoney(vista.totales.igv) }}</td>
                <td class="px-3 py-2 text-right tabular-nums">{{ formatMoney(vista.totales.importeTotal) }}</td>
              </tr>
            </tfoot>
          </table>
        </div>

        <details v-if="vista.omitidos.length" class="text-xs text-content-soft">
          <summary class="cursor-pointer">Filas omitidas ({{ vista.omitidos.length }})</summary>
          <ul class="mt-1 list-disc pl-5"><li v-for="o in vista.omitidos" :key="o">{{ o }}</li></ul>
        </details>
        <details v-if="vista.avisos.length" open class="text-xs text-amber-700 dark:text-amber-300">
          <summary class="cursor-pointer">Para revisar ({{ vista.avisos.length }})</summary>
          <ul class="mt-1 list-disc pl-5"><li v-for="a in vista.avisos" :key="a">{{ a }}</li></ul>
        </details>
      </template>

      <p v-if="error" class="rounded-lg bg-rose-50 p-3 text-sm text-rose-700 dark:bg-rose-900/30 dark:text-rose-200">{{ error }}</p>
    </div>

    <template #footer>
      <div class="flex justify-end gap-2">
        <template v-if="!vista">
          <button type="button" class="btn-secondary" @click="cerrar(false)">Cancelar</button>
          <button type="button" class="btn-primary" :disabled="!texto.trim() || cargando" @click="revisar">
            {{ cargando ? 'Leyendo…' : 'Revisar' }}
          </button>
        </template>
        <template v-else-if="vista.creados || !nuevas.length">
          <button type="button" class="btn-secondary" @click="reiniciar">Pegar otra tabla</button>
          <button type="button" class="btn-primary" @click="cerrar(false)">Cerrar</button>
        </template>
        <template v-else>
          <button type="button" class="btn-secondary" :disabled="cargando" @click="reiniciar">Volver</button>
          <button type="button" class="btn-primary" :disabled="cargando" @click="importar">
            {{ cargando ? 'Importando…' : `Importar ${nuevas.length} ${nuevas.length === 1 ? 'nuevo' : 'nuevos'}` }}
          </button>
        </template>
      </div>
    </template>
  </UiModal>
</template>

<script setup lang="ts">
defineProps<{ modelValue: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [value: boolean]; importado: [] }>()

const { formatMoney, getSubcategoriasPorDestino, NOMBRES_DESTINO, NOMBRES_SUBCATEGORIA, NOMBRES_COMPROBANTE } =
  useTaxCalculations()

const DESTINOS_COMPRA = ['COSTO_VENTAS', 'GASTO_ADMIN', 'GASTO_VENTA', 'NO_DEDUCIBLE']

interface FilaVista {
  fecha: string
  tipoComprobante: string
  serie: string | null
  numero: string | null
  rucDni: string | null
  razonSocial: string | null
  baseImponible: number
  igv: number
  baseNoGravada: number
  otrosCargos: number
  importeTotal: number
  destinoTributario: string
  subcategoria: string
  regimenIgv: string
  igvPercent: number
  estado: 'NUEVO' | 'REGISTRADO'
  proveedorNuevo: boolean
  creado?: boolean
}

interface Vista {
  tipoMovimiento: 'VENTA' | 'COMPRA'
  filas: FilaVista[]
  omitidos: string[]
  avisos: string[]
  totales: { baseImponible: number; igv: number; importeTotal: number }
  creados: number
}

const texto = ref('')
const vista = ref<Vista | null>(null)
const cargando = ref(false)
const error = ref('')
/** Lo que el usuario elige para cada proveedor nuevo, por RUC. */
const clasificacion = reactive<Record<string, { destino: string; subcategoria: string }>>({})

const nuevas = computed(() => vista.value?.filas.filter(f => f.estado === 'NUEVO') ?? [])

async function enviar(confirmar: boolean) {
  error.value = ''
  cargando.value = true
  try {
    vista.value = await $fetch<Vista>('/api/import/sire', {
      method: 'POST',
      body: { texto: texto.value, confirmar, clasificacion },
    })
    for (const f of vista.value.filas) {
      if (vista.value.tipoMovimiento === 'COMPRA' && f.rucDni && !clasificacion[f.rucDni]) {
        clasificacion[f.rucDni] = { destino: f.destinoTributario, subcategoria: f.subcategoria }
      }
    }
    if (confirmar) emit('importado')
  } catch (e: any) {
    error.value = e.data?.message || 'No se pudo leer la tabla'
  } finally {
    cargando.value = false
  }
}

const revisar = () => enviar(false)
const importar = () => enviar(true)

function reiniciar() {
  vista.value = null
  texto.value = ''
  error.value = ''
  for (const k of Object.keys(clasificacion)) delete clasificacion[k]
}

function cerrar(abierto: boolean) {
  if (abierto) return
  emit('update:modelValue', false)
  reiniciar()
}
</script>
