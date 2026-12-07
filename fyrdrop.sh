#!/usr/bin/env bash
# FYRDrop launcher for Linux and macOS.
#
#   ./fyrdrop.sh start        start in the background (restarts itself; waits for updates)
#   ./fyrdrop.sh stop | restart | status | logs [-f] | open
#   ./fyrdrop.sh info         address, setup code, instance PIN, update state
#   ./fyrdrop.sh update [check|install|apply|cancel]
#   ./fyrdrop.sh tray         tray icon with a menu (needs `yad`; started by `start` when present)
#   ./fyrdrop.sh autostart [on|off|status]   start at login (systemd user unit, or XDG autostart)
#   ./fyrdrop.sh run          run in the foreground (for systemd, Docker, debugging)
#
# Portable layout: put fyrdrop.sh in any folder and run it. The app (code,
# runtime, dependencies, logs) lives in ./.fyrdrop.bin and your data in ./data:
#
#   FYRDrop/
#     fyrdrop.sh      <- this file
#     .fyrdrop.bin/   <- app files; downloaded on first start, replaced by updates
#     data/           <- database, uploads, keys (never touched by updates)
#
# Deleting .fyrdrop.bin and starting again reinstalls the app and keeps the data.
# Inside a source checkout (package.json next to this file) it runs in place,
# with data in ./data, as before. Nothing is installed system-wide.
set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="${FYRDROP_REPO:-PotenFYR-Studios/FYRDrop}"

# Download the newest release into .fyrdrop.bin (the source archive the in-app updater also uses).
bootstrap_bin() {
  local bin="$1" tmp api url
  command -v curl >/dev/null 2>&1 || { echo "fyrdrop: curl is needed to download FYRDrop" >&2; exit 1; }
  command -v tar >/dev/null 2>&1 || { echo "fyrdrop: tar is needed to unpack FYRDrop" >&2; exit 1; }
  if [ -t 0 ]; then
    printf 'FYRDrop is not installed here yet. Download the newest release into %s? [Y/n] ' "$bin"
    read -r answer
    case "$answer" in n | N | no) exit 1 ;; esac
  fi
  api="$(curl -fsSL -H 'Accept: application/vnd.github+json' "https://api.github.com/repos/$REPO/releases/latest")" || { echo "fyrdrop: could not reach GitHub" >&2; exit 1; }
  url="$(printf '%s' "$api" | grep -o '"browser_download_url": *"[^"]*-source\.tar\.gz"' | head -n1 | sed 's/.*"\(http[^"]*\)"$/\1/')"
  [ -n "$url" ] || url="$(printf '%s' "$api" | grep -o '"tarball_url": *"[^"]*"' | head -n1 | sed 's/.*"\(http[^"]*\)"$/\1/')"
  [ -n "$url" ] || { echo "fyrdrop: no release found for $REPO" >&2; exit 1; }
  tmp="$(mktemp -d)"
  echo "Downloading $url ..."
  curl -fSL --retry 3 -o "$tmp/src.tar.gz" "$url" || { rm -rf "$tmp"; echo "fyrdrop: download failed" >&2; exit 1; }
  mkdir -p "$bin"
  tar -xzf "$tmp/src.tar.gz" -C "$bin" --strip-components=1 || { rm -rf "$tmp"; echo "fyrdrop: unpacking failed" >&2; exit 1; }
  rm -rf "$tmp"
  chmod +x "$bin/fyrdrop.sh" 2>/dev/null || true
}

if [ ! -f "$SELF_DIR/package.json" ] || [ ! -f "$SELF_DIR/src/server/index.ts" ]; then
  # Portable launcher: hand over to the copy inside .fyrdrop.bin, which updates with the app.
  BIN_DIR="$SELF_DIR/.fyrdrop.bin"
  [ -f "$BIN_DIR/package.json" ] || bootstrap_bin "$BIN_DIR"
  if [ ! -f "$BIN_DIR/fyrdrop.sh" ]; then
    echo "fyrdrop: $BIN_DIR has no fyrdrop.sh (the release is too old for the portable layout). Delete that folder and try again once a newer release is out." >&2
    exit 1
  fi
  FYRDROP_TOP="$SELF_DIR" exec bash "$BIN_DIR/fyrdrop.sh" "$@"
fi

APP_DIR="$SELF_DIR"
# The folder the user sees: the parent of .fyrdrop.bin, or the checkout itself.
TOP_DIR="${FYRDROP_TOP:-$APP_DIR}"
LAUNCHER="$TOP_DIR/fyrdrop.sh"
export FYRDROP_TOP="$TOP_DIR" FYRDROP_LAUNCHER="$LAUNCHER"
cd "$APP_DIR" || exit 1

if [ -f .env ] && [ -z "${DATA_DIR:-}" ]; then
  DATA_DIR="$(grep -E '^DATA_DIR=' .env | tail -n1 | cut -d= -f2- | tr -d '"'"'"'')"
fi
if [ -z "${DATA_DIR:-}" ]; then
  if [ "$TOP_DIR" != "$APP_DIR" ]; then DATA_DIR="$TOP_DIR/data"; else DATA_DIR="data"; fi
fi
case "$DATA_DIR" in /*) ;; *) DATA_DIR="$APP_DIR/$DATA_DIR" ;; esac
export DATA_DIR

LOG_DIR="$APP_DIR/logs"
PID_FILE="$APP_DIR/.fyrdrop.pid"
STOP_FLAG="$LOG_DIR/.stop"
LOCK_FILE="$DATA_DIR/update/applying.lock"
RUNTIME_JSON="$DATA_DIR/runtime.json"
TOKEN_FILE="$DATA_DIR/keys/local.token"
ICON="$APP_DIR/src/client/public/favicon.svg"
mkdir -p "$LOG_DIR"

say() { printf '%s\n' "$*"; }
die() { printf 'fyrdrop: %s\n' "$*" >&2; exit 1; }

# ------------------------------------------------------------------ runtime --

find_bun() {
  if [ -x "$APP_DIR/runtime/bun" ]; then echo "$APP_DIR/runtime/bun"; return 0; fi
  if command -v bun >/dev/null 2>&1; then command -v bun; return 0; fi
  if [ -x "$HOME/.bun/bin/bun" ]; then echo "$HOME/.bun/bin/bun"; return 0; fi
  return 1
}

download_bun() {
  local os arch asset tmp
  case "$(uname -s)" in
    Linux) os=linux ;;
    Darwin) os=darwin ;;
    *) die "unsupported system $(uname -s) - install Bun from https://bun.sh" ;;
  esac
  case "$(uname -m)" in
    x86_64 | amd64) arch=x64 ;;
    aarch64 | arm64) arch=aarch64 ;;
    *) die "unsupported CPU $(uname -m) - install Bun from https://bun.sh" ;;
  esac
  asset="bun-$os-$arch"
  # The baseline x64 build runs on CPUs without AVX2 (older servers, some VMs).
  [ "$arch" = x64 ] && [ "$os" = linux ] && asset="bun-$os-$arch-baseline"
  command -v curl >/dev/null 2>&1 || die "curl is needed to download Bun (or install Bun yourself: https://bun.sh)"
  tmp="$(mktemp -d)"
  say "Downloading the Bun runtime ($asset) into ./runtime ..."
  curl -fSL --retry 3 -o "$tmp/bun.zip" "https://github.com/oven-sh/bun/releases/latest/download/$asset.zip" || die "download failed"
  if command -v unzip >/dev/null 2>&1; then
    unzip -q "$tmp/bun.zip" -d "$tmp" || die "unzip failed"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -m zipfile -e "$tmp/bun.zip" "$tmp" || die "unpacking failed"
  else
    die "unzip (or python3) is needed to unpack Bun"
  fi
  mkdir -p "$APP_DIR/runtime"
  mv "$tmp/$asset/bun" "$APP_DIR/runtime/bun" && chmod +x "$APP_DIR/runtime/bun"
  rm -rf "$tmp"
  echo "$APP_DIR/runtime/bun"
}

BUN="$(find_bun || true)"

ensure_ready() {
  if [ -z "$BUN" ]; then
    if [ -t 0 ]; then
      printf 'Bun (the runtime FYRDrop needs) was not found. Download a portable copy into ./runtime? [Y/n] '
      read -r answer
      case "$answer" in n | N | no) die "install Bun from https://bun.sh, then try again" ;; esac
    fi
    BUN="$(download_bun | tail -n1)"
  fi
  if [ ! -d "$APP_DIR/node_modules" ]; then
    say "Installing dependencies (first start) ..."
    "$BUN" install --frozen-lockfile >>"$LOG_DIR/launcher.log" 2>&1 || die "bun install failed - see logs/launcher.log"
  fi
  if [ ! -f "$APP_DIR/dist/public/index.html" ]; then
    say "Building the web app (first start) ..."
    "$BUN" run build >>"$LOG_DIR/launcher.log" 2>&1 || die "build failed - see logs/launcher.log"
  fi
}

# --------------------------------------------------------------- local api --

json() { # json <file-or-> <dotted.key>   (uses Bun, which is always here)
  "$BUN" -e 'const fs=require("fs");const src=process.argv[1]==="-"?fs.readFileSync(0,"utf8"):fs.readFileSync(process.argv[1],"utf8");let v=JSON.parse(src);for(const k of process.argv[2].split("."))v=v==null?v:v[k];if(v!=null)console.log(typeof v==="object"?JSON.stringify(v):v)' "$1" "$2" 2>/dev/null
}

api_base() {
  [ -f "$RUNTIME_JSON" ] || return 1
  local h
  h="$(json "$RUNTIME_JSON" healthUrl)" || return 1
  echo "${h%/health}"
}

local_api() { # local_api GET|POST /path
  local base token
  base="$(api_base)" || return 1
  [ -f "$TOKEN_FILE" ] || return 1
  token="$(cat "$TOKEN_FILE")"
  curl -fsS -k -X "$1" -H "x-fyrdrop-local: $token" --max-time 30 "$base/api/local$2"
}

# ---------------------------------------------------------------- process --

supervisor_pid() {
  [ -f "$PID_FILE" ] || return 1
  local pid
  pid="$(cat "$PID_FILE")"
  kill -0 "$pid" 2>/dev/null && echo "$pid"
}

wait_for_lock() {
  local waited=0
  while [ -f "$LOCK_FILE" ] && [ $waited -lt 900 ]; do sleep 1; waited=$((waited + 1)); done
  [ -f "$LOCK_FILE" ] && { echo "[launcher] update lock older than 15 min - removing" >&2; rm -f "$LOCK_FILE"; }
}

# Runs in the background: keeps the server up, waits while an update is applied.
supervise() {
  local starts=() now
  rm -f "$STOP_FLAG"
  while :; do
    wait_for_lock
    [ -f "$STOP_FLAG" ] && break
    now=$(date +%s)
    starts=($(for t in "${starts[@]:-}"; do [ -n "$t" ] && [ $((now - t)) -lt 120 ] && echo "$t"; done) "$now")
    if [ ${#starts[@]} -gt 3 ]; then
      echo "[launcher] the server stopped three times in two minutes - giving up (see this log)"
      break
    fi
    echo "---- starting $(date '+%F %T') ----"
    FYRDROP_SUPERVISED=1 FYRDROP_APP_DIR="$APP_DIR" NODE_ENV="${NODE_ENV:-production}" "$BUN" src/server/index.ts &
    child=$!
    echo "$child" >"$LOG_DIR/.server.pid"
    trap 'touch "$STOP_FLAG"; kill -TERM "$child" 2>/dev/null' TERM INT
    wait "$child"
    echo "---- server exited with code $? ----"
    [ -f "$STOP_FLAG" ] && break
    sleep 1.5
  done
  rm -f "$PID_FILE" "$LOG_DIR/.server.pid"
}

rotate_log() {
  local f="$LOG_DIR/server.log"
  if [ -f "$f" ] && [ "$(wc -c <"$f")" -gt 5242880 ]; then mv -f "$f" "$f.1"; fi
}

cmd_start() {
  if pid="$(supervisor_pid)"; then say "FYRDrop is already running (pid $pid)."; cmd_status; return 0; fi
  ensure_ready
  rotate_log
  rm -f "$STOP_FLAG"
  nohup "$0" __supervise >>"$LOG_DIR/server.log" 2>&1 &
  echo $! >"$PID_FILE"
  say "Starting FYRDrop in the background ..."
  for _ in $(seq 1 30); do
    sleep 1
    if local_api GET /status >/dev/null 2>&1; then break; fi
  done
  cmd_info
  if [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] && command -v yad >/dev/null 2>&1 && [ "${FYRDROP_NO_TRAY:-}" != 1 ]; then
    nohup "$0" tray >/dev/null 2>&1 &
  fi
}

cmd_stop() {
  local pid child
  pid="$(supervisor_pid)" || { say "FYRDrop is not running."; return 0; }
  touch "$STOP_FLAG"
  local_api POST /stop >/dev/null 2>&1 || true
  child="$(cat "$LOG_DIR/.server.pid" 2>/dev/null || true)"
  for _ in $(seq 1 10); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
  [ -n "$child" ] && kill "$child" 2>/dev/null
  kill "$pid" 2>/dev/null
  rm -f "$PID_FILE"
  pkill -f "$APP_DIR/fyrdrop.sh tray" 2>/dev/null || true
  say "FYRDrop stopped."
}

cmd_status() {
  if pid="$(supervisor_pid)"; then
    local v
    v="$(local_api GET /status | json - version)"
    say "running (supervisor pid $pid${v:+, version $v})"
  else
    say "stopped"
    return 3
  fi
}

cmd_info() {
  local s
  s="$(local_api GET /status 2>/dev/null)" || { say "The server is not answering yet - see logs/server.log"; return 1; }
  say ""
  say "  FYRDrop $(echo "$s" | json - version)"
  say "  Open:          $(echo "$s" | json - localUrl)"
  for u in $(echo "$s" | json - urls | tr -d '[]"' | tr ',' ' '); do say "                 $u"; done
  local code pin
  code="$(echo "$s" | json - setupCode)"
  [ -n "$code" ] && say "  First run:     open the address and choose the superadmin password" && say "  Setup code:    $code   (only needed from another device)"
  if [ "$(echo "$s" | json - pinEnabled)" = "true" ]; then pin="$(echo "$s" | json - pin)"; say "  Instance PIN:  $pin"; else say "  Instance PIN:  off"; fi
  say "  Superadmin:    $(echo "$s" | json - superadmin)$([ "$(echo "$s" | json - ownerLocalOnly)" = true ] && echo '  (this machine only)')"
  [ "$(echo "$s" | json - update.available)" = "true" ] && say "  Update:        $(echo "$s" | json - update.latest) available - ./fyrdrop.sh update install"
  say ""
}

cmd_open() {
  local url
  url="$(json "$RUNTIME_JSON" localUrl)" || die "not running"
  if command -v xdg-open >/dev/null 2>&1; then xdg-open "$url" >/dev/null 2>&1 &
  elif command -v open >/dev/null 2>&1; then open "$url"
  else say "$url"; fi
}

cmd_update() {
  case "${1:-check}" in
    check)
      local r
      r="$(local_api POST /update/check)" || die "the server is not running"
      if [ "$(echo "$r" | json - available)" = "true" ]; then say "FYRDrop $(echo "$r" | json - latest) is available (you run $(echo "$r" | json - current)). Install: ./fyrdrop.sh update install"
      else say "You run the newest version ($(echo "$r" | json - current))."; fi
      ;;
    install)
      local r st
      r="$(local_api POST /update/stage)" || die "the server is not running"
      [ -n "$(echo "$r" | json - error)" ] && die "$(echo "$r" | json - error)"
      say "Downloading and building the update ..."
      while :; do
        sleep 2
        st="$(local_api GET /status | json - update.job.state)"
        [ "$st" = ready ] && break
        [ "$st" = failed ] && die "$(local_api GET /status | json - update.job.error)"
      done
      say "Ready. Restarting to apply it (the previous version comes back by itself if the new one does not start) ..."
      cmd_update apply
      ;;
    apply) local_api POST /update/apply >/dev/null || die "nothing staged"; sleep 3; for _ in $(seq 1 120); do sleep 2; local_api GET /status >/dev/null 2>&1 && break; done; cmd_info ;;
    cancel) local_api POST /update/cancel >/dev/null && say "Staged update removed." ;;
    *) die "usage: fyrdrop.sh update [check|install|apply|cancel]" ;;
  esac
}

cmd_tray() {
  command -v yad >/dev/null 2>&1 || die "the tray icon needs yad (apt install yad / dnf install yad). Without it use: ./fyrdrop.sh info"
  local me="$APP_DIR/fyrdrop.sh"
  # yad runs the menu commands; dynamic values (PIN, setup code) open in a dialog.
  exec yad --notification --image="$ICON" --text="FYRDrop" --command="$me open" \
    --menu="Open FYRDrop!$me open|Address, PIN and setup code!bash -c '$me info | yad --text-info --title=FYRDrop --width=560 --height=320 --fontname=monospace'|Check for updates!bash -c '$me update check | yad --text-info --title=\"FYRDrop updates\" --width=520 --height=160'|Install update!bash -c '$me update install 2>&1 | yad --text-info --tail --title=\"FYRDrop update\" --width=560 --height=320'|Restart server!$me restart|Stop server and exit!bash -c '$me stop; pkill -f \"yad --notification --image=$ICON\"'|Open data folder!xdg-open $DATA_DIR|Server log!xdg-open $LOG_DIR/server.log"
}

cmd_autostart() {
  local plist="$HOME/Library/LaunchAgents/studio.potenfyr.fyrdrop.plist"
  if [ "$(uname -s)" = "Darwin" ]; then
    # Same LaunchAgent that Admin > Settings > "Start on startup" writes.
    case "${1:-on}" in
      on)
        mkdir -p "$(dirname "$plist")"
        cat >"$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>studio.potenfyr.fyrdrop</string>
  <key>ProgramArguments</key><array><string>$LAUNCHER</string><string>start</string></array>
  <key>WorkingDirectory</key><string>$TOP_DIR</string>
  <key>RunAtLoad</key><true/>
</dict></plist>
PLIST
        say "Enabled: starts when you log in ($plist)." ;;
      off) rm -f "$plist"; say "Autostart off." ;;
      status) if [ -f "$plist" ]; then say "on (LaunchAgent)"; else say "off"; fi ;;
      *) die "usage: fyrdrop.sh autostart [on|off|status]" ;;
    esac
    return
  fi
  case "${1:-on}" in
    on)
      if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
        mkdir -p "$HOME/.config/systemd/user"
        cat >"$HOME/.config/systemd/user/fyrdrop.service" <<EOF
[Unit]
Description=FYRDrop ($TOP_DIR)
After=network-online.target

[Service]
WorkingDirectory=$TOP_DIR
ExecStart=$LAUNCHER run
Restart=always
RestartSec=3
Environment=FYRDROP_MANAGED=1

[Install]
WantedBy=default.target
EOF
        systemctl --user daemon-reload || die "systemctl --user daemon-reload failed"
        if supervisor_pid >/dev/null 2>&1; then
          # Already running via ./fyrdrop.sh start: starting the unit now would clash on the port.
          systemctl --user enable fyrdrop.service
          say "Enabled: systemd user service 'fyrdrop' (takes over at the next login; the running copy stays up)."
        else
          systemctl --user enable --now fyrdrop.service
          say "Enabled and started: systemd user service 'fyrdrop'."
        fi
        say "For start at boot without login: loginctl enable-linger $USER"
      else
        mkdir -p "$HOME/.config/autostart"
        printf '[Desktop Entry]\nType=Application\nName=FYRDrop\nExec=%s start\nIcon=%s\nX-GNOME-Autostart-enabled=true\n' "$LAUNCHER" "$ICON" >"$HOME/.config/autostart/fyrdrop.desktop"
        say "Enabled: starts when you log in (~/.config/autostart/fyrdrop.desktop)."
      fi
      ;;
    off)
      systemctl --user disable --now fyrdrop.service 2>/dev/null && rm -f "$HOME/.config/systemd/user/fyrdrop.service"
      rm -f "$HOME/.config/autostart/fyrdrop.desktop"
      say "Autostart off."
      ;;
    status)
      if [ -f "$HOME/.config/systemd/user/fyrdrop.service" ] && systemctl --user is-enabled fyrdrop.service >/dev/null 2>&1; then say "on (systemd user service)"
      elif [ -f "$HOME/.config/autostart/fyrdrop.desktop" ]; then say "on (desktop autostart)"
      else say "off"; fi
      ;;
    *) die "usage: fyrdrop.sh autostart [on|off|status]" ;;
  esac
}

case "${1:-help}" in
  start) cmd_start ;;
  stop) cmd_stop ;;
  restart) cmd_stop; sleep 1; cmd_start ;;
  status) cmd_status ;;
  info) cmd_info ;;
  open) cmd_open ;;
  logs) shift; tail -n 200 "${@}" "$LOG_DIR/server.log" ;;
  update) shift; cmd_update "${1:-check}" ;;
  tray) cmd_tray ;;
  autostart) shift; cmd_autostart "${1:-on}" ;;
  run) ensure_ready; wait_for_lock; exec "$BUN" src/server/index.ts ;;
  __supervise) supervise ;;
  help | -h | --help) sed -n '2,/^set -uo/{/^set -uo/!p;}' "$0" | sed 's/^# \{0,1\}//' ;;
  *) die "unknown command '$1' - try ./fyrdrop.sh help" ;;
esac
