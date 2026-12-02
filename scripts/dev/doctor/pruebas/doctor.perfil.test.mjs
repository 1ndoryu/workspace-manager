/* El aviso de perfil no puede pedir reescribir un Cargo.toml sano (02CA-1/F2).
 * [por que] Cargo cuenta `debug = 1` como line-tables-only: buscar la cadena literal marcaba
 * tres proyectos del área como «sin [profile.dev] adelgazado» teniendo el perfil bueno. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { detectarRust, perfilDevAdelgazado } from '../../doctor.mjs';
import { raizTemporales } from '../../../shared/rutas.mjs';

const PERFIL = (cuerpo) => `[package]\nname = "x"\n\n[profile.dev]\n${cuerpo}\n`;

test('debug = 1 (line-tables-only en Cargo) cuenta como perfil adelgazado', () => {
  assert.equal(perfilDevAdelgazado(PERFIL('opt-level = 0\ndebug = 1\nincremental = true')), true);
});

test('la forma literal nueva también vale', () => {
  assert.equal(perfilDevAdelgazado(PERFIL('debug = "line-tables-only"')), true);
  assert.equal(perfilDevAdelgazado(PERFIL('debug = 0')), true);
});

test('debug completo (2, true, full) no es perfil adelgazado', () => {
  for (const cuerpo of ['debug = 2', 'debug = true', 'debug = "full"']) {
    assert.equal(perfilDevAdelgazado(PERFIL(cuerpo)), false, cuerpo);
  }
});

test('sin [profile.dev] o sin debug explícito no hay perfil adelgazado', () => {
  assert.equal(perfilDevAdelgazado('[package]\nname = "x"\n'), false);
  assert.equal(perfilDevAdelgazado(PERFIL('opt-level = 0')), false);
});

test('el nombre de un crate no se confunde con la clave debug', () => {
  assert.equal(perfilDevAdelgazado('[profile.dev]\ndebug = 1\n\n[dependencies]\ndebug = "2"'), true);
});

/* Punta a punta con el chequeo: un manifiesto sano no genera aviso, uno con debug full sí. */
function fixture(manifiesto) {
  mkdirSync(raizTemporales(), { recursive: true });
  const raiz = mkdtempSync(join(raizTemporales(), 'wm-perfil-test-'));
  writeFileSync(join(raiz, 'Cargo.toml'), manifiesto);
  const registro = {
    entradas: new Map([
      ['fixture', { id: 'fixture', ruta: raiz, boton: [['cargo', 'run']], env: { RUSTC_WRAPPER: 'sccache' } }],
    ]),
  };
  return { raiz, registro };
}

test('detectarRust no avisa de perfil en un manifiesto con debug = 1', () => {
  const { raiz, registro } = fixture(PERFIL('opt-level = 0\ndebug = 1'));
  try {
    const avisos = detectarRust(registro, { incluirLimpiador: false, stats: { peticiones: 0, hit: 100 } });
    assert.equal(avisos.filter((a) => a.chequeo === 'perfil').length, 0);
  } finally {
    rmSync(raiz, { recursive: true, force: true });
  }
});

test('detectarRust avisa cuando el manifiesto trae debug completo', () => {
  const { raiz, registro } = fixture(PERFIL('opt-level = 0\ndebug = 2'));
  try {
    const avisos = detectarRust(registro, { incluirLimpiador: false, stats: { peticiones: 0, hit: 100 } });
    assert.equal(avisos.filter((a) => a.chequeo === 'perfil').length, 1);
  } finally {
    rmSync(raiz, { recursive: true, force: true });
  }
});
