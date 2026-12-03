/* Tests del mando gate/comandos (10AA-2 F9.4-F9.5): parsers puros, sin backend. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { raizTemporales } from '../../shared/rutas.mjs';
import { BIN_GIT } from '../../shared/binarios.mjs';
import {
  parsearArgsGate, rutaSnapshot, leerComandos, formatearNuevos, decidirAutogate, colaSalida,
  lineasAutogate, correrAutogate, ordenSubmodulosReplica, RAIZ,
  avisosBase, escribirSelloCierre, borrarSelloCierre, huellaArbolCli, leerSello, rutaBaseCierre, rutaSello,
} from './gate.mjs';
import { emergenciaLocal } from '../../shared/vps.mjs';

/* [por que] Con taller, el mando manda el análisis allí. Sin taller degrada a este equipo con
 * aviso (un clon tiene que poder usarlo); `--local` sigue siendo la emergencia explícita.
 * La 89 (hostname del taller) siempre corre allí. */
test('emergenciaLocal: con taller va a remoto; sin taller o con --local corre aquí con aviso', () => {
  const taller = { host: 'taller', hostnameTaller: 'taller-remoto' };
  assert.deepEqual(emergenciaLocal(['x', '--inicio'], taller, 'portatil'), { emergencia: false, aviso: undefined });
  assert.equal(emergenciaLocal(['x', '--inicio', '--local'], taller, 'portatil').emergencia, true);
  assert.match(emergenciaLocal(['x', '--local'], taller, 'portatil').aviso, /EMERGENCIA --local/);
  const sinTaller = emergenciaLocal(['x', '--inicio'], null, 'portatil');
  assert.equal(sinTaller.emergencia, true);
  assert.match(sinTaller.aviso, /sin taller configurado/);
  assert.equal(emergenciaLocal(['x', '--local'], null, 'portatil').emergencia, true);
  assert.deepEqual(emergenciaLocal(['x', '--inicio'], taller, 'taller-remoto'), { emergencia: false, aviso: undefined });
});

test('parsearArgsGate exige id y exactamente un modo', () => {
  assert.deepEqual(parsearArgsGate(['proyecto-b', '--inicio']), { id: 'proyecto-b', modo: 'inicio', forzar: false, local: false, tarea: undefined, desde: undefined });
  assert.deepEqual(parsearArgsGate(['proyecto-b', '--cierre']), { id: 'proyecto-b', modo: 'cierre', forzar: false, local: false, tarea: undefined, desde: undefined });
  assert.equal(parsearArgsGate(['proyecto-b', '--cierre', '--forzar']).forzar, true);
  assert.equal(parsearArgsGate(['proyecto-b', '--cierre', '--local']).local, true);
  assert.ok(parsearArgsGate([]).error);
  assert.ok(parsearArgsGate(['--inicio']).error);
  assert.ok(parsearArgsGate(['x']).error);
  assert.ok(parsearArgsGate(['x', '--inicio', '--cierre']).error);
  assert.ok(parsearArgsGate(['x', '--inicio', '--raro']).error);
});

/* [por que 20AA-15] La base de HEAD se fija al empezar y solo ahí: el cierre compara con lo guardado. */
test('parsearArgsGate acepta --desde HEAD solo con --inicio', () => {
  assert.equal(parsearArgsGate(['x', '--inicio', '--desde', 'HEAD']).desde, 'HEAD');
  assert.equal(parsearArgsGate(['x', '--desde', 'HEAD', '--inicio']).modo, 'inicio');
  assert.ok(parsearArgsGate(['x', '--cierre', '--desde', 'HEAD']).error);
  assert.ok(parsearArgsGate(['x', '--inicio', '--desde', 'main']).error);
  assert.ok(parsearArgsGate(['x', '--inicio', '--desde']).error);
  assert.ok(parsearArgsGate(['x', '--inicio', '--desde', '--forzar']).error);
  assert.ok(parsearArgsGate(['x', '--inicio', '--desde', 'HEAD', '--local']).error);
  // El valor de --tarea no cuenta como opción desconocida.
  assert.equal(parsearArgsGate(['x', '--cierre', '--tarea', '20AA-15']).error, undefined);
});

test('rutaSnapshot usa data/gate-inicio y admite espacios en la clave', () => {
  assert.equal(rutaSnapshot('app-tareas', RAIZ), join(RAIZ, 'data', 'gate-inicio', 'app-tareas.json'));
});

/* [por que] RAIZ se calcula contando carpetas desde este modulo, asi que moverlo
 * de sitio la desvia sin que nada falle: el snapshot acaba en scripts/data/ y el
 * `--cierre` compara contra una base vacia. El test anterior comparaba contra el
 * propio RAIZ, de modo que un RAIZ equivocado pasaba igual. Se ancla a un hecho
 * del disco (la raiz del repo es la que tiene el package.json del manager). */
test('RAIZ apunta a la raiz del repo, no a una carpeta intermedia', () => {
  const pkg = join(RAIZ, 'package.json');
  assert.ok(existsSync(pkg), `no hay package.json en RAIZ (${RAIZ})`);
  assert.equal(JSON.parse(readFileSync(pkg, 'utf8')).name, 'workspace-manager');
});

test('leerComandos acepta el contrato completo y null donde no aplica', () => {
  const r = leerComandos({ gate: 'node x.mjs gate', 'test-archivo': null, typecheck: 'npm run type-check', build: null });
  assert.equal(r.error, undefined);
  assert.equal(r.comandos.typecheck, 'npm run type-check');
});

test('leerComandos rechaza ausencia, claves desconocidas y textos vacíos', () => {
  assert.match(leerComandos(undefined).error, /sin contrato/);
  assert.match(leerComandos(['gate']).error, /debe ser un objeto/);
  assert.match(leerComandos({ lint: 'x' }).error, /clave desconocida 'lint'/);
  assert.match(leerComandos({ gate: '   ' }).error, /texto no vacío/);
  assert.match(leerComandos({ gate: 3 }).error, /texto no vacío/);
});

test('formatearNuevos imprime archivo:línea, regla y mensaje', () => {
  const lineas = formatearNuevos([{ archivo: 'src/a.ts', linea: 7, ruleId: 'regla-x', mensaje: 'algo' }]);
  assert.deepEqual(lineas, ['  src/a.ts:7  regla-x  algo']);
  assert.deepEqual(formatearNuevos([{ archivo: 'b.ts', ruleId: 'r', mensaje: 'm' }]), ['  b.ts:?  r  m']);
});

/* [por que] El autogate es obligatorio donde hay `comandos.gate`; lo que no lo tiene se omite con aviso
 * y no bloquea. En emergencia no corre en el portátil. */
test('decidirAutogate: corre comandos.gate, omite sin orden y nunca en emergencia', () => {
  assert.deepEqual(decidirAutogate({ comandos: { gate: 'npm run quality:check' } }, false), { estado: 'pendiente', orden: 'npm run quality:check' });
  assert.equal(decidirAutogate({ comandos: { gate: null } }, false).estado, 'omitido');
  assert.equal(decidirAutogate({}, false).estado, 'omitido');
  assert.equal(decidirAutogate({ comandos: { gate: 'npm test' } }, true).estado, 'omitido');
  assert.equal(decidirAutogate({ comandos: { lint: 'x' } }, false).estado, 'error');
});

test('colaSalida devuelve solo las últimas líneas', () => {
  assert.deepEqual(colaSalida('a\nb\nc\n', 2), ['b', 'c']);
});

test('lineasAutogate: un fallo muestra la cola y lleva el rc', () => {
  const lineas = lineasAutogate('x', { estado: 'fallo', rc: 1, orden: 'npm run quality:check', salida: 'uno\ndos' });
  assert.match(lineas[0], /autogate FALLÓ en la 89 \(rc 1/);
  assert.deepEqual(lineas.slice(1), ['uno', 'dos']);
  assert.match(lineasAutogate('x', { estado: 'omitido', motivo: 'm' })[0], /omitido: m/);
});

test('correrAutogate sin entrada en el registro es un error, no una omisión', () => {
  assert.equal(correrAutogate('no-existe', undefined, false).estado, 'error');
});

/* [10AA-3] La réplica de la 89 no sincroniza `.git`: el HEAD de los submódulos de herramientas
 * se queda viejo y su `git status` da por modificado todo lo que Mutagen copió. El gate de la 89
 * verifica el checkout por git, así que hay que alinearlo antes. `reset --mixed` mueve HEAD y el
 * índice sin tocar el árbol de trabajo (lo que Mutagen copió se queda como está). */
test('ordenSubmodulosReplica alinea cada submódulo al pin sin tocar el árbol', () => {
  const orden = ordenSubmodulosReplica('/srv/taller/proyecto', {
    tools: {
      sentinel: { sourcePath: 'tools/sentinel', commit: 'a'.repeat(40) },
      varsense: { sourcePath: '.quality-tools/varsense', commit: 'b'.repeat(40) },
    },
  });
  assert.match(orden, /git -C '\/srv\/taller\/proyecto\/tools\/sentinel' rev-parse HEAD/);
  assert.match(orden, /git -C '\/srv\/taller\/proyecto\/tools\/sentinel' reset --mixed 'a{40}'/);
  assert.match(orden, /\.quality-tools\/varsense/);
  // [por que] Nada de `checkout`: el árbol de trabajo es el que Mutagen acaba de copiar del portátil.
  assert.doesNotMatch(orden, /git -C '[^']*' checkout/);
});

test('ordenSubmodulosReplica ignora lo que no puede verificar y no inventa orden', () => {
  assert.equal(ordenSubmodulosReplica('/srv/p', { tools: {} }), null);
  assert.equal(ordenSubmodulosReplica('/srv/p', null), null);
  // Sin commit o sin sourcePath no hay nada que alinear.
  assert.equal(ordenSubmodulosReplica('/srv/p', { tools: { x: { sourcePath: 'tools/x' } } }), null);
  // Un sourcePath con metacaracteres de shell no se interpola jamás.
  const inyectado = ordenSubmodulosReplica('/srv/p', { tools: { x: { sourcePath: "tools/x'; rm -rf /", commit: 'c'.repeat(40) } } });
  assert.equal(inyectado, null);
});

/* --- Base por tarea y sello de cierre (F4/F5) ------------------------------------------- */

/* [por que] AGENTS §0.2: los temporales van a la raíz de temporales, nunca a %TEMP%. */
function mkTemp() {
  const base = join(raizTemporales(), 'gate-tests');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, 'd-'));
}

const gitEn = (dir, ...args) => execFileSync(BIN_GIT, ['-C', dir, ...args], { stdio: 'pipe', timeout: 20_000 });

/* [por que] Dos agentes sobre el mismo repo compartían una sola base: el segundo `--inicio` pisaba
 * la del primero. Con `--tarea` cada uno tiene la suya; sin ella se conserva el fichero del proyecto. */
test('rutaSnapshot separa la base de cada tarea y mantiene la del proyecto', () => {
  assert.equal(rutaSnapshot('app', RAIZ, '20AA-1'), join(RAIZ, 'data', 'gate-inicio', 'app--20AA-1.json'));
  assert.equal(rutaSnapshot('app', RAIZ, null), rutaSnapshot('app', RAIZ));
});

test('avisosBase: bloquea a partir de 7 días y solo avisa desde 48 h', () => {
  const ahora = Date.parse('2026-12-02T12:00:00Z');
  const base = (creadoEn, rama = 'main') => ({ clave: 'app', creadoEn, rama });
  assert.deepEqual(avisosBase(base('2026-12-02T11:00:00Z'), { rama: 'main' }, ahora), { graves: [], leves: [] });
  assert.equal(avisosBase(base('2026-11-29T12:00:00Z'), { rama: 'main' }, ahora).leves.length, 1);
  // Justo en el límite no es «más de 48 h»: no avisa.
  assert.deepEqual(avisosBase(base('2026-11-30T12:00:00Z'), { rama: 'main' }, ahora).leves, []);
  assert.match(avisosBase(base('2026-11-20T12:00:00Z'), { rama: 'main' }, ahora).graves[0], /días; ejecuta de nuevo/);
  // Otra rama: aviso, no bloqueo (una base de un día sigue sirviendo para ver lo nuevo).
  const otra = avisosBase(base('2026-12-02T11:00:00Z', 'rama-vieja'), { rama: 'main' }, ahora);
  assert.deepEqual(otra.graves, []);
  assert.match(otra.leves[0], /rama 'rama-vieja'/);
  // Sin fecha legible no se inventa una antigüedad: cuenta como grave.
  assert.equal(avisosBase(base('no-es-fecha'), null, ahora).graves.length, 1);
});

/* [por que] Un `--cierre` sin `--tarea` sobre una base hecha con `--tarea` no debe morir por
 * «sin línea base»; y al revés, el cierre avisa de que compara contra la del proyecto. */
test('rutaBaseCierre usa la de la tarea y cae a la del proyecto diciéndolo', () => {
  const dir = mkTemp();
  try {
    const propias = join(dir, 'data', 'gate-inicio');
    mkdirSync(propias, { recursive: true });
    writeFileSync(join(propias, 'app--T1.json'), '{}');
    assert.deepEqual(rutaBaseCierre('app', 'T1', dir), { ruta: join(propias, 'app--T1.json'), deTarea: true });
    assert.deepEqual(rutaBaseCierre('app', 'T2', dir), { ruta: join(propias, 'app--T2.json'), deTarea: false });
    writeFileSync(join(propias, 'app.json'), '{}');
    assert.deepEqual(rutaBaseCierre('app', 'T2', dir), { ruta: join(propias, 'app.json'), deTarea: false });
    assert.deepEqual(rutaBaseCierre('app', null, dir), { ruta: join(propias, 'app.json'), deTarea: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* [por que] El sello es lo que impide que `Arranque cierre` dé por buena una tarea cuyo gate
 * nunca corrió en verde: se escribe al pasar, y un árbol distinto ya no lo respalda. */
test('sello de cierre: se escribe, se lee y se borra por tarea', () => {
  const dir = mkTemp();
  try {
    escribirSelloCierre('app', null, { creadoEn: 'x' }, null, dir);
    assert.equal(leerSello('app', null, dir).clave, 'app');
    assert.equal(rutaSello('app', 'T1', dir), join(dir, 'data', 'gate-cierre', 'app--T1.json'));
    escribirSelloCierre('app', 'T1', { creadoEn: 'y' }, null, dir);
    assert.equal(leerSello('app', 'T1', dir).baseCreadaEn, 'y');
    borrarSelloCierre('app', 'T1', dir);
    assert.equal(leerSello('app', 'T1', dir), null);
    assert.equal(leerSello('app', null, dir).clave, 'app');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* [por que] La huella describe el árbol que el gate vio. Un cambio de contenido tiene que cambiarla;
 * si no, el cierre aceptaría un sello de un árbol que ya no es el que se midió. */
test('huellaArbolCli cambia cuando cambia un archivo y falla fuera de un repo', () => {
  const dir = mkTemp();
  try {
    assert.equal(huellaArbolCli(dir), null);
    gitEn(dir, 'init', '--quiet');
    gitEn(dir, 'config', 'user.email', 't@t');
    gitEn(dir, 'config', 'user.name', 't');
    writeFileSync(join(dir, 'a.txt'), 'uno');
    gitEn(dir, 'add', 'a.txt');
    gitEn(dir, 'commit', '--quiet', '-m', 'base');
    const limpia = huellaArbolCli(dir);
    assert.ok(limpia);
    assert.equal(huellaArbolCli(dir), limpia);
    writeFileSync(join(dir, 'a.txt'), 'dos cambios');
    assert.notEqual(huellaArbolCli(dir), limpia);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* [por que 03CA-1] Pasar el gate, actualizar `roadmap.md` / `Agente/completados/` y hacer
 * `git commit` no cambia el código: si la huella cambiase con `HEAD` o con `.md`, el cierre
 * obligaría a repetir el gate entero dos veces por cada tarea. */
test('huellaArbolCli sobrevive a git commit y a cambios solo en docs/Agente, pero detecta cambios de código', () => {
  const dir = mkTemp();
  try {
    gitEn(dir, 'init', '--quiet');
    gitEn(dir, 'config', 'user.email', 't@t');
    gitEn(dir, 'config', 'user.name', 't');
    writeFileSync(join(dir, 'src.js'), 'export const x = 1;\n');
    gitEn(dir, 'add', 'src.js');
    gitEn(dir, 'commit', '--quiet', '-m', 'base');

    writeFileSync(join(dir, 'src.js'), 'export const x = 2;\n');
    const antesCommit = huellaArbolCli(dir);
    assert.ok(antesCommit);

    // Actualizar docs del protocolo no altera la huella de código.
    writeFileSync(join(dir, 'roadmap.md'), '# Roadmap\n');
    mkdirSync(join(dir, 'Agente', 'completados'), { recursive: true });
    writeFileSync(join(dir, 'Agente', 'completados', 'tareas-2026-12-03.md'), '- cerrada\n');
    assert.equal(huellaArbolCli(dir), antesCommit);

    // Hacer `git commit` de esos mismos cambios mantiene la huella exacta.
    gitEn(dir, 'add', 'src.js', 'roadmap.md', 'Agente/completados/tareas-2026-12-03.md');
    gitEn(dir, 'commit', '--quiet', '-m', 'cierra tarea');
    assert.equal(huellaArbolCli(dir), antesCommit);

    // Pero cualquier cambio posterior en código sí la invalida.
    writeFileSync(join(dir, 'src.js'), 'export const x = 3;\n');
    assert.notEqual(huellaArbolCli(dir), antesCommit);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
