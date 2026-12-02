/* Binario Rust de un botón remoto: qué `cargo run` esconde y cómo se lanza sin vivir en el target.
 * [por que] Un servidor que corre desde /var/tmp/glory-target/<proyecto>_<rama>/debug/<bin>
 * bloquea el borrado de ese target y cm-sweep no puede podar (20AA-33). Copiado a
 * ~/taller/_bin/<id>/ (fuera de la réplica Mutagen y dentro de la lista `$NUNCA` de cm-sweep),
 * el target queda libre en cuanto termina el build.
 * Puro: no toca disco; quien lo llama le pasa el lector de Cargo.toml. */

// Tokeniza respetando comillas simples y dobles: `sh -c` lleva el comando real dentro de una cadena.
export function dividir(texto) {
  const piezas = [];
  let actual = '';
  let comilla = null;
  for (const c of String(texto ?? '')) {
    if (comilla) {
      if (c === comilla) comilla = null;
      else actual += c;
    } else if (c === "'" || c === '"') {
      comilla = c;
    } else if (/\s/.test(c)) {
      if (actual) piezas.push(actual);
      actual = '';
    } else {
      actual += c;
    }
  }
  if (actual) piezas.push(actual);
  return piezas;
}

// Pares `K=V` delante del comando, con o sin `env`. Se conservan al lanzar el binario: son la
// configuración real del servicio (URL de BD, host público...).
function separarEnv(argv) {
  let i = argv[0] === 'env' ? 1 : 0;
  const pares = [];
  while (i < argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[i])) {
    pares.push(argv[i]);
    i += 1;
  }
  return { pares, resto: argv.slice(i) };
}

// Flags de cargo que consumen el argumento siguiente: sin esto, el valor de `--features` se leería
// como un nombre de binario. Todo lo demás antes de `--` invalida la reescritura (no se adivina).
const CON_VALOR = new Set(['--bin', '--manifest-path', '--package', '-p', '--features', '-F', '--example', '--profile', '--target']);
const SUELTOS = new Set(['--release', '-q', '--quiet', '-r']);

/* Analiza la cola de `cargo run` (lo que va tras el subcomando).
 * `ok: false` si hay algo que no se entiende: quien llama deja el botón como estaba. */
export function colaCargoRun(tokens) {
  const datos = { bin: null, paquete: null, manifiesto: null, args: [], ok: true };
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t === '--') {
      datos.args = tokens.slice(i + 1);
      return datos;
    }
    const corte = t.indexOf('=');
    const clave = corte > 0 && t.startsWith('-') ? t.slice(0, corte) : t;
    if (SUELTOS.has(clave)) continue;
    if (!CON_VALOR.has(clave)) {
      // [por que] Un argumento suelto o un flag desconocido no se puede colocar con seguridad en la
      // línea del binario: se deja el botón intacto en vez de lanzar algo distinto.
      datos.ok = false;
      return datos;
    }
    const v = corte > 0 ? t.slice(corte + 1) : tokens[(i += 1)];
    if (v === undefined) {
      datos.ok = false;
      return datos;
    }
    if (clave === '--bin') datos.bin = v;
    else if (clave === '--manifest-path') datos.manifiesto = v;
    else if (clave === '--package' || clave === '-p') datos.paquete = v;
  }
  return datos;
}

export const esCargoRun = (argv) => {
  const { resto } = separarEnv(argv);
  return resto[0] === 'cargo' && resto[1] === 'run';
};

/* El `cargo run ...` que hay dentro del botón, sea el comando entero o un tramo de `sh -c`
 * (el botón de glory-pulse carga `.env` con `set -a; . ./.env` antes). Devuelve el argv de cargo
 * ya troceado, o null si no hay ninguno. */
export function cargoInterno(argv) {
  if (esCargoRun(argv)) return separarEnv(argv).resto;
  if ((argv[0] === 'sh' || argv[0] === 'bash') && argv[1] === '-c' && typeof argv[2] === 'string') {
    const m = /(?:^|[;&|]\s*)(?:exec\s+)?(cargo\s+run\b[^;&|]*)/.exec(argv[2]);
    return m ? dividir(m[1]) : null;
  }
  return null;
}

/* Cargo.toml → nombre del paquete y binarios declarados.
 * [por que] Solo la cabecera de cada sección: un `name` de `[dependencies]` no es de este paquete,
 * y `[[bin]]` puede declarar un nombre distinto al del paquete. */
export function parsearCargoToml(texto) {
  const secciones = String(texto ?? '').split(/^\s*\[/m).map((s) => `[${s}`);
  const valor = (seccion, clave) => {
    const m = new RegExp(`^\\s*${clave}\\s*=\\s*"([^"]+)"`, 'm').exec(seccion.replace(/^\[[^\]]*\]/, ''));
    return m ? m[1] : null;
  };
  const paquete = secciones.find((s) => s.startsWith('[package]'));
  const bins = secciones.filter((s) => s.startsWith('[[bin]]')).map((s) => valor(s, 'name')).filter(Boolean);
  return { nombrePaquete: paquete ? valor(paquete, 'name') : null, bins };
}

/* Nombre del binario que hay que lanzar. `manifiesto` es la ruta relativa al proyecto que trae el
 * botón (`--manifest-path pulse/Cargo.toml`), si la hay. Lanza si no se puede saber: arrancar el
 * paquete equivocado da un servicio muerto y un log que no lo explica. */
export function nombreBinario(argv, { dirProyecto, leerToml }) {
  const interno = cargoInterno(argv);
  if (!interno) return null;
  const cola = colaCargoRun(interno.slice(2));
  if (!cola.ok) return null;
  if (cola.bin) return { bin: cola.bin, manifiesto: cola.manifiesto };
  const dirManifiesto = cola.manifiesto
    ? `${dirProyecto}/${cola.manifiesto.replace(/\/?Cargo\.toml$/, '')}`
    : dirProyecto;
  const { nombrePaquete, bins } = parsearCargoToml(leerToml(`${dirManifiesto}/Cargo.toml`));
  // [por que] Un `[[bin]]` con nombre propio gana: `cargo run` lanza ese binario, no el del paquete.
  const bin = cola.paquete ?? bins[0] ?? nombrePaquete ?? null;
  if (!bin) throw new Error(`botonRemoto '${argv.join(' ')}': sin --bin, [package].name ni [[bin]] en ${dirManifiesto}/Cargo.toml`);
  return { bin, manifiesto: cola.manifiesto };
}

/* Sustituye `cargo run <flags>` por `<rutaBin> <args>` conservando `env K=V` y, si el comando va
 * dentro de `sh -c '...'`, el resto de la cadena (`. ./.env`, `set -a`, ...).
 * Devuelve null si el botón no es un `cargo run` reescribible: el llamante lo deja tal cual. */
export function reescribirLanzamiento(argv, rutaBin) {
  if (!esCargoRun(argv)) {
    // `sh -c '<cadena>'`: se reescribe solo la orden `cargo run` dentro de la cadena.
    if ((argv[0] === 'sh' || argv[0] === 'bash') && argv[1] === '-c' && typeof argv[2] === 'string') {
      const dentro = argv[2].replace(/(^|;|&&|\s)(?:exec\s+)?cargo\s+run\b([^;|&]*)/g, (todo, prefijo, colaTexto) => {
        const cola = colaCargoRun(dividir(colaTexto));
        if (!cola.ok) return todo;
        const fin = [rutaBin, ...cola.args.map((a) => (/\s/.test(a) ? `"${a}"` : a))].join(' ');
        return `${prefijo === ' ' ? ' ' : prefijo}exec ${fin}`;
      });
      return dentro === argv[2] ? null : [argv[0], argv[1], dentro, ...argv.slice(3)];
    }
    return null;
  }
  const { pares, resto } = separarEnv(argv);
  const cola = colaCargoRun(resto.slice(2));
  if (!cola.ok) return null;
  // [por que] Cada pieza se entrecomilla después para el shell. `'K=V'` suelto no es una asignación
  // (bash responde «No such file or directory» y el servicio arranca sin esa variable); con `env`
  // delante, `env 'K=V' bin` sí la aplica. Sin pares se sigue lanzando el binario a secas.
  return [...(pares.length ? ['env'] : []), ...pares, rutaBin, ...cola.args];
}
