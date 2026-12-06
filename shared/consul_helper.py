import os
import random
import socket
import requests
from typing import Optional

CONSUL_HOST = os.getenv("CONSUL_HOST", "localhost")
CONSUL_PORT = int(os.getenv("CONSUL_PORT", "8500"))
CONSUL_BASE_URL = f"http://{CONSUL_HOST}:{CONSUL_PORT}/v1"


def get_service_ip() -> str:
    """Resolve the appropriate service IP address for local or Docker execution."""
    env_ip = os.getenv("SERVICE_HOST")
    if env_ip:
        return env_ip
    try:
        hostname = socket.gethostname()
        return socket.gethostbyname(hostname)
    except Exception:
        return "127.0.0.1"


def register_service(service_name: str, service_id: str, port: int, tags: list[str] = None) -> bool:
    """Register a microservice in Consul with an HTTP health check every 5 seconds."""
    ip_address = get_service_ip()
    if CONSUL_HOST in ["localhost", "127.0.0.1"] and not os.getenv("SERVICE_HOST"):
        ip_address = "127.0.0.1"

    payload = {
        "ID": service_id,
        "Name": service_name,
        "Tags": tags or ["roadpulse", "microservice"],
        "Address": ip_address,
        "Port": port,
        "Check": {
            "HTTP": f"http://{ip_address}:{port}/health",
            "Interval": "5s",
            "Timeout": "2s",
            "DeregisterCriticalServiceAfter": "30s"
        }
    }

    try:
        response = requests.put(f"{CONSUL_BASE_URL}/agent/service/register", json=payload, timeout=3)
        if response.status_code == 200:
            print(f"[Consul] Registered service '{service_name}' ({service_id}) at {ip_address}:{port}")
            return True
        else:
            print(f"[Consul] Failed to register service '{service_name}': {response.text}")
            return False
    except Exception as e:
        print(f"[Consul] Connection error while registering '{service_name}': {e}")
        return False


def deregister_service(service_id: str) -> None:
    """Deregister a microservice from Consul on clean shutdown."""
    try:
        requests.put(f"{CONSUL_BASE_URL}/agent/service/deregister/{service_id}", timeout=2)
        print(f"[Consul] Deregistered service '{service_id}'")
    except Exception:
        pass


def discover_service(service_name: str) -> Optional[str]:
    """
    Discover a healthy (passing) instance of a service from Consul and return its base URL.
    Automatically excludes unhealthy instances and load-balances across healthy ones.
    """
    try:
        url = f"{CONSUL_BASE_URL}/health/service/{service_name}?passing=true"
        response = requests.get(url, timeout=2)
        if response.status_code == 200:
            services = response.json()
            if not services:
                print(f"[Consul] No healthy instances available for service: '{service_name}'")
                return None
            chosen = random.choice(services)
            address = chosen["Service"]["Address"]
            port = chosen["Service"]["Port"]
            return f"http://{address}:{port}"
    except Exception as e:
        print(f"[Consul] Error discovering service '{service_name}': {e}")
    return None


def get_all_services_status() -> list[dict]:
    """Fetch health check statuses for all registered services."""
    try:
        checks_resp = requests.get(f"{CONSUL_BASE_URL}/agent/checks", timeout=2)
        if checks_resp.status_code == 200:
            checks = checks_resp.json()
            result = []
            for check_id, info in checks.items():
                result.append({
                    "service_id": info.get("ServiceID"),
                    "service_name": info.get("ServiceName"),
                    "status": info.get("Status"),
                    "output": info.get("Output", "").strip()
                })
            return result
    except Exception as e:
        print(f"[Consul] Failed to fetch service statuses: {e}")
    return []