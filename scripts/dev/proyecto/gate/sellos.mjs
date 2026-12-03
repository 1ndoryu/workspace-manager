/* Snapshots, avisos de base y sellos de cierre del gate (02CA-1).
 * [por que] Extraído de gate.mjs por la regla de 300 líneas: aquí vive todo lo que se calcula en
 * el portátil sobre el árbol local — base por tarea, antigüedad, huella y sello del cierre. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { BIN_GIT } from '../../../shared/binarios.mjs';
import { RAIZ } from './comun.mjs';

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

/* Huella del árbol de CÓDIGO (inmune a `git commit` y a cambios en `roadmap.md`/`Agente/**`/`*.md`).
 * [por que] Antes hasheaba `HEAD` y todos los archivos: pasar `gate --cierre`, actualizar docs y
 * hacer `git commit` cambiaba `HEAD` y forzaba repetir el gate completo una segunda vez. Con blobs
 * de Git (`ls-tree` + `hash-object`), el mismo código antes y después del commit da la misma huella
 * exacta, mientras cualquier edición, alta o borrado de código la invalida al instante. */
const LIMITE_SUCIOS = 5000;
const LOTE_HASH = 200;

/* Documentación del protocolo que se actualiza al cerrar: no cambia código ni puede romper tests. */
export function esSoloDoc(rel) {
  const normal = rel.replace(/\\/g, '/');
  return normal === 'roadmap.md' || normal.startsWith('Agente/') || normal.endsWith('.md');
}

function gitEn(ruta, args) {
  return execFileSync(BIN_GIT, ['-C', ruta, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30_000,
  });
}

/* Mapa `ruta -> sha-de-blob` del código en HEAD (sin docs). `conHead: false` si aún no hay commits. */
function mapaBaseHead(ruta) {
  const mapa = new Map();
  let crudo;
  try {
    crudo = gitEn(ruta, ['ls-tree', '-r', '-z', 'HEAD']);
  } catch {
    return { mapa, conHead: false };
  }
  for (const entrada of crudo.split('\0')) {
    const tab = entrada.indexOf('\t');
    if (tab < 0) continue;
    const rel = entrada.slice(tab + 1);
    if (esSoloDoc(rel)) continue;
    const sha = entrada.slice(0, tab).split(' ')[2];
    if (sha) mapa.set(rel, sha);
  }
  return { mapa, conHead: true };
}

/* Blob SHA exacto de Git para cada archivo en disco (aplica la misma normalización CRLF que `git commit`). */
function hashearEnDisco(ruta, rutas) {
  const hashes = new Map();
  for (let i = 0; i < rutas.length; i += LOTE_HASH) {
    const lote = rutas.slice(i, i + LOTE_HASH);
    const salida = gitEn(ruta, ['hash-object', '--', ...lote]).trim().split(/\r?\n/);
    for (let j = 0; j < lote.length; j += 1) {
      if (salida[j]) hashes.set(lote[j], salida[j]);
    }
  }
  return hashes;
}

/* Firma para una ruta sucia que es directorio (p. ej. submódulo): su HEAD actual si es repo Git. */
function firmaDirectorio(ruta, rel) {
  try {
    return `sub:${gitEn(join(ruta, rel), ['rev-parse', 'HEAD']).trim()}`;
  } catch {
    return 'sub:dir';
  }
}

export function huellaArbolCli(ruta) {
  try {
    if (gitEn(ruta, ['rev-parse', '--is-inside-work-tree']).trim() !== 'true') return null;
    const { mapa, conHead } = mapaBaseHead(ruta);
    const modificados = conHead
      ? gitEn(ruta, ['diff', '--name-only', 'HEAD', '-z']).split('\0')
      : gitEn(ruta, ['ls-files', '--cached', '-z']).split('\0');
    const untracked = gitEn(ruta, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0');
    const sucios = new Set([...modificados, ...untracked].filter((x) => x !== '' && !esSoloDoc(x)));
    if (sucios.size > LIMITE_SUCIOS) return null;
    const ficheros = [];
    for (const rel of sucios) {
      const abs = join(ruta, rel);
      if (!existsSync(abs)) {
        mapa.delete(rel);
      } else if (statSync(abs).isDirectory()) {
        mapa.set(rel, firmaDirectorio(ruta, rel));
      } else {
        ficheros.push(rel);
      }
    }
    for (const [rel, sha] of hashearEnDisco(ruta, ficheros)) mapa.set(rel, sha);
    const h = createHash('sha1');
    for (const rel of [...mapa.keys()].sort()) h.update(`${rel}:${mapa.get(rel)}\n`);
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
