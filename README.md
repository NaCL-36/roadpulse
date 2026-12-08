# RoadPulse

RoadPulse is a smart-city traffic platform: a live 3D digital twin, an operations
dashboard, ML-based traffic/incident analysis, and adaptive signal control. It is
built as small FastAPI microservices behind a gateway, with Consul for service
discovery.

Everything runs with **one command**. You only need Docker.

---

## How to run

### Windows

```bat
run.bat
```

Double-clicking `run.bat` works too. The script starts Docker Desktop if needed,
builds the images, starts Consul + all services, waits until they are healthy,
and prints the URLs. It then attaches to the logs; press `Ctrl+C` to stop.

To leave the platform running in the background:

```bat
run.bat -Detach
```

Stop it later with:

```bat
run.bat stop
```

### Linux / macOS

```bash
./run.sh
```

or, with `make`:

```bash
make run
```

Detached mode and shutdown:

```bash
./run.sh --detach
./run.sh stop
```

### What the launcher does

1. Checks Docker and Docker Compose v2.
2. Starts Docker Desktop / the Docker daemon when necessary.
3. Creates `.env` from `.env.example` if `.env` is missing.
4. Builds the application image and starts all containers with health checks.
5. Verifies `/api/dashboard` and the frontend, then prints the URLs.

The first run downloads Python packages and can take a few minutes. Later runs
reuse the Docker build cache and start in seconds.

---

## URLs

| What | URL |
| --- | --- |
| Operations dashboard | http://localhost:3000/dashboard.html |
| 3D digital twin | http://localhost:3000/index.html |
| Landing page | http://localhost:3000/ |
| Unified gateway API | http://localhost:8000/api/dashboard |
| Swagger / OpenAPI docs | http://localhost:8000/docs |
| Consul service registry | http://localhost:8500/ui/ |
| City simulator | http://localhost:8001/state |
| Traffic service | http://localhost:8002/health |
| Incident service | http://localhost:8003/health |

**Demo credentials:** none. The app has no authentication or user accounts.

**API keys:** none required. There are no external service integrations.

---

## Requirements

- Docker Desktop (Windows/macOS) or Docker Engine + Compose v2 (Linux).
- Internet access on the first build (Docker images and Python packages) and in
  the browser (Three.js and Chart.js are loaded from a CDN).
- No Python, Node.js, database, migrations, or seed data are required.

---

## Architecture

```text
Browser
   |
   |-- :3000  frontend (static HTML/JS, Three.js + Chart.js)
   |-- :8000  gateway-service ──> :8001 city-simulator
   |                          ──> :8002 traffic-service
   |                          ──> :8003 incident-service
   |                                  |
   +-- :8500  Consul (service discovery + health checks)
```

| Service | Port | Responsibility |
| --- | --- | --- |
| `gateway-service` | 8000 | Public API, dashboard aggregation, proxy for controls |
| `city-simulator` | 8001 | In-memory traffic simulation, incidents, signals, vehicles |
| `traffic-service` | 8002 | RandomForest signal-timing recommendations |
| `incident-service` | 8003 | GradientBoosting anomaly detection and detour plans |
| `frontend` | 3000 | Dashboard and 3D city (served by `python -m http.server`) |
| `consul` | 8500 | Service registry, health checks and UI |

Consul is used only for discovery and health. The simulation state is kept in
memory inside `city-simulator`; there is **no database** and restarting resets
the city to its initial state. The ML model files in `ml_pipeline/` are loaded
directly by the Python services.

---

## Configuration

Settings live in `.env` (created automatically from `.env.example`):

| Variable | Default | Description |
| --- | --- | --- |
| `COMPOSE_PROJECT_NAME` | `roadpulse` | Docker Compose project name |
| `FRONTEND_PORT` | `3000` | Host port for the web UI |
| `GATEWAY_PORT` | `8000` | Host port for the gateway |
| `CITY_SIMULATOR_PORT` | `8001` | Host port for the simulator |
| `TRAFFIC_PORT` | `8002` | Host port for traffic service |
| `INCIDENT_PORT` | `8003` | Host port for incident service |
| `CONSUL_PORT` | `8500` | Host port for Consul UI/API |

The browser frontend calls the gateway on port **8000**. Keep
`GATEWAY_PORT=8000` unless you also edit `frontend/app.js` and
`frontend/dashboard.html`.

---

## Everyday commands

| Action | Windows | Linux / macOS | Make |
| --- | --- | --- | --- |
| Start (attach to logs) | `run.bat` | `./run.sh` | `make run` |
| Start in background | `run.bat -Detach` | `./run.sh --detach` | - |
| Stop and remove containers | `run.bat stop` | `./run.sh stop` | `make stop` |
| Follow logs | `run.bat logs` | `./run.sh logs` | `make logs` |
| Container status | `run.bat status` | `./run.sh status` | `make status` |
| Rebuild images | `run.bat build` | `./run.sh build` | `make build` |
| Remove containers + local images | `docker compose down --rmi local` | same | `make clean` |

Raw Docker Compose also works: `docker compose up -d --wait`,
`docker compose down`, `docker compose logs -f`.

---

## Using the platform

Open the dashboard and use the control buttons:

- **Inject Accident** creates a high-severity incident on a random road.
- **Dispatch Ambulance** spawns an ambulance with signal preemption.
- **Pause / 1x / 3x / 8x** changes the simulation speed (`0` pauses).
- **Clear All** removes all active incidents.

The dashboard refreshes every two seconds. Valid incidents and detours generated
by the ML services appear in the alert panels, and the 3D page visualizes
vehicles, signals and incidents live.

### 3D living city controls

The `frontend/index.html` page now renders curved Catmull-Rom roads, a central
roundabout, seeded architectural buildings, instanced trees/streetlights/
pedestrians, a smooth day/night sky and lightweight incident physics.

- **⚡ Lite Mode / ✨ Detailed Mode** toggles a low-cost city (instanced box
  buildings, no detailed props, no shadow pass, pixel ratio 1, physics paused).
  The choice is remembered in `localStorage`; add `?quality=lite` to the URL to
  force it.
- **🧪 Physics On / Off** pauses or resumes the cannon-es incident simulation.
  With physics on, a new accident turns the nearest car into a dynamic body: it
  spins/rolls, collides with buildings and moving traffic, then sleeps after
  losing speed. Clearing the incident restores normal traffic.
- Physics uses a vendored copy of **cannon-es 0.20.0** at
  `frontend/vendor/cannon-es.js`; `frontend/package.json` records the same
  pinned version. It runs in the browser, so the Docker image needs no extra
  build step. If the module cannot load, accidents fall back to a lightweight
  visual spin animation.
- To try it: open <http://localhost:3000/index.html>, click **Inject Road
  Accident**, and watch the impacted car near its incident marker. Then click
  **Lite Mode** to compare draw calls and **Clear All Incidents** to reset.

No backend API, topic, or payload shape was changed for the 3D upgrade.

Useful API calls (PowerShell `curl.exe` or bash `curl`):

```bash
# Full aggregated dashboard
curl http://localhost:8000/api/dashboard

# Inject an accident, then clear it
curl -X POST http://localhost:8000/api/control/incident \
  -H "Content-Type: application/json" \
  -d '{"incident_type":"ACCIDENT","severity":"HIGH"}'

curl -X DELETE http://localhost:8000/api/control/incident/INC_XXXXX

# Pause / resume the simulation
curl -X POST http://localhost:8000/api/control/speed \
  -H "Content-Type: application/json" -d '{"multiplier":0}'
curl -X POST http://localhost:8000/api/control/speed \
  -H "Content-Type: application/json" -d '{"multiplier":1}'

# Dispatch an ambulance
curl -X POST http://localhost:8000/api/control/emergency
```

---

## Troubleshooting

- **"Docker is not installed" / daemon not starting**: install or open Docker
  Desktop and wait for it to finish starting, then rerun the launcher. On Linux,
  start the Docker service (`sudo systemctl start docker`).
- **Port already in use**: stop the conflicting process or change the matching
  port in `.env`. Do not change `GATEWAY_PORT` alone (see Configuration).
- **A service is unhealthy**: `run.bat logs` (or `./run.sh logs`) shows all logs;
  `docker compose logs gateway-service city-simulator` narrows it down.
- **Blank or unstyled pages**: the frontend needs internet access for the
  Three.js/Chart.js CDNs. Check the browser console and network tab.
- **ML warnings on startup**: model files are optional at load time, but this
  repository ships them in `ml_pipeline/`. Check the service health endpoints for
  `ml_models_loaded` / `ml_model_loaded: true`.
- **Clean rebuild**: `docker compose down --remove-orphans --rmi local` then run
  the launcher again. This deletes the local RoadPulse images and rebuilds them.

Health checks:

```bash
curl http://localhost:8000/health
curl http://localhost:8001/health
curl http://localhost:8002/health
curl http://localhost:8003/health
curl http://localhost:8500/v1/status/leader
```

---

## Project structure

```text
roadpulse/
├── city_simulator/     # simulation engine + FastAPI service (port 8001)
├── traffic_service/    # ML signal recommendations (port 8002)
├── incident_service/   # ML incidents + detours (port 8003)
├── gateway_service/    # public API + dashboard aggregation (port 8000)
├── frontend/           # dashboard.html, index.html, app.js, vendor/cannon-es.js
├── shared/             # Consul registration/discovery helpers
├── ml_pipeline/        # trained .joblib models and training script
├── docker-compose.yml  # Consul + 5 app containers, health checks
├── Dockerfile          # shared Python image
├── run.bat / run.ps1   # Windows launcher
├── run.sh              # Linux/macOS launcher
└── Makefile            # make run / stop / logs / status / build / clean
```
