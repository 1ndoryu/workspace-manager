/* Marca del último `mutagen sync flush` de un proyecto (plan 02CA-1/F4).
 * [por que] `gate --cierre` hace dos flushes del mismo árbol: el del análisis (backend) y el
 * del autogate (CLI), separados por segundos. El segundo es trabajo puro de Mutagen y, con la
 * cola de análisis delante, encima llega tarde. La marca se deja en `data/flush/<clave>.json`
 * porque quien pregunta vive en otro proceso que quien la escribe.
 * [por que la huella] «Hace 15 s» no basta: si algo cambió en el árbol después del flush, la
 * réplica ya no coincide y hay que sincronizar. La huella es la de `git status --porcelain`.
 * El mismo formato lo lee `scripts/dev/proyecto/gate.mjs`: cambiarlo aquí exige cambiarlo allí. */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { BIN_GIT } from '../../plataforma/sistema/binarios.js';
import { RAIZ_REPO } from '../../plataforma/rutas.js';

const ejecutar = promisify(execFile);
export const VENTANA_FLUSH_MS = 15_000;

/* `raiz` es una costura para los tests: en producción siempre es la raíz del repo. */
const rutaMarca = (clave: string, raiz: string): string => join(raiz, 'data', 'flush', `${clave}.json`);

/* Huella del árbol según git: cambios sin commit y sin seguimiento. null si no es un repo. */
export async function huellaGit(ruta: string): Promise<string | null> {
  try {
    const { stdout } = await ejecutar(BIN_GIT, ['-C', ruta, 'status', '--porcelain', '-z'], {
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    });
    return stdout;
  } catch {
    return null;
  }
}

/* Anota que la réplica de `clave` acaba de quedar al día. */
export function marcarFlush(clave: string, huella: string | null, raiz: string = RAIZ_REPO): void {
  try {
    const ruta = rutaMarca(clave, raiz);
    mkdirSync(join(raiz, 'data', 'flush'), { recursive: true });
    writeFileSync(ruta, `${JSON.stringify({ clave, cuando: Date.now(), huella })}\n`);
  } catch {
    /* Sin marca se sincroniza igual: es una optimización, no un requisito. */
  }
}

/* ¿Sirve el flush que ya se hizo? Solo si fue hace menos de la ventana y el árbol no cambió. */
export function flushSirve(clave: string, huella: string | null, ahora = Date.now(), raiz: string = RAIZ_REPO): boolean {
  const ruta = rutaMarca(clave, raiz);
  if (!existsSync(ruta)) return false;
  try {
    const m = JSON.parse(readFileSync(ruta, 'utf8')) as { cuando?: unknown; huella?: unknown };
    if (typeof m.cuando !== 'number' || ahora - m.cuando > VENTANA_FLUSH_MS || ahora < m.cuando) return false;
    /* `huella === null` (no es repo) no permite decidir: se sincroniza, que es el camino seguro. */
    return huella !== null && m.huella === huella;
  } catch {
    return false;
  }
}
