/* Mando del gate y del contrato de comandos (10AA-2 F9.4 y F9.5).
 *   gate <id> --inicio   guarda la línea base de hallazgos antes de la tarea
 *   gate <id> --cierre   lista solo los hallazgos NUEVOS frente a esa base
 *   comandos <id>        imprime el contrato de comandos del proyecto
 * [por que] Sustituye los dos pasos manuales de AGENTS.md §6 (GET al empezar, POST al cerrar y
 * comparar a ojo). El análisis lo hace el backend y lo reutiliza si el árbol no cambió (huella,
 * 13AA-3); el snapshot vive en data/gate-inicio/. Tras los hallazgos, `--cierre` corre el autogate
 * del proyecto (`comandos.gate`) en la VPS.
 * [por que el split 02CA-1] Pasaba de 500 líneas y la regla `limite-lineas` lo rechaza: los sellos
 * viven en `gate/sellos.mjs`, el autogate en `gate/autogate.mjs` y lo compartido en `gate/comun.mjs`.
 * Aquí queda el mando, que reexporta lo que ya importaban cierre.mjs y los tests. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { cabeceraAutorizacion } from '../token.mjs';
import { URL_API } from '../../shared/puertos.mjs';
import { emergenciaLocal } from '../../shared/vps.mjs';
import { RAIZ, CLAVES_COMANDOS, leerComandos, ordenAutogate, leerEntrada, parsearArgsGate } from './gate/comun.mjs';
import {
  rutaSnapshot, estadoGit, avisosBase, rutaBaseCierre, esSoloDoc, huellaArbolCli, rutaSello,
  escribirSelloCierre, borrarSelloCierre, leerSello,
} from './gate/sellos.mjs';
import {
  decidirAutogate, correrAutogate, lineasAutogate, colaSalida, ordenSubmodulosReplica, asegurarSubmodulosReplica,
} from './gate/autogate.mjs';

export {
  RAIZ, CLAVES_COMANDOS, parsearArgsGate, ordenAutogate, rutaSnapshot, estadoGit, avisosBase,
  rutaBaseCierre, esSoloDoc, huellaArbolCli, rutaSello, escribirSelloCierre, borrarSelloCierre, leerSello,
  leerComandos, leerEntrada, decidirAutogate, correrAutogate, lineasAutogate, colaSalida,
  ordenSubmodulosReplica, asegurarSubmodulosReplica,
};

const API = URL_API;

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

/* Líneas de salida para los hallazgos nuevos, con archivo:línea. */
export function formatearNuevos(nuevos) {
  return nuevos.map((h) => `  ${h.archivo}:${h.linea ?? '?'}  ${h.ruleId}  ${h.mensaje}`);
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
      // [por que resolve(RAIZ, ...)] `entrada.ruta` es relativa a `workspace-manager/` (p. ej. `.` o
      // `../replica-sonido`); sin resolver contra `RAIZ`, invocar `Arranque` desde otro cwd fallaba.
      const rutaProyecto = entrada?.ruta ? resolve(RAIZ, entrada.ruta) : null;
      const git = rutaProyecto ? estadoGit(rutaProyecto) : null;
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
    const rutaProyecto = entrada?.ruta ? resolve(RAIZ, entrada.ruta) : null;
    const avisos = avisosBase(base, rutaProyecto ? estadoGit(rutaProyecto) : null);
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
    if (verde) escribirSelloCierre(p.id, p.tarea, base, rutaProyecto);
    else borrarSelloCierre(p.id, p.tarea);
    // [por que no se borra aquí] `Arranque cierre --tarea` vuelve a comparar contra esta base
    // (cierre.mjs). Borrarla al aprobar el gate dejaba el cierre sin línea base y en rojo, con el
    // sello ya escrito. La base de la tarea se borra al final del cierre, cuando la tarea se cierra.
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
