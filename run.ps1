# RoadPulse one-command launcher (Windows PowerShell)
[CmdletBinding()]
param(
    [switch]$NoStop,
    [switch]$Detach,
    [Parameter(Position = 0)]
    [string]$Command = "up"
)

$ErrorActionPreference = "Stop"
Set-Location -LiteralPath $PSScriptRoot

function Write-Info([string]$Message) { Write-Host "[RoadPulse] $Message" -ForegroundColor Cyan }
function Write-Ok([string]$Message)   { Write-Host "[RoadPulse] $Message" -ForegroundColor Green }
function Write-Warn([string]$Message) { Write-Host "[RoadPulse] $Message" -ForegroundColor Yellow }
function Fail([string]$Message) {
    Write-Host "[RoadPulse] ERROR: $Message" -ForegroundColor Red
    exit 1
}

function Test-DockerDaemon {
    docker info *> $null
    return ($LASTEXITCODE -eq 0)
}

function Ensure-Docker {
    $docker = Get-Command docker -ErrorAction SilentlyContinue
    if (-not $docker) {
        Fail "Docker is not installed or not on PATH. Install Docker Desktop from https://docs.docker.com/get-docker/ and run this script again."
    }

    docker compose version *> $null
    if ($LASTEXITCODE -ne 0) {
        Fail "Docker Compose v2 is required ('docker compose', not the old 'docker-compose'). Update Docker Desktop."
    }

    if (Test-DockerDaemon) { return }

    Write-Warn "Docker is installed but the daemon is not running. Trying to start Docker Desktop..."
    $desktopPaths = @(
        (Join-Path $env:ProgramFiles "Docker\Docker\Docker Desktop.exe"),
        (Join-Path $env:LOCALAPPDATA "Docker\Docker Desktop.exe")
    )
    $desktop = $desktopPaths | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    if ($desktop) {
        Start-Process -FilePath $desktop | Out-Null
    }

    for ($i = 0; $i -lt 90; $i++) {
        Start-Sleep -Seconds 2
        if (Test-DockerDaemon) {
            Write-Ok "Docker daemon is ready."
            return
        }
    }

    Fail "Docker daemon did not start. Start Docker Desktop (or the Docker service) and run this script again."
}

function Read-DotEnv {
    $values = @{}
    if (-not (Test-Path -LiteralPath ".env")) {
        if (-not (Test-Path -LiteralPath ".env.example")) {
            Fail ".env and .env.example are both missing. Restore .env.example from the repository."
        }
        Copy-Item -LiteralPath ".env.example" -Destination ".env"
        Write-Ok "Created .env from .env.example"
    }

    foreach ($line in Get-Content -LiteralPath ".env") {
        $trimmed = $line.Trim()
        if ($trimmed.Length -eq 0 -or $trimmed.StartsWith("#")) { continue }
        $eq = $trimmed.IndexOf("=")
        if ($eq -lt 1) { continue }
        $key = $trimmed.Substring(0, $eq).Trim()
        $value = $trimmed.Substring($eq + 1).Trim()
        if ($value.Length -ge 2) {
            if (($value.StartsWith('"') -and $value.EndsWith('"')) -or
                ($value.StartsWith("'") -and $value.EndsWith("'"))) {
                $value = $value.Substring(1, $value.Length - 2)
            }
        }
        $values[$key] = $value
    }
    return $values
}

function Get-EnvValue([hashtable]$Values, [string]$Name, [string]$DefaultValue) {
    if ($Values.ContainsKey($Name) -and -not [string]::IsNullOrWhiteSpace($Values[$Name])) {
        return $Values[$Name]
    }
    return $DefaultValue
}

function Wait-Http([string]$Url, [string]$Label, [int]$Attempts = 60) {
    Write-Info "Waiting for $Label..."
    for ($i = 0; $i -lt $Attempts; $i++) {
        try {
            $response = Invoke-WebRequest -UseBasicParsing -Uri $Url -TimeoutSec 3
            if ($response.StatusCode -ge 200 -and $response.StatusCode -lt 400) {
                Write-Ok "$Label is responding."
                return $true
            }
        } catch { }
        Start-Sleep -Seconds 2
    }
    return $false
}

function Show-Urls([string]$FrontendPort, [string]$GatewayPort, [string]$ConsulPort) {
    Write-Host ""
    Write-Host "RoadPulse is up and healthy." -ForegroundColor Green
    Write-Host ""
    Write-Host "  Web dashboard      http://localhost:$FrontendPort/dashboard.html"
    Write-Host "  3D digital twin    http://localhost:$FrontendPort/index.html"
    Write-Host "  Gateway API        http://localhost:$GatewayPort/api/dashboard"
    Write-Host "  API docs (Swagger) http://localhost:$GatewayPort/docs"
    Write-Host "  Consul UI          http://localhost:$ConsulPort/ui/"
    Write-Host ""
    Write-Host "  Services: gateway :$GatewayPort | city-simulator :8001 | traffic :8002 | incident :8003"
    Write-Host "  No database, migrations or seed data are needed (simulation state is in memory)."
    Write-Host "  Demo logins: none - the app has no authentication."
    Write-Host ""
    Write-Host "  Press Ctrl+C to stop the whole platform."
    Write-Host ""
}

switch ($Command.ToLowerInvariant()) {
    { $_ -in @("stop", "down") } {
        Ensure-Docker
        docker compose down --remove-orphans
        Write-Ok "RoadPulse stopped."
        exit 0
    }
    "logs" {
        Ensure-Docker
        docker compose logs -f
        exit $LASTEXITCODE
    }
    { $_ -in @("status", "ps") } {
        Ensure-Docker
        docker compose ps
        exit $LASTEXITCODE
    }
    "build" {
        Ensure-Docker
        $null = Read-DotEnv
        docker compose build
        if ($LASTEXITCODE -ne 0) { Fail "docker compose build failed." }
        Write-Ok "Images built."
        exit 0
    }
    { $_ -in @("up", "run", "start") } {
        # Continue with the normal startup flow below.
        break
    }
    default {
        Fail "Unknown command '$Command'. Use: run.bat [up|stop|logs|status|build]"
    }
}

Ensure-Docker
$envValues = Read-DotEnv
$frontendPort = Get-EnvValue $envValues "FRONTEND_PORT" "3000"
$gatewayPort = Get-EnvValue $envValues "GATEWAY_PORT" "8000"
$consulPort = Get-EnvValue $envValues "CONSUL_PORT" "8500"

Write-Info "Building the application image (the first run downloads Python packages and can take a few minutes)..."
docker compose build
if ($LASTEXITCODE -ne 0) {
    Fail "docker compose build failed. Read the build output above, then rerun run.bat."
}

Write-Info "Starting Consul + the microservices + the frontend..."
docker compose up -d --wait --wait-timeout 300
if ($LASTEXITCODE -ne 0) {
    Write-Warn "Startup failed. Current container status and logs:"
    docker compose ps
    docker compose logs --tail=100
    Fail "One or more services did not become healthy. Check that ports $consulPort, 8000-8003 and $frontendPort are free."
}

if (-not (Wait-Http -Url "http://127.0.0.1:$gatewayPort/api/dashboard" -Label "Gateway dashboard API" -Attempts 60)) {
    docker compose logs --tail=100 gateway-service city-simulator traffic-service incident-service
    Fail "The gateway did not return /api/dashboard. See the logs above."
}
if (-not (Wait-Http -Url "http://127.0.0.1:$frontendPort/dashboard.html" -Label "Frontend" -Attempts 30)) {
    Fail "The frontend did not respond on port $frontendPort."
}

try {
    $dashboard = Invoke-RestMethod -Uri "http://127.0.0.1:$gatewayPort/api/dashboard" -TimeoutSec 8
    if (-not $dashboard.city) {
        Fail "Gateway is reachable but /api/dashboard did not return a city payload."
    }
    if ($null -ne $dashboard.traffic_analysis -and $dashboard.traffic_analysis.ml_active -ne $true) {
        Write-Warn "Traffic ML models are not active. Check: docker compose logs traffic-service"
    }
} catch {
    Fail "Gateway is reachable but /api/dashboard is invalid: $($_.Exception.Message)"
}

Show-Urls -FrontendPort $frontendPort -GatewayPort $gatewayPort -ConsulPort $consulPort

if ($Detach) {
    Write-Ok "Running in detached mode. Stop with: run.bat stop"
    exit 0
}

$exitCode = 0
try {
    Write-Info "Attaching to service logs. Press Ctrl+C to stop all services."
    docker compose up --no-recreate
    $exitCode = $LASTEXITCODE
} finally {
    if (-not $NoStop) {
        Write-Info "Stopping RoadPulse containers..."
        docker compose down --remove-orphans | Out-Null
    }
}
exit $exitCode
