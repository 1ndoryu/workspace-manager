/* Auto-limpieza de `cm-heavy` (plan 02CA-1/F3). El script vive incrustado en `provision-89.sh`
 * (heredoc), así que la prueba lo extrae tal cual: lo que se ejecuta es el mismo texto que se
 * instala, no una copia que pueda divergir.
 * [por que] El fallo real del 2026-12-02 fue «no hay recursos» con 7 GB de targets muertos en
 * /var/tmp: 37 esperas agotadas en un día. Lo que se fija aquí es que, ya con el candado tomado,
 * poda lo que nadie usa y solo falla si aun así no hay disco.
 * Solo Linux: usa /proc, `df -BG` y `flock`. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const AQUI = path.dirname(fileURLToPath(import.meta.url));
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
const esperarA = async (cond, topeMs = 10_000) => {
  for (let t = 0; t < topeMs; t += 25) {
    if (cond()) return true;
    await esperar(25);
  }
  return false;
};
const PROVISION = path.join(AQUI, '..', 'provision-89.sh');
const OMITIR = process.platform === 'linux' ? false : 'solo Linux (/proc, df -BG, flock)';

/* Texto exacto del heredoc que provision-89.sh escribe en /usr/local/bin/cm-heavy. */
function guionCmHeavy(raiz) {
  const texto = readFileSync(PROVISION, 'utf8');
  const m = /cat > \/usr\/local\/bin\/cm-heavy <<'EOF'\n([\s\S]*?)\nEOF\n/.exec(texto);
  assert.ok(m, 'provision-89.sh ya no trae el heredoc de cm-heavy');
  const ruta = path.join(raiz, 'cm-heavy');
  writeFileSync(ruta, m[1], { mode: 0o755 });
  return ruta;
}

function caja() {
  const raiz = mkdtempSync(path.join(tmpdir(), 'cm-heavy-senuelos-'));
  const d = {
    raiz,
    target: path.join(raiz, 'glory-target'),
    lock: path.join(raiz, 'cm-heavy.lock'),
    guion: null,
  };
  mkdirSync(d.target, { recursive: true });
  writeFileSync(d.lock, '');
  d.guion = guionCmHeavy(raiz);
  return d;
}

/* Target con nombre de `proyecto_main`, tocado hace horas. Devuelve su ruta. */
function targetViejo(d, nombre, horas = 5) {
  const t = path.join(d.target, nombre);
  mkdirSync(path.join(t, 'debug', 'deps'), { recursive: true });
  writeFileSync(path.join(t, 'debug', 'deps', 'lib.rlib'), 'x');
  const cuando = new Date(Date.now() - horas * 3600 * 1000);
  utimesSync(path.join(t, 'debug', 'deps', 'lib.rlib'), cuando, cuando);
  utimesSync(path.join(t, 'debug', 'deps'), cuando, cuando);
  utimesSync(path.join(t, 'debug'), cuando, cuando);
  utimesSync(t, cuando, cuando);
  return t;
}

/* Corrida con el proceso `true` como build: nunca llega a compilar, solo interesa el preflight.
 * [por que `exec 9>&-` y sin CM_HEAVY_HELD] La suite corre dentro de `cm-heavy` (todo en la 89 va
 * bajo el candado): el hijo hereda su `CM_HEAVY_HELD=1` y el descriptor 9 sobre el candado real, y
 * el guion se cree anidado, hace `exec true` y sale 0. Se cierra el 9 y se quita la marca para que
 * el guion mida su propio candado de mentira; sin esto la prueba depende de cómo se lanzó. */
const SIN_ANIDAMIENTO = 'exec 9>&-; ';
function correr(d, extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.CM_HEAVY_HELD;
  return execFileSync('bash', ['-c', `${SIN_ANIDAMIENTO}exec bash "$1" true`, 'bash', d.guion], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
    // MIN_DISCO_GB altísimo: el guion siempre acaba en 75, así se mide el preflight entero (que es
    // donde vive la poda). `systemd-run` no se ejecuta nunca, así que la caja vale para esto.
    env: {
      ...env,
      CM_HEAVY_LOCK: d.lock,
      CM_TARGET_BASE: d.target,
      CM_HEAVY_MIN_MB: '0',
      CM_HEAVY_MIN_DISK_GB: '9999',
      CM_HEAVY_LIMPIAR_BAJO_GB: '9999',
      // Objetivo imposible: si fuera alcanzable (el disco de la 89 tiene decenas de GB libres), la
      // poda no borraría nada y la prueba pasaría sin haberla ejercitado.
      CM_HEAVY_OBJETIVO_LIMPIEZA_GB: '9999',
      CM_HEAVY_ESPERA: '5',
      CM_HEAVY_LOG: path.join(d.raiz, 'esperas.log'),
      ...extra,
    },
  });
}

test('cm-heavy poda targets muertos antes de rendirse por disco (F3)', { skip: OMITIR }, () => {
  const d = caja();
  try {
    const viejo = targetViejo(d, 'proyecto_main');
    let salida = '';
    let codigo = 0;
    try {
      correr(d);
    } catch (e) {
      salida = `${e.stdout ?? ''}${e.stderr ?? ''}`;
      codigo = e.status;
    }
    assert.equal(codigo, 75, `debía fallar por disco; salida:\n${salida}`);
    assert.match(salida, /poda automática de targets antes de compilar/);
    assert.match(salida, /targets muertos podados/);
    assert.equal(existsSync(viejo), false, 'no podó el target muerto');
    assert.match(salida, /tras poda automática \(mínimo 9999\); bloqueo real/);
  } finally {
    rmSync(d.raiz, { recursive: true, force: true });
  }
});

test('cm-heavy no poda un target que usa un proceso (F3)', { skip: OMITIR }, async () => {
  const d = caja();
  // `sleep` con cwd dentro del target: el mapa de /proc tiene que verlo aunque el mtime sea viejo.
  // Vive 120 s porque la corrida del guion tarda; con 5 s el proceso moría antes de la poda y la
  // prueba habría pasado por el motivo equivocado.
  const hijo = spawn('sleep', ['120'], { cwd: targetViejo(d, 'proyecto_main'), stdio: 'ignore' });
  try {
    const vivo = path.join(d.target, 'proyecto_main');
    // El `realpath` importa: termina en `proyecto_main` y la ruta de /proc/<pid>/cwd es la real.
    assert.ok(await esperarA(() => {
      try { return readlinkSync(`/proc/${hijo.pid}/cwd`) === vivo; } catch { return false; }
    }), 'el proceso de prueba no llegó a tener ese cwd');
    let salida = '';
    try {
      correr(d);
    } catch (e) {
      salida = `${e.stdout ?? ''}${e.stderr ?? ''}`;
      assert.equal(e.status, 75, `debía fallar por disco; salida:\n${salida}`);
    }
    assert.equal(existsSync(vivo), true, `borró un target en uso; salida:\n${salida}`);
  } finally {
    hijo.kill('SIGKILL');
    rmSync(d.raiz, { recursive: true, force: true });
  }
});

test('cm-heavy no poda su propio CARGO_TARGET_DIR aunque esté viejo (F3)', { skip: OMITIR }, () => {
  const d = caja();
  try {
    const propio = targetViejo(d, 'proyecto_main');
    let salida = '';
    try {
      correr(d, { CARGO_TARGET_DIR: propio });
    } catch (e) {
      salida = `${e.stdout ?? ''}${e.stderr ?? ''}`;
    }
    assert.equal(existsSync(propio), true, `borró el target de su propio build; salida:\n${salida}`);
  } finally {
    rmSync(d.raiz, { recursive: true, force: true });
  }
});

test('cm-heavy no toca un target recién escrito (F3)', { skip: OMITIR }, () => {
  const d = caja();
  try {
    const reciente = targetViejo(d, 'proyecto_main', 0);
    let salida = '';
    try {
      correr(d);
    } catch (e) {
      salida = `${e.stdout ?? ''}${e.stderr ?? ''}`;
    }
    assert.equal(existsSync(reciente), true, `borró un target de la última hora; salida:\n${salida}`);
  } finally {
    rmSync(d.raiz, { recursive: true, force: true });
  }
});

test('cm-heavy avisa a quién espera cuando entra en cola (F3)', { skip: OMITIR }, async () => {
  const d = caja();
  // El tenedor es un bash que abre el candado y duerme: mientras vive, el lock es suyo. Va
  // separado del hilo (spawn, no execFileSync) porque execFileSync esperaría a que terminara.
  const tenedor = spawn('bash', ['-c', `exec 9>>"${d.lock}"; flock 9; echo $$ > "${d.lock}.owner"; exec sleep 60`], {
    stdio: 'ignore',
    detached: true,
  });
  try {
    assert.ok(await esperarA(() => {
      try { return readFileSync(`${d.lock}.owner`, 'utf8').trim().length > 0; } catch { return false; }
    }), 'el tenedor no llegó a escribir su buzón');
    const pid = readFileSync(`${d.lock}.owner`, 'utf8').trim();
    let salida = '';
    let codigo = 0;
    try {
      correr(d, { CM_HEAVY_ESPERA: '0' });
    } catch (e) {
      salida = `${e.stdout ?? ''}${e.stderr ?? ''}`;
      codigo = e.status;
    }
    assert.equal(codigo, 75, `debía rendirse en la cola; salida:\n${salida}`);
    assert.match(salida, new RegExp(`en cola hasta 0 s; lock ocupado por PID ${pid}`), `salida:\n${salida}`);
    // El registro de esperas deja la línea de tiempo agotado (20AA-8).
    assert.match(readFileSync(path.join(d.raiz, 'esperas.log'), 'utf8'), /estado=tiempo_agotado/);
  } finally {
    try { process.kill(-tenedor.pid, 'SIGKILL'); } catch {
      try { tenedor.kill('SIGKILL'); } catch { /* ya terminó. */ }
    }
    rmSync(d.raiz, { recursive: true, force: true });
  }
});
