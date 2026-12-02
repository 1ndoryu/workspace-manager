/* Binarios de botones remotos: se copian a ~/taller/_bin y el tmux ejecuta la copia (20AA-33).
 * [por que] Un servidor que corre desde /var/tmp/glory-target bloquea la poda de cm-sweep; estos
 * casos fijan la reescritura del botón y que todo lo que no es `cargo run` quede intacto. */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { cargoInterno, colaCargoRun, esCargoRun, nombreBinario, parsearCargoToml, reescribirLanzamiento } from '../binario.mjs';
import { comandoPublicarBinarios, comandoRemotoUp, esBotonReescribible, rutaBinRemota } from '../comandos.mjs';

const TOML_BACKEND = '[package]\nname = "glory-backend"\nversion = "0.1.0"\n';
const TOML_WORKSPACE = '[workspace]\nmembers = ["pulse"]\n';
const TOML_PULSE = '[package]\nname = "pulse"\n\n[[bin]]\nname = "pulse-server"\npath = "src/main.rs"\n';

// Lector de Cargo.toml por ruta: la réplica local trae exactamente estos.
const lector = (mapa) => (ruta) => mapa[ruta] ?? '';
const PROYECTO = '/srv/taller/ejemplo';

test('cargo run --bin glory-backend se lanza desde ~/taller/_bin', () => {
  const argv = ['cargo', 'run', '--bin', 'glory-backend'];
  const { bin } = nombreBinario(argv, { dirProyecto: PROYECTO, leerToml: lector({}) });
  assert.equal(bin, 'glory-backend');
  assert.deepEqual(reescribirLanzamiento(argv, rutaBinRemota('pulse', bin)), [rutaBinRemota('pulse', bin)]);
});

test('env K=V del botón se conserva delante del binario, con su `env`', () => {
  const argv = ['env', 'BDP_BASE_URL=http://127.0.0.1:8071', 'PUBLIC_BASE_URL=https://mn-dev.wandori.us/rust', 'cargo', 'run', '--bin', 'glory-backend'];
  // [por que] Cada pieza se entrecomilla al pasarla al shell: un `'K=V'` suelto no es asignación.
  assert.deepEqual(reescribirLanzamiento(argv, '/b/glory-backend'), [
    'env',
    'BDP_BASE_URL=http://127.0.0.1:8071',
    'PUBLIC_BASE_URL=https://mn-dev.wandori.us/rust',
    '/b/glory-backend',
  ]);
});

test('sin env, el binario conserva la asignación suelta en un `env`', () => {
  // El botón de build de un proyecto Rust es `env STATIC_DIR=frontend/dist cargo run --bin x`.
  const argv = ['env', 'STATIC_DIR=frontend/dist', 'cargo', 'run', '--bin', 'wandorius'];
  assert.deepEqual(reescribirLanzamiento(argv, '/b/wandorius'), ['env', 'STATIC_DIR=frontend/dist', '/b/wandorius']);
});

test('--manifest-path resuelve el nombre desde ese Cargo.toml', () => {
  const argv = ['cargo', 'run', '--manifest-path', 'pulse/Cargo.toml'];
  const { bin } = nombreBinario(argv, {
    dirProyecto: PROYECTO,
    leerToml: lector({
      [`${PROYECTO}/pulse/Cargo.toml`]: TOML_PULSE,
      [`${PROYECTO}/Cargo.toml`]: TOML_WORKSPACE,
    }),
  });
  // `[[bin]]` manda sobre `[package].name` cuando el paquete declara un solo binario.
  assert.equal(bin, 'pulse-server');
  assert.deepEqual(reescribirLanzamiento(argv, '/b/pulse-server'), ['/b/pulse-server']);
});

test('sin --bin se usa [package].name', () => {
  const { bin } = nombreBinario(['cargo', 'run'], { dirProyecto: PROYECTO, leerToml: lector({ [`${PROYECTO}/Cargo.toml`]: TOML_BACKEND }) });
  assert.equal(bin, 'glory-backend');
});

test('sin forma de deducir el binario se lanza, no se adivina', () => {
  assert.throws(
    () => nombreBinario(['cargo', 'run'], { dirProyecto: PROYECTO, leerToml: lector({ [`${PROYECTO}/Cargo.toml`]: TOML_WORKSPACE }) }),
    /sin --bin, \[package\]\.name ni \[\[bin\]\]/,
  );
});

test('los argumentos tras `--` viajan al binario', () => {
  const argv = ['cargo', 'run', '--bin', 'glory-backend', '--', '--puerto', '8799'];
  assert.deepEqual(reescribirLanzamiento(argv, '/b/glory-backend'), ['/b/glory-backend', '--puerto', '8799']);
});

test('un flag desconocido en cargo run deja el botón intacto', () => {
  assert.equal(reescribirLanzamiento(['cargo', 'run', '--offline', '--bin', 'x'], '/b/x'), null);
  assert.deepEqual(colaCargoRun(['--offline', '--bin', 'x']).ok, false);
});

test('lo que no es cargo run queda intacto', () => {
  for (const argv of [
    ['npm', 'run', 'dev'],
    ['/usr/local/bin/cloudflared', 'tunnel', 'run'],
    ['cargo', 'build', '--bin', 'glory-backend'],
  ]) {
    assert.equal(esCargoRun(argv), false);
    assert.equal(reescribirLanzamiento(argv, '/b/x'), null);
  }
});

test('sh -c con . ./.env reescribe solo el cargo run de dentro', () => {
  const argv = ['sh', '-c', 'set -a; . ./.env; set +a; exec cargo run --manifest-path pulse/Cargo.toml'];
  const nuevo = reescribirLanzamiento(argv, '/b/pulse-server');
  assert.deepEqual(nuevo, ['sh', '-c', 'set -a; . ./.env; set +a; exec /b/pulse-server']);
  assert.deepEqual(cargoInterno(argv), ['cargo', 'run', '--manifest-path', 'pulse/Cargo.toml']);
  assert.equal(esBotonReescribible(argv), true);
});

test('el boton real de glory-pulse se reescribe con el binario de su [[bin]]', () => {
  const argv = ['sh', '-c', 'set -a; . ./.env; set +a; exec cargo run --manifest-path pulse/Cargo.toml'];
  const { bin } = nombreBinario(argv, {
    dirProyecto: PROYECTO,
    leerToml: lector({ [`${PROYECTO}/pulse/Cargo.toml`]: TOML_PULSE }),
  });
  assert.equal(bin, 'pulse-server');
  assert.deepEqual(reescribirLanzamiento(argv, rutaBinRemota('glory-pulse', bin)), [
    'sh', '-c', 'set -a; . ./.env; set +a; exec $HOME/taller/_bin/glory-pulse/pulse-server',
  ]);
});

test('la copia es atómica y va a una carpeta por proyecto', () => {
  const cmd = comandoPublicarBinarios({ target: '/var/tmp/glory-target/pulse_main' }, 'pulse', ['glory-backend']);
  // `$HOME` va entre comillas dobles: entre simples llegaría literal y la copia iría a un `./$HOME`.
  assert.match(cmd, /mkdir -p "\$HOME\/taller\/_bin\/pulse"/);
  assert.match(cmd, /cp '\/var\/tmp\/glory-target\/pulse_main\/debug\/glory-backend' "\$HOME\/taller\/_bin\/pulse\/\.glory-backend\.tmp"/);
  assert.match(cmd, /mv -f .*\.glory-backend\.tmp" "\$HOME\/taller\/_bin\/pulse\/glory-backend"/);
});

test('el botón publicado conserva $HOME expandible al llegar al tmux', () => {
  const rutas = { dirRemoto: '/srv/taller/P', dirLogs: '/srv/taller/_logs/P', target: '/var/tmp/glory-target/P_main' };
  const bin = rutaBinRemota('glory-pulse', 'pulse-server');
  // Botón real: `env K=V <ruta publicada>`; con comillas simples `$HOME` no expandiría y el exec fallaría.
  const cmd = comandoRemotoUp({ lockWrapper: 'flock' }, rutas, 'P', 3001, ['env', 'STATIC_DIR=frontend/dist', bin]);
  assert.ok(cmd.includes(`"${bin}"`));
  assert.ok(!cmd.includes(`'${bin}'`));
  // El resto de tokens sigue entre comillas simples.
  assert.ok(cmd.includes("'env'"));
  assert.ok(cmd.includes("'STATIC_DIR=frontend/dist'"));
});

test('un nombre de binario raro no llega a la shell', () => {
  const cmd = comandoPublicarBinarios({ target: '/t' }, 'x', ['ok', 'mal nombre', '$(rm -rf /)']);
  assert.match(cmd, /\/t\/debug\/ok/);
  assert.doesNotMatch(cmd, /mal nombre|\$\(rm/);
});

test('parsearCargoToml no confunde dependencias con el paquete', () => {
  const toml = '[package]\nname = "app"\n\n[dependencies]\nserde = "1"\n';
  assert.deepEqual(parsearCargoToml(toml), { nombrePaquete: 'app', bins: [] });
});
