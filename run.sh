#!/usr/bin/env bash
# RoadPulse one-command launcher (Linux / macOS / Git Bash on Windows)
set -Eeuo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

DETACH="${ROADPULSE_DETACH:-0}"
if [ "${1:-}" = "--detach" ]; then
  DETACH=1
  shift
fi

BOLD=$'\033[1m'
CYAN=$'\033[36m'
GREEN=$'\033[32m'
YELLOW=$'\033[33m'
RED=$'\033[31m'
NC=$'\033[0m'

info() { printf '%s[RoadPulse]%s %s\n' "$CYAN" "$NC" "$*"; }
ok()   { printf '%s[RoadPulse]%s %s\n' "$GREEN" "$NC" "$*"; }
warn() { printf '%s[RoadPulse]%s %s\n' "$YELLOW" "$NC" "$*"; }
die()  { printf '%s[RoadPulse] ERROR:%s %s\n' "$RED" "$NC" "$*" >&2; exit 1; }

need_docker() {
  command -v docker >/dev/null 2>&1 || die \
    "Docker is not installed or not on PATH. Install Docker Desktop/Engine from https://docs.docker.com/get-docker/ and run this script again."

  if ! docker compose version >/dev/null 2>&1; then
    die "Docker Compose v2 is required ('docker compose', not the old 'docker-compose'). Update Docker Desktop/Engine."
  fi

  if docker info >/dev/null 2>&1; then
    return 0
  fi

  warn "Docker is installed but the daemon is not running. Trying to start it..."
  case "$(uname -s)" in
    Darwin)
      command -v open >/dev/null 2>&1 && open -a Docker >/dev/null 2>&1 || true
      ;;
    Linux)
      if command -v systemctl >/dev/null 2>&1; then
        sudo -n systemctl start docker >/dev/null 2>&1 || systemctl --user start docker >/dev/null 2>&1 || true
      fi
      ;;
    MINGW*|MSYS*|CYGWIN*)
      if [ -f "/c/Program Files/Docker/Docker/Docker Desktop.exe" ]; then
        cmd.exe /c start "" "C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe" >/dev/null 2>&1 || true
      fi
      ;;
  esac

  for _ in $(seq 1 90); do
    if docker info >/dev/null 2>&1; then
      ok "Docker daemon is ready."
      return 0
    fi
    sleep 2
  done

  die "Docker daemon did not start. Start Docker Desktop (or 'sudo systemctl start docker') and run this script again."
}

load_env() {
  if [ ! -f .env ]; then
    [ -f .env.example ] || die ".env and .env.example are both missing. Restore .env.example from the repository."
    cp .env.example .env
    ok "Created .env from .env.example"
  fi
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
  FRONTEND_PORT="${FRONTEND_PORT:-3000}"
  GATEWAY_PORT="${GATEWAY_PORT:-8000}"
  CONSUL_PORT="${CONSUL_PORT:-8500}"
  export FRONTEND_PORT GATEWAY_PORT CONSUL_PORT
}

http_ok() {
  local url="$1"
  if command -v curl >/dev/null 2>&1; then
    curl -fsS --max-time 3 "$url" >/dev/null 2>&1
  elif command -v wget >/dev/null 2>&1; then
    wget -q -T 3 -O /dev/null "$url" >/dev/null 2>&1
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c "import urllib.request,sys; urllib.request.urlopen(sys.argv[1], timeout=3)" "$url" >/dev/null 2>&1
  elif command -v python >/dev/null 2>&1; then
    python -c "import urllib.request,sys; urllib.request.urlopen(sys.argv[1], timeout=3)" "$url" >/dev/null 2>&1
  else
    return 0
  fi
}

wait_http() {
  local url="$1" label="$2" attempts="${3:-60}"
  info "Waiting for ${label}..."
  local i
  for i in $(seq 1 "$attempts"); do
    if http_ok "$url"; then
      ok "${label} is responding."
      return 0
    fi
    sleep 2
  done
  return 1
}

print_urls() {
  cat <<EOF

${BOLD}RoadPulse is up and healthy.${NC}

  ${BOLD}Web dashboard${NC}      http://localhost:${FRONTEND_PORT}/dashboard.html
  ${BOLD}3D digital twin${NC}    http://localhost:${FRONTEND_PORT}/index.html
  ${BOLD}Gateway API${NC}        http://localhost:${GATEWAY_PORT}/api/dashboard
  ${BOLD}API docs (Swagger)${NC} http://localhost:${GATEWAY_PORT}/docs
  ${BOLD}Consul UI${NC}          http://localhost:${CONSUL_PORT}/ui/

  Services: gateway :${GATEWAY_PORT} | city-simulator :8001 | traffic :8002 | incident :8003
  No database, migrations or seed data are needed (simulation state is in memory).
  Demo logins: none - the app has no authentication.

  Press ${BOLD}Ctrl+C${NC} to stop the whole platform.

EOF
}

attach_and_stop() {
  info "Attaching to service logs. Press Ctrl+C to stop all services."
  # Attach to the already-created containers. When the user presses Ctrl+C,
  # Docker Compose stops every container in this project.
  docker compose up --no-recreate || true
}

case "${1:-up}" in
  stop|down)
    need_docker
    docker compose down --remove-orphans
    ok "RoadPulse stopped."
    exit 0
    ;;
  logs)
    need_docker
    exec docker compose logs -f
    ;;
  status|ps)
    need_docker
    docker compose ps
    exit 0
    ;;
  build)
    need_docker
    load_env
    docker compose build
    ok "Images built."
    exit 0
    ;;
  up|run|start)
    ;;
  *)
    die "Unknown command '$1'. Use: ./run.sh [up|stop|logs|status|build]"
    ;;
esac

need_docker
load_env

# Clean up on exit / Ctrl+C. `docker compose up` already stops containers on
# SIGINT; down also removes them so the next run starts from a clean slate.
CLEANED=0
cleanup() {
  local code=$?
  if [ "$CLEANED" -eq 0 ]; then
    CLEANED=1
    if [ "${ROADPULSE_KEEP_RUNNING:-0}" != "1" ]; then
      info "Stopping RoadPulse containers..."
      docker compose down --remove-orphans >/dev/null 2>&1 || true
    fi
  fi
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

info "Building the application image (the first run downloads Python packages and can take a few minutes)..."
if ! docker compose build; then
  die "docker compose build failed. Read the build output above, then rerun ./run.sh."
fi

info "Starting Consul + the microservices + the frontend..."
if ! docker compose up -d --wait --wait-timeout 300; then
  warn "Startup failed. Current container status and logs:"
  docker compose ps || true
  docker compose logs --tail=100 || true
  die "One or more services did not become healthy. Check that ports ${CONSUL_PORT}, 8000-8003 and ${FRONTEND_PORT} are free."
fi

if ! wait_http "http://127.0.0.1:${GATEWAY_PORT}/api/dashboard" "Gateway dashboard API" 60; then
  docker compose logs --tail=100 gateway-service city-simulator traffic-service incident-service || true
  die "The gateway did not return /api/dashboard. See the logs above."
fi
if ! wait_http "http://127.0.0.1:${FRONTEND_PORT}/dashboard.html" "Frontend" 30; then
  die "The frontend did not respond on port ${FRONTEND_PORT}."
fi

print_urls

if [ "$DETACH" = "1" ]; then
  ok "Running in detached mode. Stop with: ./run.sh stop"
  CLEANED=1
  exit 0
fi

attach_and_stop
