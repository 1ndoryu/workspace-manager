/* Tests de la marca de flush compartida entre el backend y el CLI (F4).
 * [por que] Es la pieza que ahorra el segundo `mutagen sync flush`: si miente (dice «sirve» con
 * un árbol que cambió), el análisis mide una réplica vieja. Por eso se prueba el caso negativo. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VENTANA_FLUSH_MS, flushSirve, marcarFlush } from './flushReciente.js';

/* Igual que el resto de tests del servidor: `mkdtemp` en el temporal del sistema y se borra. */
const BASE = join(tmpdir(), 'flush-tests');

function raiz() {
  mkdirSync(BASE, { recursive: true });
  return mkdtempSync(join(BASE, 'r-'));
}

test('sin marca no hay flush que aprovechar', () => {
  const r = raiz();
  try {
    assert.equal(flushSirve('p', 'huella', Date.now(), r), false);
  } finally {
    rmSync(r, { recursive: true, force: true });
  }
});

test('marca reciente con la misma huella ahorra el flush', () => {
  const r = raiz();
  try {
    marcarFlush('p', 'abc', r);
    assert.equal(flushSirve('p', 'abc', Date.now(), r), true);
  } finally {
    rmSync(r, { recursive: true, force: true });
  }
});

test('si el árbol cambió después del flush, se vuelve a sincronizar', () => {
  const r = raiz();
  try {
    marcarFlush('p', 'abc', r);
    assert.equal(flushSirve('p', 'distinta', Date.now(), r), false);
  } finally {
    rmSync(r, { recursive: true, force: true });
  }
});

test('la ventana caduca y una marca futura (reloj movido) no vale', () => {
  const r = raiz();
  try {
    mkdirSync(join(r, 'data', 'flush'), { recursive: true });
    writeFileSync(join(r, 'data', 'flush', 'p.json'), JSON.stringify({ clave: 'p', cuando: 1_000, huella: 'abc' }));
    assert.equal(flushSirve('p', 'abc', 1_000 + VENTANA_FLUSH_MS + 1, r), false);
    assert.equal(flushSirve('p', 'abc', 999, r), false);
  } finally {
    rmSync(r, { recursive: true, force: true });
  }
});

test('sin huella (no es repo o git falló) siempre se sincroniza', () => {
  const r = raiz();
  try {
    marcarFlush('p', null, r);
    assert.equal(flushSirve('p', null, Date.now(), r), false);
  } finally {
    rmSync(r, { recursive: true, force: true });
  }
});
