/* Piezas compartidas del gate: raíz, contrato de comandos y órdenes (02CA-1).
 * [por que] Extraído de gate.mjs por la regla de 300 líneas: lo usan el mando, el autogate y los
 * sellos, y es lo único que lee la config privada del proyecto. */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rutaConfigPrivada } from '../../../shared/rutas.mjs';

export const RAIZ = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
export const CLAVES_COMANDOS = ['gate', 'test-archivo', 'typecheck', 'build'];

/* Orden del autogate con la tarea de la sesión detrás. [por que 10AA-3] El contrato
 * de la ficha (`npm run gate:check`) no puede saber qué tarea se está cerrando, y sin
 * el id el gate del proyecto aborta o analiza contra una tarea que no existe: el
 * autogate no podía pasar nunca en proyecto-h ni en proyecto-g. Con npm hace falta el
 * separador `--` para que el id llegue al script y no a npm. */
export function ordenAutogate(comando, tarea) {
  if (!tarea) return comando;
  return /^npm(\.cmd)?\s+run\s/.test(comando) ? `${comando} -- ${tarea}` : `${comando} ${tarea}`;
}

/* Valida el bloque `comandos` de una entrada del registro. `null` en una clave
 * significa «no aplica» (p. ej. test-archivo sin filtro posible). */
export function leerComandos(bloque) {
  if (bloque === undefined) return { error: 'sin contrato de comandos en registro.json (campo comandos)' };
  if (typeof bloque !== 'object' || bloque === null || Array.isArray(bloque)) {
    return { error: 'comandos debe ser un objeto' };
  }
  for (const [clave, valor] of Object.entries(bloque)) {
    if (!CLAVES_COMANDOS.includes(clave)) return { error: `comandos: clave desconocida '${clave}'` };
    if (valor !== null && (typeof valor !== 'string' || valor.trim() === '')) {
      return { error: `comandos.${clave} debe ser un texto no vacío o null` };
    }
  }
  return { comandos: bloque };
}

/* Entrada del proyecto en registro.json, o undefined si no existe. */
export function leerEntrada(id, raiz = RAIZ) {
  const registro = JSON.parse(readFileSync(rutaConfigPrivada('registro.json', raiz), 'utf8'));
  return registro.proyectos.find((x) => x.id === id);
}

/* Argumentos de `gate`: <id>, exactamente uno de --inicio / --cierre y, opcionales,
 * --forzar, --local, --tarea <ID> y --desde HEAD (solo con --inicio). */
export function parsearArgsGate(argv) {
  const [id, ...resto] = argv;
  if (!id || id.startsWith('--')) return { error: 'falta <id> del proyecto' };
  const conocidas = ['--inicio', '--cierre', '--forzar', '--local'];
  // [por que] Las opciones con valor se saltan junto a su valor, o el valor se tomaría por opción desconocida.
  const conValor = ['--tarea', '--desde'];
  const extra = resto.filter((a, i) => !conocidas.includes(a) && !conValor.includes(a) && !conValor.includes(resto[i - 1]));
  if (extra.length) return { error: `opción no reconocida: ${extra[0]}` };
  const inicio = resto.includes('--inicio');
  const cierre = resto.includes('--cierre');
  if (inicio === cierre) return { error: 'elige exactamente uno: --inicio o --cierre' };
  const iTarea = resto.indexOf('--tarea');
  const tarea = iTarea >= 0 ? resto[iTarea + 1] : undefined;
  if (iTarea >= 0 && (!tarea || tarea.startsWith('--'))) return { error: '--tarea necesita un <ID>' };
  const iDesde = resto.indexOf('--desde');
  const desde = iDesde >= 0 ? resto[iDesde + 1] : undefined;
  if (iDesde >= 0 && (!desde || desde.startsWith('--'))) return { error: '--desde necesita un valor (HEAD)' };
  if (desde !== undefined && desde !== 'HEAD') return { error: `--desde solo admite HEAD, no '${desde}'` };
  // [por que] El cierre compara contra la base ya guardada: una base de HEAD solo se fija al empezar.
  if (desde && cierre) return { error: '--desde HEAD solo vale con --inicio: el cierre compara con la base guardada' };
  // [por que] El export de HEAD vive en la 89; la emergencia --local analiza aquí y no tiene de dónde sacarlo.
  if (desde && resto.includes('--local')) return { error: '--desde HEAD no admite --local: el export vive en la 89' };
  return {
    id,
    modo: inicio ? 'inicio' : 'cierre',
    forzar: resto.includes('--forzar'),
    local: resto.includes('--local'),
    tarea,
    desde,
  };
}
