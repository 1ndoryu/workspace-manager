/* Cola FIFO de análisis remotos (plan 02CA-1/F4).
 * [por que] Hasta hoy cada `Arranque gate` lanzaba el suyo contra la 89: tres agentes a la vez
 * mandaban tres `cargo test`/`tsc` en paralelo, se peleaban por `cm-heavy` y el tercero llegaba
 * a la cola pasados los 200 s del `fetch` del CLI. Serializar aquí, antes de tocar ssh, es lo que
 * evita que el trabajo se descarte después de haber consumido la espera.
 * [por que no `cm-heavy`] El candado de la 89 no sirve para esto: allí la espera ya se agota y el
 * trabajo queda encolado sin dueño visible. La cola del portátil sabe qué proyecto espera y desde
 * cuándo, y devuelve el turno en orden de llegada.
 * Concurrencia por defecto 1; `WM_GATE_CONCURRENCIA_REMOTA` la sube, con tope 2 (más que eso es
 * exactamente la estampida que se quiere evitar). */

const MAX_CONCURRENCIA = 2;

export function concurrenciaRemota(entorno: NodeJS.ProcessEnv = process.env): number {
  const n = Number(entorno.WM_GATE_CONCURRENCIA_REMOTA ?? 1);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(MAX_CONCURRENCIA, Math.floor(n));
}

export interface Cola {
  ejecutar<T>(etiqueta: string, trabajo: () => Promise<T>): Promise<T>;
  /* Turnos esperando ahora mismo y cuántos están corriendo: lo lee el aviso de espera. */
  estado(): { activos: number; enEspera: number };
}

/* Cola FIFO con un número acotado de turnos simultáneos. El turno se cede SIEMPRE (éxito o
 * fallo): una cola que se atasca en el primer error deja al resto de agentes sin taller. */
export function crearCola(concurrencia: number = 1, avisar: (mensaje: string) => void = () => {}): Cola {
  const limite = Math.max(1, Math.min(MAX_CONCURRENCIA, Math.floor(concurrencia) || 1));
  let activos = 0;
  const espera: Array<() => void> = [];

  const ceder = (): void => {
    activos -= 1;
    const siguiente = espera.shift();
    if (siguiente) siguiente();
  };

  const turno = (): Promise<void> => {
    if (activos < limite) {
      activos += 1;
      return Promise.resolve();
    }
    /* `activos` NO se toca aquí: el turno pasa del que termina al que espera, no se suma otro. */
    return new Promise<void>((resolver) => {
      espera.push(() => {
        activos += 1;
        resolver();
      });
    });
  };

  return {
    async ejecutar<T>(etiqueta: string, trabajo: () => Promise<T>): Promise<T> {
      if (activos >= limite) {
        // Un aviso solo: quien espera debe saber que está en cola y no colgado.
        avisar(`[gate] ${etiqueta}: en cola remota (${espera.length + 1}º turno, ${activos} en curso)`);
      }
      await turno();
      try {
        return await trabajo();
      } finally {
        ceder();
      }
    },
    estado: () => ({ activos, enEspera: espera.length }),
  };
}

/* Una sola cola por proceso: es la del backend, que es quien habla con la 89. */
export const colaRemota: Cola = crearCola(concurrenciaRemota(), (m) => process.stderr.write(`${m}\n`));

/* Atajo para envolver un tramo remoto sin cerrar sobre la cola global (tests). */
export function enCola<T>(etiqueta: string, trabajo: () => Promise<T>, cola: Cola = colaRemota): Promise<T> {
  return cola.ejecutar(etiqueta, trabajo);
}
