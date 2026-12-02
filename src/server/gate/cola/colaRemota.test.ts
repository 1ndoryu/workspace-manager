/* La cola remota serializa y no atasca el taller (plan 02CA-1/F4).
 * [por que] El fallo real fue 3 `Arranque gate` en paralelo: el tercero llegaba a la 89 después de
 * los 200 s del `fetch` y su trabajo se tiraba. Aquí se fija el orden de llegada, que el turno se
 * cede también cuando el trabajo falla y que el tope de concurrencia no se puede desbordar. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { concurrenciaRemota, crearCola } from './colaRemota.js';

const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('la concurrencia por defecto es 1 y el entorno no puede pasar de 2', () => {
  assert.equal(concurrenciaRemota({}), 1);
  assert.equal(concurrenciaRemota({ WM_GATE_CONCURRENCIA_REMOTA: '2' }), 2);
  assert.equal(concurrenciaRemota({ WM_GATE_CONCURRENCIA_REMOTA: '9' }), 2, 'más de 2 es la estampida que se evita');
  assert.equal(concurrenciaRemota({ WM_GATE_CONCURRENCIA_REMOTA: 'basura' }), 1);
  assert.equal(concurrenciaRemota({ WM_GATE_CONCURRENCIA_REMOTA: '0' }), 1);
});

test('una sola plaza: el segundo trabajo espera a que termine el primero (FIFO)', async () => {
  const cola = crearCola(1);
  const orden: string[] = [];
  const t1 = cola.ejecutar('a', async () => {
    orden.push('a-inicio');
    await esperar(30);
    orden.push('a-fin');
    return 'a';
  });
  const t2 = cola.ejecutar('b', async () => {
    orden.push('b-inicio');
    return 'b';
  });
  assert.deepEqual(await Promise.all([t1, t2]), ['a', 'b']);
  assert.deepEqual(orden, ['a-inicio', 'a-fin', 'b-inicio']);
});

test('el turno se cede también cuando el trabajo falla: la cola no se atasca', async () => {
  const cola = crearCola(1);
  const falla = cola.ejecutar('a', async () => {
    throw new Error('análisis roto');
  });
  const despues = cola.ejecutar('b', async () => 'b');
  await assert.rejects(falla, /análisis roto/);
  assert.equal(await despues, 'b');
  assert.deepEqual(cola.estado(), { activos: 0, enEspera: 0 });
});

test('con dos plazas corren dos a la vez y el tercero espera', async () => {
  const cola = crearCola(2);
  let enCurso = 0;
  let maximo = 0;
  const trabajo = async () => {
    enCurso += 1;
    maximo = Math.max(maximo, enCurso);
    await esperar(20);
    enCurso -= 1;
  };
  await Promise.all([cola.ejecutar('a', trabajo), cola.ejecutar('b', trabajo), cola.ejecutar('c', trabajo)]);
  assert.equal(maximo, 2, 'más de dos a la vez desborda la plaza');
  assert.deepEqual(cola.estado(), { activos: 0, enEspera: 0 });
});

test('avisar solo a quien espera, con su puesto en la cola', async () => {
  const avisos: string[] = [];
  const cola = crearCola(1, (m) => avisos.push(m));
  const t1 = cola.ejecutar('primero', async () => {
    await esperar(30);
  });
  const t2 = cola.ejecutar('segundo', async () => undefined);
  await Promise.all([t1, t2]);
  assert.equal(avisos.length, 1, `avisos: ${avisos.join(' | ')}`);
  assert.match(avisos[0], /segundo: en cola remota \(1º turno, 1 en curso\)/);
});
