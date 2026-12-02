/* Mando del gate y del contrato de comandos (10AA-2 F9.4 y F9.5).
 *   gate <id> --inicio   guarda la línea base de hallazgos antes de la tarea
 *   gate <id> --cierre   lista solo los hallazgos NUEVOS frente a esa base
 *   comandos <id>        imprime el contrato de comandos del proyecto
 * [por que] Sustituye los dos pasos manuales de AGENTS.md §6 (GET al empezar,
 * POST al cerrar y comparar a ojo) y evita releer package.json en cada tarea.
 * El análisis lo hace el backend y lo reutiliza si el árbol de trabajo no
 * cambió desde el último del gate (huella, 13AA-3); --forzar lo salta; el snapshot vive en data/gate-inicio/,
 * ignorado por Git (data/*). Tras los hallazgos, `gate --cierre` corre también el autogate del
 * proyecto (`comandos.gate`) en la VPS. Los parsers y formateadores son puros y se exportan
 * para test; la red y el disco quedan en `gate`, `comandos` y `correrAutogate`. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rutaConfigPrivada } from '../../shared/rutas.mjs';
import { cabeceraAutorizacion } from '../token.mjs';
import { URL_API } from '../../shared/puertos.mjs';
import { cargarTaller, dirRemotoDe, ejecutarEnVps, emergenciaLocal, mensajeSinVps } from '../../shared/vps.mjs';
import { asegurarSesion } from '../../remoto/rcargo.mjs';
import { rutaAbsDe } from '../remoto/red/rutaLocal.mjs';
import { BIN_GIT } from '../../shared/binarios.mjs';

export const RAIZ = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const API = URL_API;
export const CLAVES_COMANDOS = ['gate', 'test-archivo', 'typecheck', 'build'];
const USO = `uso:
  gate <id> --inicio [--desde HEAD]   guarda la línea base de hallazgos antes de la tarea
                         (--desde HEAD: la base es el export de HEAD, sin cambios sin guardar;
                          no admite --local ni se combina con --cierre)
  gate <id> --cierre [--tarea <ID>]   hallazgos nuevos frente a la base + autogate
                         (comandos.gate, en la 89; sin orden se omite con aviso;
                          --tarea pasa el ID al gate del proyecto: sin él, el autogate
                          no sabe qué tarea se cierra)
                         (+ --forzar: re-analiza aunque el árbol no haya cambiado)
                         (+ --local: emergencia, VPS caída; analiza aquí, sin caché, con aviso)
  comandos <id>          contrato de comandos del proyecto (registro.json)`;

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

/* Orden del autogate con la tarea de la sesión detrás. [por que 10AA-3] El contrato
 * de la ficha (`npm run gate:check`) no puede saber qué tarea se está cerrando, y sin
 * el id el gate del proyecto aborta o analiza contra una tarea que no existe: el
 * autogate no podía pasar nunca en proyecto-h ni en proyecto-g. Con npm hace falta el
 * separador `--` para que el id llegue al script y no a npm. */
export function ordenAutogate(comando, tarea) {
  if (!tarea) return comando;
  return /^npm(\.cmd)?\s+run\s/.test(comando) ? `${comando} -- ${tarea}` : `${comando} ${tarea}`;
}

/* Ruta del snapshot de un proyecto. La clave es la carpeta del proyecto
 * (puede tener espacios: "PROYECTO TASKS"), así que no se normaliza.
 * [por que `--tarea`] Con varios agentes sobre el mismo repo, la base era una sola: el segundo
 * `--inicio` pisaba la del primero y el cierre de este comparaba contra una base ajena. Con ID,
 * cada tarea tiene su línea base; sin ID se sigue usando la del proyecto (compatibilidad). */
export function rutaSnapshot(clave, raiz = RAIZ, tarea = null) {
  return join(raiz, 'data', 'gate-inicio', `${clave}${tarea ? `--${tarea}` : ''}.json`);
}

/* Estado de git del proyecto en el momento de la base: rama y HEAD. null si no es un repo o
 * git falla: la base sigue valiendo, solo pierde el aviso de rama. */
export function estadoGit(ruta) {
  try {
    const leer = (args) => execFileSync(BIN_GIT, ['-C', ruta, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
    }).trim();
    return { rama: leer(['rev-parse', '--abbrev-ref', 'HEAD']), head: leer(['rev-parse', 'HEAD']) };
  } catch {
    return null;
  }
}

/* Antigüedad de la base en horas. */
export function horasDesde(fecha, ahora = Date.now()) {
  const t = Date.parse(fecha);
  return Number.isFinite(t) ? (ahora - t) / 3_600_000 : Infinity;
}

/* Avisos de una base que ya no describe lo que se va a comparar. [por que avisar y no fallar]
 * Una base de hace un día sigue sirviendo para ver lo nuevo; lo que no vale es una de otra rama
 * o de una semana, que da «0 nuevos» y un verde falso. Por eso la de > 7 días bloquea y las
 * demás solo avisan. */
export function avisosBase(base, estado, ahora = Date.now()) {
  const graves = [];
  const leves = [];
  const horas = horasDesde(base.creadoEn, ahora);
  if (horas > 168) {
    graves.push(`la línea base tiene ${Math.floor(horas / 24)} días; ejecuta de nuevo Arranque gate "${base.clave}" --inicio`);
  } else if (horas > 48) {
    leves.push(`la línea base tiene ${Math.floor(horas / 24)} días: compárala tras un --inicio nuevo si tocaste mucho`);
  }
  if (base.rama && estado?.rama && base.rama !== estado.rama) {
    leves.push(`la línea base es de la rama '${base.rama}' y ahora estás en '${estado.rama}'`);
  }
  return { graves, leves };
}

/* Snapshot que se usa al cerrar: el de la tarea si existe y, si no, el del proyecto. [por que]
 * Un cierre sin `--tarea` sobre una base hecha con `--tarea` no debe morir por «sin línea base»:
 * hay una base del proyecto, y es la que corresponde. Al revés también: el fallback queda avisado
 * por quien llama, que dice de qué fichero salió. */
export function rutaBaseCierre(clave, tarea, raiz = RAIZ) {
  const general = rutaSnapshot(clave, raiz);
  if (tarea) {
    const propia = rutaSnapshot(clave, raiz, tarea);
    if (existsSync(propia)) return { ruta: propia, deTarea: true };
    if (existsSync(general)) return { ruta: general, deTarea: false };
    return { ruta: propia, deTarea: false };
  }
  return { ruta: general, deTarea: false };
}

/* Huella del árbol de trabajo, calculada en el CLI para el sello de cierre. [por que] El sello
 * tiene que describir el árbol que el gate vio en verde; `cierre.mjs` lo recomputa con esta misma
 * función, así que no depende de conversar con el backend. Misma idea que la huella del servidor
 * (HEAD + archivos cambiados y sin seguimiento, por tamaño y mtime): no ve los ignorados por git,
 * igual que Sentinel. null si git falla o hay demasiados cambios: entonces no hay sello fiable. */
export function huellaArbolCli(ruta) {
  try {
    const leer = (args) => execFileSync(BIN_GIT, ['-C', ruta, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    });
    const head = leer(['rev-parse', 'HEAD']).trim();
    const archivos = [
      ...leer(['diff', '--name-only', 'HEAD', '-z']).split('\0'),
      ...leer(['ls-files', '--others', '--exclude-standard', '-z']).split('\0'),
    ].filter((x) => x !== '');
    if (archivos.length > 5000) return null;
    const h = createHash('sha1');
    h.update(head);
    for (const rel of archivos.sort()) {
      let firma = `${rel}:borrado`;
      try {
        const s = statSync(join(ruta, rel));
        firma = `${rel}:${s.size}:${Math.trunc(s.mtimeMs)}`;
      } catch {
        /* Borrado: la firma de arriba ya lo dice. */
      }
      h.update(`\n${firma}`);
    }
    return h.digest('hex');
  } catch {
    return null;
  }
}

/* Ruta del sello de cierre en verde de un proyecto/tarea. */
export function rutaSello(clave, tarea = null, raiz = RAIZ) {
  return join(raiz, 'data', 'gate-cierre', `${clave}${tarea ? `--${tarea}` : ''}.json`);
}

/* `rutaProyecto` se pasa explícita: el sello describe ESE árbol y no otro, y así el helper no
 * depende de la config privada ni de qué registro hay cargado. */
export function escribirSelloCierre(clave, tarea, base, rutaProyecto, raiz = RAIZ) {
  const huella = rutaProyecto ? huellaArbolCli(rutaProyecto) : null;
  const ruta = rutaSello(clave, tarea, raiz);
  mkdirSync(dirname(ruta), { recursive: true });
  writeFileSync(ruta, `${JSON.stringify({
    clave,
    tarea: tarea ?? null,
    selladoEn: new Date().toISOString(),
    huella,
    baseCreadaEn: base?.creadoEn ?? null,
  }, null, 2)}\n`);
}

export function borrarSelloCierre(clave, tarea = null, raiz = RAIZ) {
  rmSync(rutaSello(clave, tarea, raiz), { force: true });
}

/* Sello del cierre, o null si no hay. */
export function leerSello(clave, tarea = null, raiz = RAIZ) {
  try {
    return JSON.parse(readFileSync(rutaSello(clave, tarea, raiz), 'utf8'));
  } catch {
    return null;
  }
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

/* Líneas de salida para los hallazgos nuevos, con archivo:línea. */
export function formatearNuevos(nuevos) {
  return nuevos.map((h) => `  ${h.archivo}:${h.linea ?? '?'}  ${h.ruleId}  ${h.mensaje}`);
}

/* Entrada del proyecto en registro.json, o undefined si no existe. */
export function leerEntrada(id, raiz = RAIZ) {
  const registro = JSON.parse(readFileSync(rutaConfigPrivada('registro.json', raiz), 'utf8'));
  return registro.proyectos.find((x) => x.id === id);
}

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

/* Llamada al backend. Lanza con un mensaje accionable si no responde. */
export async function pedir(metodo, ruta, cuerpo) {
  // [por que] Fuera del try: un token ausente debe salir tal cual, no como "backend sin respuesta".
  const cabeceras = cabeceraAutorizacion();
  let res;
  try {
    // [por que 14AA-5] connection: close: sin keep-alive no queda socket abierto al salir por
    // process.exit (dev.mjs); con dos sockets así Node en Windows aborta con exit 127.
    res = await fetch(`${API}${ruta}`, {
      method: metodo,
      headers: { ...cabeceras, 'content-type': 'application/json', connection: 'close' },
      body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo),
      // [por que 600 s] El análisis remoto puede esperar en la cola (F4) antes de empezar: con
      // 200 s, el tercer `gate` en paralelo se rendía con su trabajo ya encolado en la 89.
      signal: AbortSignal.timeout(600_000),
    });
  } catch (e) {
    throw new Error(`backend ${API} sin respuesta (${e?.message ?? e}). Arranca con: Arranque up "<id del manager>"`);
  }
  const datos = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detalle = datos.detalle ? `: ${datos.detalle}` : '';
    throw new Error(`${datos.error ?? `HTTP ${res.status}`}${detalle}`);
  }
  return datos;
}

export async function gate(argv) {
  const p = parsearArgsGate(argv);
  if (p.error) {
    console.error(`gate: ${p.error}\n${USO}`);
    return 1;
  }
  let destino;
  try {
    destino = emergenciaLocal(argv);
  } catch (e) {
    console.error(`gate ${p.id}: ${e?.message ?? e}`);
    return 1;
  }
  if (destino.aviso) console.error(destino.aviso);
  try {
    if (p.modo === 'inicio') {
      const a = await pedir('POST', '/api/gate/analizar', { clave: p.id, forzar: p.forzar, arbol: true, local: destino.emergencia, desde: p.desde });
      if (a.estado === 'error') throw new Error(`el análisis falló: ${a.error ?? 'sin detalle'}`);
      const ruta = rutaSnapshot(p.id, RAIZ, p.tarea);
      const entrada = leerEntrada(p.id);
      const git = entrada?.ruta ? estadoGit(entrada.ruta) : null;
      mkdirSync(dirname(ruta), { recursive: true });
      writeFileSync(ruta, `${JSON.stringify({
        clave: p.id,
        tarea: p.tarea ?? null,
        creadoEn: new Date().toISOString(),
        rama: git?.rama ?? null,
        head: git?.head ?? null,
        origen: p.desde ?? 'arbol',
        hallazgos: a.hallazgos,
      }, null, 2)}\n`);
      const sufijo = p.tarea ? `--${p.tarea}` : '';
      console.log(`gate ${p.id} --inicio${p.desde ? ` (base: export de ${p.desde})` : ''}: ${a.hallazgos.length} hallazgos de base en data/gate-inicio/${p.id}${sufijo}.json`);
      return 0;
    }
    const elegida = rutaBaseCierre(p.id, p.tarea);
    if (!existsSync(elegida.ruta)) {
      console.error(`gate ${p.id} --cierre: sin línea base${p.tarea ? ` para la tarea ${p.tarea}` : ''}. Ejecuta antes: Arranque gate "${p.id}" --inicio${p.tarea ? ` --tarea ${p.tarea}` : ''}`);
      return 1;
    }
    if (p.tarea && !elegida.deTarea) {
      // Se sigue, pero se dice: comparar contra la base del proyecto no es lo que se pidió.
      console.error(`gate ${p.id} --cierre: no hay base de la tarea ${p.tarea}; se usa la del proyecto`);
    }
    const base = JSON.parse(readFileSync(elegida.ruta, 'utf8'));
    const entrada = leerEntrada(p.id);
    const avisos = avisosBase(base, entrada?.ruta ? estadoGit(entrada.ruta) : null);
    for (const a of avisos.leves) console.error(`gate ${p.id} --cierre: aviso: ${a}`);
    if (avisos.graves.length) {
      for (const a of avisos.graves) console.error(`gate ${p.id} --cierre: ${a}`);
      return 1;
    }
    const r = await pedir('POST', '/api/gate/comparar', {
      clave: p.id,
      base: base.hallazgos,
      baseHead: base.head ?? undefined,
      forzar: p.forzar,
      local: destino.emergencia,
    });
    const tocados = r.enArchivosTocados ?? [];
    console.log(`gate ${p.id} --cierre: ${r.nuevos.length} nuevos, ${r.resueltos} resueltos (base ${base.hallazgos.length}, ahora ${r.total})`);
    for (const linea of formatearNuevos(r.nuevos)) console.log(linea);
    if (tocados.length) {
      // No son «nuevos»: ya estaban en la base. Pero viven en archivos que este cambio tocó y el
      // cierre no los puede dar por ajenos (F5).
      console.error(`gate ${p.id} --cierre: ${tocados.length} hallazgos heredados en archivos tocados:`);
      for (const linea of formatearNuevos(tocados)) console.error(linea);
    }
    // Sentinel y autogate son puertas independientes: se corren las dos y el cierre falla si una falla.
    const auto = correrAutogate(p.id, entrada, destino.emergencia, p.tarea);
    for (const linea of lineasAutogate(p.id, auto)) (auto.estado === 'fallo' || auto.estado === 'error' ? console.error : console.log)(linea);
    /* Sello de cierre [F5]: solo un cierre en verde deja constancia de que el gate corrió sobre
     * este árbol. `cierre.mjs` lo exige cuando el proyecto declara `comandos.gate`: sin sello, un
     * `Arranque cierre` podía dar por buena una tarea que nunca pasó el gate. */
    const verde = r.nuevos.length === 0 && tocados.length === 0 && auto.estado !== 'fallo' && auto.estado !== 'error';
    if (verde) escribirSelloCierre(p.id, p.tarea, base, entrada?.ruta ?? null);
    else borrarSelloCierre(p.id, p.tarea);
    // La base de una tarea cerrada en verde ya no sirve para nada: se borra para no confundir al siguiente.
    if (verde && p.tarea) rmSync(elegida.ruta, { force: true });
    return verde ? 0 : 1;
  } catch (e) {
    console.error(`gate ${p.id}: ${e?.message ?? e}`);
    return 1;
  }
}

export async function comandos(argv, raiz = RAIZ) {
  const [id, ...resto] = argv;
  if (!id || id.startsWith('--')) {
    console.error(`comandos: falta <id> del proyecto\n${USO}`);
    return 1;
  }
  const entrada = leerEntrada(id, raiz);
  if (!entrada) {
    console.error(`comandos: '${id}' no está en registro.json`);
    return 1;
  }
  const r = leerComandos(entrada.comandos);
  if (r.error) {
    console.error(`comandos ${id}: ${r.error}`);
    return 1;
  }
  if (resto.includes('--json')) {
    console.log(JSON.stringify({ id, ruta: entrada.ruta, comandos: r.comandos }, null, 2));
    return 0;
  }
  console.log(`comandos ${id} (cwd: ${entrada.ruta})`);
  for (const clave of CLAVES_COMANDOS) {
    console.log(`  ${clave.padEnd(13)} ${r.comandos[clave] ?? '-'}`);
  }
  return 0;
}
