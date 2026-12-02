/* Autogate remoto del gate: decisión, réplica y orden en la 89 (02CA-1).
 * [por que] Extraído de gate.mjs por la regla de 300 líneas: el autogate corre en la VPS por la
 * misma vía que los tests (cm-heavy, réplica) y no debe mezclarse con el mando del portátil. */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cargarTaller, dirRemotoDe, ejecutarEnVps, mensajeSinVps } from '../../../shared/vps.mjs';
import { asegurarSesion } from '../../../remoto/rcargo.mjs';
import { rutaAbsDe } from '../../remoto/red/rutaLocal.mjs';
import { BIN_GIT } from '../../../shared/binarios.mjs';
import { RAIZ, leerComandos, ordenAutogate } from './comun.mjs';

/* Decide si el autogate (`comandos.gate`) corre. Sin contrato o sin orden se omite con aviso:
 * no bloquea a los proyectos que no tienen autogate. En emergencia (`--local`) no corre en el
 * portátil, porque los tests van a la 89 (AGENTS §1). */
export function decidirAutogate(entrada, emergencia, tarea) {
  if (entrada?.comandos === undefined) return { estado: 'omitido', motivo: 'sin contrato de comandos en registro.json' };
  const r = leerComandos(entrada.comandos);
  if (r.error) return { estado: 'error', motivo: r.error };
  if (!r.comandos.gate) return { estado: 'omitido', motivo: 'sin comandos.gate en registro.json' };
  if (emergencia) return { estado: 'omitido', motivo: 'emergencia --local: el autogate no corre en el portátil; pásalo en la 89' };
  return { estado: 'pendiente', orden: ordenAutogate(r.comandos.gate, tarea) };
}

/* Marca el flush del autogate para que el backend no repita el mismo trabajo [F4]. El formato lo
 * fija `src/server/gate/flushReciente.ts` (carpeta `data/flush`, mismos campos): si uno cambia,
 * el otro deja de ahorrarse el flush — falla hacia el lado seguro, que es sincronizar. */
export function anotarFlush(id, carpeta, raiz = RAIZ) {
  let huella;
  try {
    huella = execFileSync(BIN_GIT, ['-C', carpeta, 'status', '--porcelain', '-z'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    });
  } catch {
    // Sin git no hay huella que comparar, y una marca sin huella no sirve: no se escribe.
    return;
  }
  try {
    const dir = join(raiz, 'data', 'flush');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${id}.json`), `${JSON.stringify({ clave: id, cuando: Date.now(), huella })}\n`);
  } catch {
    /* Sin marca se vuelve a sincronizar: solo se pierde el ahorro. */
  }
}

/* Últimas líneas de la salida: un fallo se lee desde el final. */
export function colaSalida(texto, lineas = 40) {
  return texto.trimEnd().split('\n').slice(-lineas);
}

/* Líneas de salida del autogate. Un fallo o un error no se calla: el mando devuelve 1. */
export function lineasAutogate(id, a) {
  if (a.estado === 'ok') return [`gate ${id} --cierre: autogate OK en la 89 (${a.orden})`];
  if (a.estado === 'omitido') return [`gate ${id} --cierre: autogate omitido: ${a.motivo}`];
  if (a.estado === 'fallo') return [`gate ${id} --cierre: autogate FALLÓ en la 89 (rc ${a.rc}, ${a.orden}). Últimas líneas:`, ...colaSalida(a.salida)];
  return [`gate ${id} --cierre: autogate no ejecutado: ${a.motivo}`];
}

/* [10AA-3] Submódulos de herramientas en la réplica de la 89.
 *
 * Mutagen NO sincroniza `.git` (está en `sync.ignorar`), así que el HEAD de cada submódulo se
 * queda en el commit del día en que se clonó y su `git status` da por modificado todo el árbol
 * que Mutagen acaba de copiar. El gate de la 89 verifica el checkout de la herramienta por git
 * (`rev-parse`, `status`, `git archive`), así que sin esto muere con «checkout modificado» antes
 * de analizar nada, y el fallo no tiene nada que ver con el código del proyecto.
 *
 * `reset --mixed` mueve HEAD y el índice SIN tocar el árbol de trabajo: lo que Mutagen copió se
 * queda como está y pasa a compararse contra el commit fijado. Best-effort: si el commit no está
 * en el remoto de la 89, se avisa y se sigue — el proyecto ya declara esa réplica con
 * `GLORY_TALLER=1` y relaja allí lo que solo el repo padre puede probar. */
export function ordenSubmodulosReplica(dirRemoto, manifiesto) {
  const tools = manifiesto?.tools ?? {};
  const seguros = Object.values(tools).filter(
    t => typeof t?.sourcePath === 'string' && /^[\w./-]+$/.test(t.sourcePath) && /^[0-9a-f]{40}$/.test(t?.commit ?? ''),
  );
  if (seguros.length === 0) return null;
  const pasos = seguros.map(t => {
    const dir = `${dirRemoto}/${t.sourcePath}`;
    const pin = t.commit;
    return [
      `if [ -d '${dir}/.git' ] && [ "$(git -C '${dir}' rev-parse HEAD 2>/dev/null)" != '${pin}' ]; then`,
      `  git -C '${dir}' fetch --quiet origin >/dev/null 2>&1;`,
      `  if git -C '${dir}' cat-file -e '${pin}^{commit}' 2>/dev/null; then`,
      `    git -C '${dir}' reset --mixed '${pin}' >/dev/null;`,
      `  else echo "[replica] ${t.sourcePath}: el pin ${pin} no está en el remoto de la 89; se deja como estaba" >&2; fi;`,
      'fi',
    ].join('\n');
  });
  return pasos.join('\n');
}

export function asegurarSubmodulosReplica(config, dirRemoto, carpeta) {
  const ruta = join(carpeta, 'quality-tools.json');
  if (!existsSync(ruta)) return null;
  let manifiesto;
  try {
    manifiesto = JSON.parse(readFileSync(ruta, 'utf8'));
  } catch {
    return null;
  }
  const orden = ordenSubmodulosReplica(dirRemoto, manifiesto);
  if (!orden) return null;
  const r = ejecutarEnVps(config, dirRemoto, ['bash', '-c', orden], { capturar: true });
  // Best-effort declarado: no cambia el resultado del gate, solo evita que falle por metadata ajena.
  return r.status === 0 ? null : `no se pudieron alinear los submódulos de la réplica (exit ${r.status})`;
}

/* Corre el autogate en la VPS por la misma vía que los tests (cm-heavy, réplica en <dirRemotoBase>/<id>).
 * [por que] Un script propio no invoca npm por su cuenta: el wrapper de la VPS es el que pone el candado
 * de carga pesada y el PATH del taller (AGENTS §2). */
export function correrAutogate(id, entrada, emergencia, tarea) {
  if (!entrada) return { estado: 'error', motivo: `'${id}' no está en registro.json` };
  const d = decidirAutogate(entrada, emergencia, tarea);
  if (d.estado !== 'pendiente') return d;
  const config = cargarTaller();
  if (!config) return { estado: 'error', motivo: 'sin VPS configurada (config/taller.json)' };
  const carpeta = rutaAbsDe(entrada);
  const dirRemoto = dirRemotoDe(config, id, carpeta, carpeta);
  /* [10AA-3] El gate es la primera orden que corre tras editar, y la que sufre la sesión de Mutagen
   * desalineada: con patrones viejos, el árbol de la 89 recibe del portátil lo que la 89 acaba de
   * generar (herramientas provisionadas, `out`) y el gate muere por artefactos, no por el código.
   * Best-effort: si la sesión no se puede asegurar, se avisa y se sigue — el gate decide por sí mismo. */
  const rcSesion = asegurarSesion({
    config, proyecto: id, rutaLocal: carpeta, cwd: carpeta,
    // [por que aquí y no tras la llamada] La marca solo vale si ESTA llamada fue la que sincronizó:
    // con la sesión ya viva y el flush fallando, anotarla decía que la réplica está al día sin estarlo.
    alSincronizar: () => anotarFlush(id, carpeta),
  });
  if (rcSesion !== 0) {
    process.stderr.write(`[gate] ${id}: no se pudo asegurar la sesión de Mutagen; la réplica puede estar desalineada\n`);
  }
  const avisoReplica = asegurarSubmodulosReplica(config, dirRemoto, carpeta);
  if (avisoReplica) process.stderr.write(`[gate] ${id}: ${avisoReplica}\n`);
  const r = ejecutarEnVps(config, dirRemoto, ['sh', '-c', d.orden], { capturar: true });
  const aviso = mensajeSinVps(r.status, config.host);
  if (aviso) return { estado: 'error', motivo: aviso };
  return { estado: r.status === 0 ? 'ok' : 'fallo', rc: r.status, orden: d.orden, salida: r.stdout ?? '' };
}
