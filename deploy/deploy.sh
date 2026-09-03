#!/usr/bin/env bash
#
# Panshi Studio deployment (gap E3).
#
# Builds the Studio worker image, ships it to the deployment host over SSH,
# materialises the two root-only credential env files from the central Nomad
# vault allowlist, installs the systemd units and enables the schedule.
#
# Nothing about a specific host, IP or server path is hard-coded here: every
# target is supplied through environment variables or flags. Secret VALUES are
# never echoed, never passed on a command line, and never written to a log --
# they only ever travel through a pipe into a root-only mode-600 file.
#
# Contract: docs/STUDIO.md ("環境與資料", "systemd 排程"), AGENTS.md.

set -euo pipefail

# --------------------------------------------------------------------------
# Configuration (all overridable; no infrastructure constants in this file)
# --------------------------------------------------------------------------

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

PANSHI_HOST="${PANSHI_HOST:-}"                     # ssh alias of the deployment host
PANSHI_SSH="${PANSHI_SSH:-ssh}"
PANSHI_SSH_OPTS="${PANSHI_SSH_OPTS:-}"
PANSHI_REMOTE_SUDO="${PANSHI_REMOTE_SUDO:-sudo -n}"

NOMAD_KEY_VAULT="${NOMAD_KEY_VAULT:-${HOME}/.config/nomad/keys.env}"

PANSHI_ETC_DIR="${PANSHI_ETC_DIR:-/etc/panshi}"
PANSHI_SYSTEMD_DIR="${PANSHI_SYSTEMD_DIR:-/etc/systemd/system}"
PANSHI_IMAGE_NAME="${PANSHI_IMAGE_NAME:-panshi-studio}"
PANSHI_IMAGE_TAG="${PANSHI_IMAGE_TAG:-}"           # defaults to the git sha
PANSHI_HEALTH_URL="${PANSHI_HEALTH_URL:-http://localhost:3000/api/health}"
PANSHI_DOCKER="${PANSHI_DOCKER:-docker}"           # local docker CLI
PANSHI_REMOTE_DOCKER="${PANSHI_REMOTE_DOCKER:-docker}"

# Only needed the first time studio.env is created on a host.
PANSHI_DATA_DIR="${PANSHI_DATA_DIR:-}"
PANSHI_STUDIO_DIR="${PANSHI_STUDIO_DIR:-}"
PANSHI_SITE_URL="${PANSHI_SITE_URL:-}"

# Vault allowlists (docs/STUDIO.md "環境與資料"). One env file per worker so
# neither container ever sees a key it does not need.
GENERATE_KEYS=(OPENAI_API_KEY)
PUBLISH_KEYS=(YOUTUBE_OAUTH_CLIENT_ID YOUTUBE_OAUTH_CLIENT_SECRET YOUTUBE_REFRESH_TOKEN)

CRED_DIR="${PANSHI_ETC_DIR}/credentials"
GENERATE_CRED="${CRED_DIR}/studio-generate.env"
PUBLISH_CRED="${CRED_DIR}/studio-publish.env"
STUDIO_ENV="${PANSHI_ETC_DIR}/studio.env"
PREVIOUS_IMAGE_FILE="${PANSHI_ETC_DIR}/studio-image.previous"

UNIT_SOURCE_DIR="${REPO_ROOT}/deploy/systemd"
ENV_TEMPLATE="${REPO_ROOT}/.env.studio.example"

DRY_RUN=false
MODE=deploy
AUTO_PUBLISH_MODE=keep      # keep | true | false; a fresh studio.env defaults to false
PUBLISH_TIMER=leave         # leave | enable | disable
SKIP_BUILD=false
SKIP_HEALTH=false
ALLOW_DIRTY=false
PRUNE_OLD_IMAGES=false

# --------------------------------------------------------------------------
# Helpers
# --------------------------------------------------------------------------

usage() {
  cat <<'USAGE'
Usage: deploy/deploy.sh [options]

Options:
  --dry-run            Print every step without contacting the host and
                       without reading any secret value.
  --rollback           Repoint studio.env at the previously deployed image.
  --enable-publish     Set AUTO_PUBLISH=true and enable panshi-studio-publish.timer.
                       Only use this after the YouTube compliance audit passes
                       (docs/STUDIO.md:91). Without it the publish timer is left
                       untouched and a fresh studio.env defaults to AUTO_PUBLISH=false.
  --disable-publish    Set AUTO_PUBLISH=false and disable the publish timer.
  --skip-build         Reuse an image that already exists locally / on the host.
  --skip-health        Skip the post-deploy health check.
  --allow-dirty        Allow deploying from a dirty working tree (tag gets -dirty).
  --prune-old-images   Remove host images other than the new and previous ones.
  -h, --help           Show this help.

Environment:
  PANSHI_HOST          REQUIRED (except --dry-run). SSH alias of the host.
  NOMAD_KEY_VAULT      Central vault file (default: ~/.config/nomad/keys.env).
  PANSHI_ETC_DIR       Host config dir (default: /etc/panshi).
  PANSHI_SYSTEMD_DIR   Host systemd unit dir (default: /etc/systemd/system).
  PANSHI_IMAGE_NAME    Image repository name (default: panshi-studio).
  PANSHI_IMAGE_TAG     Image tag (default: the current git sha).
  PANSHI_HEALTH_URL    Health endpoint checked on the host.
  PANSHI_DATA_DIR      Host market/studio DB volume (first deploy only).
  PANSHI_STUDIO_DIR    Host media volume (first deploy only).
  PANSHI_SITE_URL      Public site URL written into a fresh studio.env.
  PANSHI_REMOTE_SUDO   Privilege escalation command on the host (default: sudo -n).
USAGE
}

log()  { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die()  { printf 'error: %s\n' "$*" >&2; exit 1; }

# Single-quote a string for safe reuse inside a remote shell command line.
shq() {
  local out=${1//\'/\'\\\'\'}
  printf "'%s'" "$out"
}

host_label() { printf '%s' "${PANSHI_HOST:-<PANSHI_HOST>}"; }

# Build "sh -c <script> sh <args...>" for the remote side.
remote_command() {
  local script=$1
  shift
  local rendered arg
  rendered="sh -c $(shq "$script") sh"
  for arg in "$@"; do
    rendered+=" $(shq "$arg")"
  done
  printf '%s' "$rendered"
}

# Invoke ssh, splitting PANSHI_SSH_OPTS only when it is non-empty (bash 3.2
# treats an empty array expansion as an unbound variable under `set -u`).
ssh_exec() {
  local opts=()
  if [[ -n "$PANSHI_SSH_OPTS" ]]; then
    read -r -a opts <<<"$PANSHI_SSH_OPTS"
    $PANSHI_SSH "${opts[@]}" "$@"
  else
    $PANSHI_SSH "$@"
  fi
}

# Run a POSIX sh snippet on the host as the login user.
rsh() {
  local rendered
  rendered="$(remote_command "$@")"
  if $DRY_RUN; then
    printf '    [dry-run] ssh %s -- %s\n' "$(host_label)" "$rendered"
    return 0
  fi
  ssh_exec "$PANSHI_HOST" "$rendered"
}

# Run a POSIX sh snippet on the host with privilege escalation.
rsudo() {
  local rendered
  rendered="$PANSHI_REMOTE_SUDO $(remote_command "$@")"
  if $DRY_RUN; then
    printf '    [dry-run] ssh %s -- %s\n' "$(host_label)" "$rendered"
    return 0
  fi
  ssh_exec "$PANSHI_HOST" "$rendered"
}

# Same as rsudo but the remote command reads its payload from our stdin.
# In --dry-run the payload is drained and never printed.
rsudo_stdin() {
  local rendered
  rendered="$PANSHI_REMOTE_SUDO $(remote_command "$@")"
  if $DRY_RUN; then
    cat >/dev/null
    printf '    [dry-run] ssh %s -- %s   (payload piped on stdin, withheld)\n' \
      "$(host_label)" "$rendered"
    return 0
  fi
  ssh_exec "$PANSHI_HOST" "$rendered"
}

# --------------------------------------------------------------------------
# Remote snippets (POSIX sh, run through rsh/rsudo)
# --------------------------------------------------------------------------

REMOTE_MKDIRS='
set -eu
etc="$1"; cred="$2"
mkdir -p "$etc" "$cred"
chown root:root "$etc" "$cred"
chmod 755 "$etc"
chmod 700 "$cred"
'

# Atomically install a file whose content arrives on stdin. The content is
# never an argument, so it cannot appear in ps output or the shell history.
REMOTE_INSTALL_STDIN='
set -eu
dest="$1"; mode="$2"; owner="$3"
umask 077
tmp="$dest.deploy.$$"
cat >"$tmp"
if [ ! -s "$tmp" ]; then rm -f "$tmp"; echo "refusing to install empty $dest" >&2; exit 4; fi
chown "$owner" "$tmp"
chmod "$mode" "$tmp"
mv -f "$tmp" "$dest"
printf "installed %s (mode %s, owner %s)\n" "$dest" "$mode" "$owner"
'

REMOTE_INSTALL_UNITS='
set -eu
dir="$1"
tmp=$(mktemp -d)
trap "rm -rf $tmp" EXIT
tar -C "$tmp" -xf -
for f in "$tmp"/panshi-studio-*; do
  [ -f "$f" ] || continue
  base=$(basename "$f")
  case "$base" in ._*) continue ;; esac
  install -o root -g root -m 644 "$f" "$dir/$base"
  printf "installed %s\n" "$dir/$base"
done
'

# Renders studio.env: keeps every existing non-secret setting, forces the image
# reference, and applies the AUTO_PUBLISH policy. Records the outgoing image so
# --rollback has something to go back to. The template arrives on stdin and is
# only used when the host has no studio.env yet.
REMOTE_RENDER_ENV='
set -eu
dest="$1"; image="$2"; ap_mode="$3"; prev_file="$4"
dir=$(dirname "$dest")
tmpl="$dest.template.$$"
out="$dest.new.$$"
trap "rm -f \"$tmpl\" \"$out\"" EXIT
umask 022
mkdir -p "$dir"
cat >"$tmpl"
if [ -f "$dest" ]; then base="$dest"; created=no; else base="$tmpl"; created=yes; fi
ap_current=$(awk -F= "/^AUTO_PUBLISH=/{v=\$2} END{print v}" "$base")
old_image=$(awk -F= "/^PANSHI_STUDIO_IMAGE=/{v=\$2} END{print v}" "$base")
case "$ap_mode" in
  true)  ap=true ;;
  false) ap=false ;;
  *)     if [ "$created" = no ] && [ -n "$ap_current" ]; then ap="$ap_current"; else ap=false; fi ;;
esac
awk -v img="$image" -v ap="$ap" "
  /^AUTO_PUBLISH=/ { print \"AUTO_PUBLISH=\" ap; sa=1; next }
  /^PANSHI_STUDIO_IMAGE=/ { print \"PANSHI_STUDIO_IMAGE=\" img; si=1; next }
  { print }
  END { if (!sa) print \"AUTO_PUBLISH=\" ap; if (!si) print \"PANSHI_STUDIO_IMAGE=\" img }
" "$base" >"$out"
if grep -q "/path/to/" "$out"; then
  echo "studio.env still contains template placeholders; set PANSHI_DATA_DIR and PANSHI_STUDIO_DIR" >&2
  exit 5
fi
chown root:root "$out"
chmod 644 "$out"
mv -f "$out" "$dest"
recorded=none
if [ "$created" = no ] && [ -n "$old_image" ] && [ "$old_image" != "$image" ]; then
  printf "%s\n" "$old_image" >"$prev_file.new.$$"
  chown root:root "$prev_file.new.$$"
  chmod 644 "$prev_file.new.$$"
  mv -f "$prev_file.new.$$" "$prev_file"
  recorded="$old_image"
fi
printf "studio.env created=%s AUTO_PUBLISH=%s PANSHI_STUDIO_IMAGE=%s rollback_target_recorded=%s\n" \
  "$created" "$ap" "$image" "$recorded"
'

REMOTE_ROLLBACK_ENV='
set -eu
dest="$1"; prev_file="$2"; docker="$3"
[ -f "$prev_file" ] || { echo "no previous image recorded at $prev_file" >&2; exit 6; }
prev=$(cat "$prev_file")
[ -n "$prev" ] || { echo "previous image record is empty" >&2; exit 6; }
"$docker" image inspect "$prev" >/dev/null 2>&1 || { echo "previous image $prev is not present on this host" >&2; exit 7; }
current=$(awk -F= "/^PANSHI_STUDIO_IMAGE=/{v=\$2} END{print v}" "$dest")
out="$dest.new.$$"
trap "rm -f \"$out\"" EXIT
awk -v img="$prev" "/^PANSHI_STUDIO_IMAGE=/ { print \"PANSHI_STUDIO_IMAGE=\" img; next } { print }" "$dest" >"$out"
chown root:root "$out"; chmod 644 "$out"; mv -f "$out" "$dest"
if [ -n "$current" ]; then
  printf "%s\n" "$current" >"$prev_file.new.$$"
  chown root:root "$prev_file.new.$$"; chmod 644 "$prev_file.new.$$"
  mv -f "$prev_file.new.$$" "$prev_file"
fi
printf "rolled back PANSHI_STUDIO_IMAGE %s -> %s\n" "${current:-unknown}" "$prev"
'

REMOTE_ENABLE='
set -eu
publish="$1"
systemctl daemon-reload
systemctl enable panshi-studio-market-update.service
systemctl start --no-block panshi-studio-market-update.service
systemctl enable --now panshi-studio-generate.timer
case "$publish" in
  enable)  systemctl enable --now panshi-studio-publish.timer ;;
  disable) systemctl disable --now panshi-studio-publish.timer || true ;;
  *)       echo "publish.timer left untouched (pass --enable-publish to turn it on)" ;;
esac
systemctl list-timers "panshi-studio-*" --all --no-pager
'

REMOTE_VERIFY='
set -eu
cred="$1"; gen="$2"; pub="$3"; env_file="$4"
fail=0
check() {
  path="$1"; want_mode="$2"
  [ -e "$path" ] || { echo "MISSING $path" >&2; fail=1; return; }
  mode=$(stat -c "%a" "$path")
  owner=$(stat -c "%U:%G" "$path")
  printf "%s mode=%s owner=%s\n" "$path" "$mode" "$owner"
  [ "$mode" = "$want_mode" ] || { echo "BAD MODE $path (want $want_mode)" >&2; fail=1; }
  [ "$owner" = "root:root" ] || { echo "BAD OWNER $path (want root:root)" >&2; fail=1; }
}
check "$cred" 700
check "$gen" 600
check "$pub" 600
[ -f "$env_file" ] || { echo "MISSING $env_file" >&2; fail=1; }
exit "$fail"
'

REMOTE_HEALTH='
set -eu
url="$1"
i=0
while [ "$i" -lt 30 ]; do
  code=$(curl -sS -o /dev/null -w "%{http_code}" --max-time 10 "$url" || true)
  if [ "$code" = "200" ]; then printf "health %s -> 200\n" "$url"; exit 0; fi
  i=$((i + 1))
  sleep 2
done
printf "health check failed for %s (last code %s)\n" "$url" "${code:-none}" >&2
exit 8
'

REMOTE_HAS_IMAGE='
set -eu
"$2" image inspect "$1" >/dev/null 2>&1 && echo yes || echo no
'

REMOTE_LOAD_IMAGE='
set -eu
gunzip -c | "$1" load
'

REMOTE_PRUNE='
set -eu
docker="$1"; keep_a="$2"; keep_b="$3"; name="$4"
"$docker" image ls --filter "reference=$name" --format "{{.Repository}}:{{.Tag}}" | while read -r ref; do
  [ -n "$ref" ] || continue
  [ "$ref" = "$keep_a" ] && continue
  [ "$ref" = "$keep_b" ] && continue
  printf "removing stale image %s\n" "$ref"
  "$docker" image rm "$ref" >/dev/null 2>&1 || true
done
'

# --------------------------------------------------------------------------
# Vault handling -- values never reach stdout, argv or a log
# --------------------------------------------------------------------------

# Emits "KEY=value" lines (Docker --env-file format) for the allowlisted names.
# Output is only ever piped straight into the remote installer.
vault_env_lines() {
  awk -v names="$*" '
    BEGIN {
      n = split(names, want_order, " ")
      for (i = 1; i <= n; i++) want[want_order[i]] = 1
      sq = sprintf("%c", 39)
      dq = sprintf("%c", 34)
    }
    {
      line = $0
      sub(/^[ \t]*/, "", line)
      sub(/^export[ \t]+/, "", line)
      eq = index(line, "=")
      if (eq < 2) next
      key = substr(line, 1, eq - 1)
      sub(/[ \t]+$/, "", key)
      if (!(key in want)) next
      val = substr(line, eq + 1)
      sub(/^[ \t]+/, "", val)
      sub(/[ \t\r]+$/, "", val)
      if (length(val) >= 2) {
        first = substr(val, 1, 1)
        last = substr(val, length(val), 1)
        if ((first == sq && last == sq) || (first == dq && last == dq))
          val = substr(val, 2, length(val) - 2)
      }
      if (val == "") next
      found[key] = val
    }
    END {
      missing = ""
      for (i = 1; i <= n; i++)
        if (!(want_order[i] in found)) missing = missing " " want_order[i]
      if (missing != "") {
        printf("missing vault keys:%s\n", missing) >"/dev/stderr"
        exit 3
      }
      for (i = 1; i <= n; i++)
        printf("%s=%s\n", want_order[i], found[want_order[i]])
    }
  ' "$NOMAD_KEY_VAULT"
}

# Confirms the allowlisted names exist without emitting or storing the values.
vault_check() {
  local label=$1
  shift
  if vault_env_lines "$@" >/dev/null; then
    log "    vault: $label ok ($*)"
  else
    die "vault is missing one or more keys for $label (names above; values never printed)"
  fi
}

# --------------------------------------------------------------------------
# Argument parsing
# --------------------------------------------------------------------------

SAW_ENABLE_PUBLISH=false
SAW_DISABLE_PUBLISH=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=true ;;
    --rollback) MODE=rollback ;;
    --enable-publish) SAW_ENABLE_PUBLISH=true; AUTO_PUBLISH_MODE=true; PUBLISH_TIMER=enable ;;
    --disable-publish) SAW_DISABLE_PUBLISH=true; AUTO_PUBLISH_MODE=false; PUBLISH_TIMER=disable ;;
    --skip-build) SKIP_BUILD=true ;;
    --skip-health) SKIP_HEALTH=true ;;
    --allow-dirty) ALLOW_DIRTY=true ;;
    --prune-old-images) PRUNE_OLD_IMAGES=true ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown argument: $1" ;;
  esac
  shift
done

if $SAW_ENABLE_PUBLISH && $SAW_DISABLE_PUBLISH; then
  die "--enable-publish and --disable-publish are mutually exclusive"
fi

if ! $DRY_RUN && [[ -z "$PANSHI_HOST" ]]; then
  die "PANSHI_HOST is not set (ssh alias of the deployment host). Use --dry-run to preview."
fi

# --------------------------------------------------------------------------
# Rollback (does not need a build, a git sha or the vault)
# --------------------------------------------------------------------------

if [[ "$MODE" == "rollback" ]]; then
  step "Rollback on host $(host_label)"
  log "    reading previous image from ${PREVIOUS_IMAGE_FILE}"
  rsudo "$REMOTE_ROLLBACK_ENV" "$STUDIO_ENV" "$PREVIOUS_IMAGE_FILE" "$PANSHI_REMOTE_DOCKER"

  step "Reloading systemd"
  rsudo 'set -eu; systemctl daemon-reload; systemctl list-timers "panshi-studio-*" --all --no-pager'

  if $SKIP_HEALTH; then
    log "    health check skipped (--skip-health)"
  else
    step "Health check ${PANSHI_HEALTH_URL}"
    rsh "$REMOTE_HEALTH" "$PANSHI_HEALTH_URL"
  fi

  step "Rollback finished"
  if $DRY_RUN; then
    log "    (dry run: the host was never contacted and nothing was changed)"
  fi
  exit 0
fi

# --------------------------------------------------------------------------
# Image reference
# --------------------------------------------------------------------------

if [[ -z "$PANSHI_IMAGE_TAG" ]]; then
  GIT_SHA="$(git -C "$REPO_ROOT" rev-parse --short=12 HEAD 2>/dev/null || true)"
  [[ -n "$GIT_SHA" ]] || die "cannot resolve a git sha; set PANSHI_IMAGE_TAG explicitly"
  if [[ -n "$(git -C "$REPO_ROOT" status --porcelain --untracked-files=no 2>/dev/null)" ]]; then
    if $ALLOW_DIRTY || $DRY_RUN; then
      warn "working tree is dirty; tagging the image as ${GIT_SHA}-dirty"
      GIT_SHA="${GIT_SHA}-dirty"
    else
      die "working tree is dirty; commit first or pass --allow-dirty"
    fi
  fi
  PANSHI_IMAGE_TAG="$GIT_SHA"
fi

IMAGE_REF="${PANSHI_IMAGE_NAME}:${PANSHI_IMAGE_TAG}"

# --------------------------------------------------------------------------
# Preflight
# --------------------------------------------------------------------------

step "Preflight"
log "    repo:        ${REPO_ROOT}"
log "    host:        $(host_label)"
log "    image:       ${IMAGE_REF}"
log "    config dir:  ${PANSHI_ETC_DIR}"
log "    unit dir:    ${PANSHI_SYSTEMD_DIR}"
log "    vault:       ${NOMAD_KEY_VAULT}"
log "    AUTO_PUBLISH policy: ${AUTO_PUBLISH_MODE} (fresh studio.env always starts false)"
log "    publish.timer:       ${PUBLISH_TIMER}"

[[ -f "$ENV_TEMPLATE" ]] || die "missing ${ENV_TEMPLATE}"
[[ -d "$UNIT_SOURCE_DIR" ]] || die "missing ${UNIT_SOURCE_DIR}"
[[ -f "${REPO_ROOT}/Dockerfile.studio" ]] || die "missing ${REPO_ROOT}/Dockerfile.studio"

if [[ ! -f "$NOMAD_KEY_VAULT" ]]; then
  die "central vault not found at ${NOMAD_KEY_VAULT}"
fi

VAULT_MODE="$(stat -f '%Lp' "$NOMAD_KEY_VAULT" 2>/dev/null || stat -c '%a' "$NOMAD_KEY_VAULT" 2>/dev/null || echo '')"
if [[ -n "$VAULT_MODE" && "$VAULT_MODE" != "600" ]]; then
  warn "vault ${NOMAD_KEY_VAULT} has mode ${VAULT_MODE}; expected 600"
fi

log "    checking vault allowlists (names only, values never printed)"
vault_check studio-generate.env "${GENERATE_KEYS[@]}"
vault_check studio-publish.env "${PUBLISH_KEYS[@]}"

# --------------------------------------------------------------------------
# Build
# --------------------------------------------------------------------------

step "Build ${IMAGE_REF}"
if $SKIP_BUILD; then
  log "    skipped (--skip-build)"
elif $DRY_RUN; then
  log "    [dry-run] ${PANSHI_DOCKER} build --file Dockerfile.studio --tag ${IMAGE_REF} ${REPO_ROOT}"
else
  "$PANSHI_DOCKER" build --file "${REPO_ROOT}/Dockerfile.studio" --tag "$IMAGE_REF" "$REPO_ROOT"
fi

# --------------------------------------------------------------------------
# Ship the image
# --------------------------------------------------------------------------

step "Ship ${IMAGE_REF} to $(host_label)"
if $DRY_RUN; then
  log "    [dry-run] check whether the host already has ${IMAGE_REF}"
  rsh "$REMOTE_HAS_IMAGE" "$IMAGE_REF" "$PANSHI_REMOTE_DOCKER"
  log "    [dry-run] ${PANSHI_DOCKER} save ${IMAGE_REF} | gzip -1 | ssh $(host_label) -- ${PANSHI_REMOTE_DOCKER} load"
else
  HAS_IMAGE="$(rsh "$REMOTE_HAS_IMAGE" "$IMAGE_REF" "$PANSHI_REMOTE_DOCKER")"
  if [[ "$HAS_IMAGE" == "yes" ]]; then
    log "    host already has ${IMAGE_REF}; skipping transfer (idempotent)"
  else
    ssh_opts_array
    "$PANSHI_DOCKER" save "$IMAGE_REF" | gzip -1 |
      $PANSHI_SSH "${SSH_ARGS[@]}" "$PANSHI_HOST" "$(remote_command "$REMOTE_LOAD_IMAGE" "$PANSHI_REMOTE_DOCKER")"
  fi
fi

# --------------------------------------------------------------------------
# Host directories
# --------------------------------------------------------------------------

step "Prepare ${PANSHI_ETC_DIR} and ${CRED_DIR}"
rsudo "$REMOTE_MKDIRS" "$PANSHI_ETC_DIR" "$CRED_DIR"

# --------------------------------------------------------------------------
# Credential env files (root-only, mode 600, one allowlist each)
# --------------------------------------------------------------------------

step "Materialise credential env files from the vault allowlist"
log "    ${GENERATE_CRED} <- ${GENERATE_KEYS[*]}"
if $DRY_RUN; then
  : | rsudo_stdin "$REMOTE_INSTALL_STDIN" "$GENERATE_CRED" 600 root:root
else
  vault_env_lines "${GENERATE_KEYS[@]}" |
    rsudo_stdin "$REMOTE_INSTALL_STDIN" "$GENERATE_CRED" 600 root:root
fi

log "    ${PUBLISH_CRED} <- ${PUBLISH_KEYS[*]}"
if $DRY_RUN; then
  : | rsudo_stdin "$REMOTE_INSTALL_STDIN" "$PUBLISH_CRED" 600 root:root
else
  vault_env_lines "${PUBLISH_KEYS[@]}" |
    rsudo_stdin "$REMOTE_INSTALL_STDIN" "$PUBLISH_CRED" 600 root:root
fi

# --------------------------------------------------------------------------
# studio.env (non-secret settings)
# --------------------------------------------------------------------------

step "Render ${STUDIO_ENV}"
render_env_template() {
  awk -v data_dir="$PANSHI_DATA_DIR" -v studio_dir="$PANSHI_STUDIO_DIR" -v site="$PANSHI_SITE_URL" '
    /^PANSHI_DATA_DIR=/   { if (data_dir   != "") { print "PANSHI_DATA_DIR="   data_dir;   next } }
    /^PANSHI_STUDIO_DIR=/ { if (studio_dir != "") { print "PANSHI_STUDIO_DIR=" studio_dir; next } }
    /^SITE_URL=/          { if (site       != "") { print "SITE_URL="          site;       next } }
    { print }
  ' "$ENV_TEMPLATE"
}
render_env_template |
  rsudo_stdin "$REMOTE_RENDER_ENV" "$STUDIO_ENV" "$IMAGE_REF" "$AUTO_PUBLISH_MODE" "$PREVIOUS_IMAGE_FILE"

# --------------------------------------------------------------------------
# systemd units
# --------------------------------------------------------------------------

step "Install systemd units into ${PANSHI_SYSTEMD_DIR}"
UNIT_FILES=()
for unit in "$UNIT_SOURCE_DIR"/panshi-studio-*.service "$UNIT_SOURCE_DIR"/panshi-studio-*.timer; do
  [[ -f "$unit" ]] || continue
  UNIT_FILES+=("$(basename "$unit")")
  log "    $(basename "$unit")"
done
[[ ${#UNIT_FILES[@]} -gt 0 ]] || die "no systemd units found in ${UNIT_SOURCE_DIR}"
COPYFILE_DISABLE=1 tar -C "$UNIT_SOURCE_DIR" -cf - "${UNIT_FILES[@]}" |
  rsudo_stdin "$REMOTE_INSTALL_UNITS" "$PANSHI_SYSTEMD_DIR"

# --------------------------------------------------------------------------
# Enable the schedule
# --------------------------------------------------------------------------

step "Enable market-update and generate.timer (publish.timer: ${PUBLISH_TIMER})"
rsudo "$REMOTE_ENABLE" "$PUBLISH_TIMER"

# --------------------------------------------------------------------------
# Verify
# --------------------------------------------------------------------------

step "Verify permissions"
rsudo "$REMOTE_VERIFY" "$CRED_DIR" "$GENERATE_CRED" "$PUBLISH_CRED" "$STUDIO_ENV"

if $SKIP_HEALTH; then
  step "Health check skipped (--skip-health)"
else
  step "Health check ${PANSHI_HEALTH_URL}"
  rsh "$REMOTE_HEALTH" "$PANSHI_HEALTH_URL"
fi

# --------------------------------------------------------------------------
# Image retention
# --------------------------------------------------------------------------

step "Image retention"
log "    keeping ${IMAGE_REF} and the image recorded in ${PREVIOUS_IMAGE_FILE} for rollback"
if $PRUNE_OLD_IMAGES; then
  if $DRY_RUN; then
    rsh "$REMOTE_PRUNE" "$PANSHI_REMOTE_DOCKER" "$IMAGE_REF" "<previous>" "$PANSHI_IMAGE_NAME"
  else
    PREVIOUS_REF="$(rsudo 'set -eu; cat "$1" 2>/dev/null || true' "$PREVIOUS_IMAGE_FILE")"
    rsh "$REMOTE_PRUNE" "$PANSHI_REMOTE_DOCKER" "$IMAGE_REF" "${PREVIOUS_REF:-none}" "$PANSHI_IMAGE_NAME"
  fi
else
  log "    pruning disabled (pass --prune-old-images to remove older tags)"
fi

step "Done"
log "    image:        ${IMAGE_REF}"
log "    rollback:     PANSHI_HOST=\$alias deploy/deploy.sh --rollback"
if [[ "$PUBLISH_TIMER" != "enable" ]]; then
  log "    publishing:   still gated. Flip it only after the YouTube compliance"
  log "                  audit passes, with --enable-publish (docs/STUDIO.md:91)."
fi
if $DRY_RUN; then
  log "    (dry run: the host was never contacted and no secret value was read)"
fi
exit 0
