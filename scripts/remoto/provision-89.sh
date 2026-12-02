#!/usr/bin/env bash
# provision-89.sh: reconstruye el taller remoto (VPS 89, Ubuntu 24.04) en una VPS vacía.
# Plan: Agente/planes/plan-taller-remoto-vps89-2026-10-14.md (F0, F1 y reglas de F8).
# Idempotente: relanzarlo no cambia lo ya correcto. Sin secretos: la clave pública se pasa por ruta.
# Ejecutar como root y solo con autorización por lote (AGENTS §9.1). No crea el disco de respaldo
# ni los slices de systemd: eso lo decide la medición de F1.
#
# Uso:
#   provision-89.sh --clave-publica /ruta/id_ed25519.pub [--sin-coolify-stop]
set -euo pipefail

# Nombres y rutas del taller: por defecto los de la 89; otro servidor los fija por entorno, sin tocar el script.
USUARIO_TALLER="${TALLER_USUARIO:-dev}"
HOME_TALLER="${TALLER_HOME:-/home/$USUARIO_TALLER}"
CACHE_SCCACHE="${CM_SCCACHE_DIR:-/var/cache/sccache}"
TARGET_BASE="${CM_TARGET_BASE:-/var/tmp/glory-target}"
# [por que] El nombre entra en SQL y en useradd sin comillas: solo identificadores simples.
[[ "$USUARIO_TALLER" =~ ^[a-z_][a-z0-9_-]*$ ]] || { echo "TALLER_USUARIO no válido: $USUARIO_TALLER" >&2; exit 2; }

CLAVE_PUB=""
PARAR_COOLIFY=1
while (($#)); do
  case "$1" in
    --clave-publica) CLAVE_PUB="${2:?falta la ruta de la clave pública}"; shift 2 ;;
    --sin-coolify-stop) PARAR_COOLIFY=0; shift ;;
    *) echo "argumento desconocido: $1" >&2; exit 2 ;;
  esac
done

if [[ $EUID -ne 0 ]]; then
  echo "provision-89: requiere root" >&2
  exit 1
fi

log() { printf '[provision] %s\n' "$*"; }

# 1. Paquetes del sistema (apt es idempotente). unzip lo exige el instalador de fnm (paso 10).
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq git tmux curl ca-certificates unzip build-essential pkg-config libssl-dev \
  clang lld ufw fail2ban unattended-upgrades postgresql postgresql-16-pgvector
log "paquetes del sistema instalados"

# 2. Usuario del taller: sin sudo, sin docker, contraseña bloqueada, login solo por clave.
if ! id "$USUARIO_TALLER" &>/dev/null; then
  useradd -m -d "$HOME_TALLER" -s /bin/bash "$USUARIO_TALLER"
  log "usuario $USUARIO_TALLER creado"
fi
usermod -p '*' "$USUARIO_TALLER"
for grupo in sudo docker adm lxd; do
  if id -nG "$USUARIO_TALLER" | tr ' ' '\n' | grep -qx "$grupo"; then
    gpasswd -d "$USUARIO_TALLER" "$grupo" >/dev/null
    log "$USUARIO_TALLER quitado del grupo $grupo"
  fi
done

install -d -m 700 -o "$USUARIO_TALLER" -g "$USUARIO_TALLER" "$HOME_TALLER/.ssh"
if [[ -n "$CLAVE_PUB" ]]; then
  [[ -f "$CLAVE_PUB" ]] || { echo "provision-89: no existe $CLAVE_PUB" >&2; exit 1; }
  CLAVE=$(head -n 1 "$CLAVE_PUB")
  AUT="$HOME_TALLER/.ssh/authorized_keys"
  touch "$AUT"
  grep -qxF "$CLAVE" "$AUT" || printf '%s\n' "$CLAVE" >> "$AUT"
  chown "$USUARIO_TALLER:$USUARIO_TALLER" "$AUT"
  chmod 600 "$AUT"
  log "clave pública de $USUARIO_TALLER instalada"
fi

# 3. sshd: sin contraseña (drop-in propio; se valida antes de recargar).
cat > /etc/ssh/sshd_config.d/10-taller.conf <<'EOF'
# Gestionado por provision-89.sh
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
EOF
sshd -t
systemctl reload ssh
log "sshd: solo clave"

# 4. Red: ufw con entrada denegada salvo 22 (F8 retira el 22 público tras probar la red privada).
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw allow 22/tcp comment 'ssh; publico hasta F8' >/dev/null
ufw --force enable >/dev/null
systemctl enable --now fail2ban >/dev/null
log "ufw activo (entrada denegada, 22 permitido) y fail2ban activo"

# 5. Actualizaciones de seguridad automáticas.
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF
systemctl enable --now unattended-upgrades >/dev/null
log "unattended-upgrades activo"

# 6. Swap de 4 GiB si no hay ninguna (la 89 ya la tenía creada).
if ! swapon --show --noheadings | grep -q .; then
  fallocate -l 4G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  log "swap de 4 GiB creada"
fi

# 7. Coolify: se detiene y no se borra; no se reinicia con el sistema.
if ((PARAR_COOLIFY)) && command -v docker >/dev/null; then
  for contenedor in coolify coolify-proxy coolify-sentinel coolify-redis coolify-db; do
    if docker ps -q --filter "name=^${contenedor}$" | grep -q .; then
      docker stop "$contenedor" >/dev/null
      log "parado $contenedor (no borrado)"
    fi
    if docker ps -aq --filter "name=^${contenedor}$" | grep -q .; then
      docker update --restart=no "$contenedor" >/dev/null
    fi
  done
fi

# 8. PostgreSQL para tests: solo socket local (peer), sin contraseña, rol del taller sin superusuario.
systemctl enable --now postgresql >/dev/null
EXISTE_ROL=$(runuser -u postgres -- psql -v ON_ERROR_STOP=1 -tAc "SELECT 1 FROM pg_roles WHERE rolname='$USUARIO_TALLER'")
if [[ "$EXISTE_ROL" != 1 ]]; then
  runuser -u postgres -- psql -v ON_ERROR_STOP=1 -qc "CREATE ROLE $USUARIO_TALLER LOGIN CREATEDB"
  log "rol de PostgreSQL $USUARIO_TALLER creado"
fi

# 9. Cola de compilación: un build pesado a la vez, con techo de memoria y preflight.
install -d -m 755 -o "$USUARIO_TALLER" -g "$USUARIO_TALLER" "$CACHE_SCCACHE" "$TARGET_BASE"
cat > /usr/local/bin/cm-heavy <<'EOF'
#!/usr/bin/env bash
# Builds pesados de a uno (flock), con techo de memoria y preflight (plan F1, Presupuesto de RAM).
# MemoryMax=4G acota el build: si se pasa, el OOM lo mata DENTRO de su scope y la maquina sigue viva.
# El suelo (MIN_MB) iba a ser el techo del build (4G) MAS 512 MB de margen para el resto (Postgres,
# tmux dev, dockerd, opencode): 4608. Bajado de 6144 a 4608 el 2026-10-17 (peticion de la usuaria:
# 6144 dejaba fuera builds que si caben). El 2026-10-25 la usuaria lo bajo a 4096 para desbloquear
# gates bloqueados por RAM (4,0-4,4 GB libres): ese margen de 512 MB ya no existe y el resto de
# procesos puede quedar justo; vigilar OOM. Por debajo de 4096 el build admitido no cabe nunca.
# Sale con 75 si no puede ejecutar (memoria o disco): el build no arranca y el mensaje dice que falta.
# cm-sweep limpia antes (F5).
set -euo pipefail
# [F0 2026-12-02] 109 de 1028 esperas acabaron en `tiempo_agotado` y 37 fueron solo de ese día: los
# builds del taller duran más de 600 s (el gate de un proyecto Rust pasa de 20 min), así que 600 s
# cortaba builds que iban a terminar. La espera no cuesta nada mientras no haya nadie delante.
ESPERA="${CM_HEAVY_ESPERA:-900}"
MEM_MAX="${CM_HEAVY_MEM_MAX:-4G}"
MIN_MB="${CM_HEAVY_MIN_MB:-4096}"
MIN_DISCO_GB="${CM_HEAVY_MIN_DISK_GB:-15}"
TARGET_BASE="${CM_TARGET_BASE:-/var/tmp/glory-target}"
# Auto-limpieza preventiva (F3, plan 02CA-1): por debajo de esto se podan targets muertos antes de
# compilar; por debajo de MIN_DISCO_GB, además, se intenta una vez más y si no se llega, se falla.
LIMPIAR_BAJO_GB="${CM_HEAVY_LIMPIAR_BAJO_GB:-20}"
OBJETIVO_LIMPIEZA_GB="${CM_HEAVY_OBJETIVO_LIMPIEZA_GB:-22}"
(($#)) || { echo "uso: cm-heavy <comando...>" >&2; exit 2; }
# [10AA-3] Reentrante: si un cm-heavy ancestro ya tiene el candado, no se vuelve a pedir.
# Se mira de dos formas, porque la marca del entorno no siempre llega: Sentinel filtra el
# entorno al lanzar las etapas del gate y se lleva `CM_HEAVY_HELD` por delante, con lo que el
# `cm-heavy` de dentro esperaba 600 s, salia 75 y el fallo parecia del codigo del proyecto.
#   - `CM_HEAVY_HELD`, que pone el ancestro, y
#   - el descriptor 9, que viaja por herencia y ningun filtro de entorno lo quita: si lo
#     tenemos abierto sobre el candado, lo abrio un ancestro (nadie mas abre ese fichero).
# El preflight de memoria tampoco se repite: el ancestro ya lo hizo con el scope que lo acota.
LOCK="${CM_HEAVY_LOCK:-/run/lock/cm-heavy.lock}"
if [[ -n "${CM_HEAVY_HELD:-}" ]] ||
   { [[ -e /proc/self/fd/9 ]] && [[ "$(readlink /proc/self/fd/9 2>/dev/null)" == *cm-heavy.lock ]]; }; then
  exec "$@"
fi
exec 9>>"$LOCK"
# Registro de esperas [20AA-8]: una línea por espera de 1 s o más, y por tiempo agotado, para
# medir la cola (cuántas esperas pasan de 60 s, cuándo y de qué comando). Solo añade; si no
# puede escribir, el build sigue igual: el registro nunca debe bloquear ni cambiar el resultado.
LOG_ESPERAS="${CM_HEAVY_LOG:-$HOME/.local/share/cm-heavy/esperas.log}"
registrar_espera() {
  local espera="$1" estado="$2"; shift 2
  local cmd="$*"
  cmd="${cmd//$'\n'/ }"; cmd="${cmd:0:160}"
  { mkdir -p "$(dirname "$LOG_ESPERAS")" &&
    printf '%s espera=%ss estado=%s cmd=%s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$espera" "$estado" "$cmd" >> "$LOG_ESPERAS"; } 2>/dev/null || true
}
INICIO_ESPERA=$(date +%s)
# [F3 02CA-1] Mientras espera, el build del taller parece colgado: dice a quién espera (el buzón
# guarda el PID del cm-heavy que tiene el candado) para que se pueda mirar sin adivinar.
if ! flock -n 9; then
  DUENO=$(cat "${LOCK}.owner" 2>/dev/null || true)
  echo "cm-heavy: en cola hasta ${ESPERA} s; lock ocupado por PID ${DUENO:-desconocido}" >&2
  flock -w "$ESPERA" 9 || {
    registrar_espera "$(( $(date +%s) - INICIO_ESPERA ))" tiempo_agotado "$@"
    echo "cm-heavy: otro build ocupa el lock tras ${ESPERA} s" >&2; exit 75; }
fi
ESPERADO=$(( $(date +%s) - INICIO_ESPERA ))
if (( ESPERADO >= 1 )); then registrar_espera "$ESPERADO" adquirido "$@"; fi
# Buzón con nuestro PID: el shell lo conserva al hacer `exec` del scope (`$$` sobrevive), así
# que las etapas de dentro, que pierden `CM_HEAVY_HELD` porque Sentinel filtra el entorno,
# nos encuentran en su cadena de padres y saben que el candado ya es suyo. Vive aparte del
# candado para no mezclar contenido con el fichero que bloquea.
printf '%s\n' "$$" > "${LOCK}.owner" 2>/dev/null || true
DISPONIBLE_MB=$(awk '/^MemAvailable:/ {print int($2 / 1024)}' /proc/meminfo)
if ((DISPONIBLE_MB < MIN_MB)); then
  echo "cm-heavy: ${DISPONIBLE_MB} MB libres (mínimo ${MIN_MB})" >&2
  exit 75
fi
LIBRE_GB=$(df -BG --output=avail / | tail -1 | tr -dc '0-9')

# Auto-limpieza dentro del candado [F3 02CA-1]. Antes, con el disco justo, cm-heavy salía 75 y el
# agente leía «no hay recursos» mientras 7 GB de targets muertos seguían en /var/tmp. Ahora, ya con
# `cm-heavy.lock` tomado, se podan los targets que nadie usa, del más viejo al más nuevo, hasta
# OBJETIVO_LIMPIEZA_GB. Nunca se toca cm-sweep.lock: el orden es siempre sweep -> heavy (§3.3 del
# plan), así que esto no puede cruzarse con un barrido y bloquearse mutuamente.
# Se respeta: rutas de procesos vivos (/proc: cwd, exe, ficheros abiertos) y el CARGO_TARGET_DIR de
# este propio build, aunque su mtime sea viejo.
podar_targets_muertos() {
  local objetivo=$1 mapa t u libre n=0
  [[ -d "$TARGET_BASE" ]] || return 0
  mapa=$(mktemp) || return 0
  # `|| true`: sin procesos usando el target, `grep` no encuentra nada y sale 1; con `set -e` eso
  # mataba el build por una limpieza que iba bien. Un mapa vacío es el caso normal (nadie compila
  # ahí), no un fallo: lo que se borra sigue protegido por el mtime y por CARGO_TARGET_DIR.
  { find /proc/[0-9]*/cwd /proc/[0-9]*/exe -maxdepth 0 -printf '%l\n' 2>/dev/null
    find /proc/[0-9]*/fd -mindepth 1 -maxdepth 1 -printf '%l\n' 2>/dev/null
  } | sed 's/ (deleted)$//' | grep -E "^${TARGET_BASE}(/|$)" | sort -u > "$mapa" || true
  while read -r u t; do
    libre=$(df -BG --output=avail / | tail -1 | tr -dc '0-9')
    (( libre >= objetivo )) && break
    # Un target tocado en la última hora puede ser una compilación sin cm-heavy (build cruzado).
    (( $(date +%s) - ${u:-0} < 3600 )) && continue
    # En uso por cualquier proceso, o es nuestro propio destino: no se toca. Van dos comprobaciones
    # porque el mapa puede traer la ruta exacta (cwd/exe del target) o algo dentro de ella.
    { grep -qxF -- "$t" "$mapa" || grep -qF -- "${t}/" "$mapa"; } && continue
    [[ -n "${CARGO_TARGET_DIR:-}" && "${CARGO_TARGET_DIR%/}" == "$t" ]] && continue
    rm -rf -- "$t" && n=$((n + 1))
  done < <(for t in "$TARGET_BASE"/*/; do
             t=${t%/}; [[ -d "$t" ]] || continue
             u=$(find "$t" -printf '%T@\n' 2>/dev/null | sort -rn | head -1 | cut -d. -f1)
             printf '%s %s\n' "${u:-0}" "$t"
           done | sort -n)
  rm -f "$mapa"
  LIBRE_GB=$(df -BG --output=avail / | tail -1 | tr -dc '0-9')
  (( n > 0 )) && echo "cm-heavy: $n targets muertos podados; ${LIBRE_GB} GB libres (objetivo ${objetivo} GB)" >&2
  return 0
}

if ((LIBRE_GB < LIMPIAR_BAJO_GB)); then
  echo "cm-heavy: ${LIBRE_GB} GB libres (< ${LIMPIAR_BAJO_GB}); poda automática de targets antes de compilar" >&2
  podar_targets_muertos "$OBJETIVO_LIMPIEZA_GB"
fi
if ((LIBRE_GB < MIN_DISCO_GB)); then
  # [F0] 37 de las esperas agotadas del 2026-12-02 las provocó este 75, no la cola. El mensaje dice
  # que ya se limpió: mandar «revisar cm-sweep» cuando el barrido no puede entrar (tiene el lock
  # cm-heavy) es mandar a mirar donde no está el problema.
  echo "cm-heavy: ${LIBRE_GB} GB libres tras poda automática (mínimo ${MIN_DISCO_GB}); bloqueo real (NO borrar a mano)" >&2
  exit 75
fi
if [[ $EUID -eq 0 ]]; then SR=(systemd-run --scope); else SR=(systemd-run --user --scope); fi
# La marca viaja con el scope para que los cm-heavy de dentro sepan que ya estan cubiertos.
export CM_HEAVY_HELD=1
exec "${SR[@]}" -p "MemoryMax=${MEM_MAX}" -- "$@"
EOF
chmod 755 /usr/local/bin/cm-heavy
cat > /usr/lib/tmpfiles.d/cm-heavy.conf <<'EOF'
f /run/lock/cm-heavy.lock 0666 root root -
f /run/lock/cm-heavy.owner 0666 root root -
EOF
systemd-tmpfiles --create /usr/lib/tmpfiles.d/cm-heavy.conf
log "cm-heavy instalado"

# 9b. Limpieza periódica (F5): cm-sweep.sh junto a este script es la única fuente; --instalar es idempotente.
SWEEP_SRC="$(dirname "$(readlink -f "$0")")/cm-sweep.sh"
[[ -f "$SWEEP_SRC" ]] || { echo "falta cm-sweep.sh junto a provision-89.sh" >&2; exit 1; }
bash "$SWEEP_SRC" --instalar
log "cm-sweep instalado (timer cada 15 min)"

# 10. Toolchain del taller (sin root): rustup, componentes, nextest y node LTS con fnm.
runuser -u "$USUARIO_TALLER" -- bash -s <<'EOF'
set -euo pipefail
if [[ ! -x "$HOME/.cargo/bin/rustup" ]]; then
  curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable
fi
. "$HOME/.cargo/env"
rustup component add clippy rustfmt >/dev/null
if [[ ! -x "$HOME/.cargo/bin/cargo-nextest" ]]; then
  curl -LsSf https://get.nexte.st/latest/linux | tar zxf - -C "$HOME/.cargo/bin"
fi
if [[ ! -x "$HOME/.local/bin/fnm" ]]; then
  curl -fsSL https://fnm.vercel.app/install | bash -s -- --install-dir "$HOME/.local/bin" --skip-shell
fi
export PATH="$HOME/.local/bin:$PATH"
fnm install --lts >/dev/null
echo "[provision] toolchain de dev: $(rustc --version), node $(fnm exec --using=lts-latest node --version)"
EOF

log "fin. Comprobar: ufw status, ss -ltn (solo 22 público), systemctl is-active postgresql fail2ban"
