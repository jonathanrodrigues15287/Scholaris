from fastapi.testclient import TestClient

from app.main import app


def test_health_endpoint_returns_ok():
    with TestClient(app) as client:
        response = client.get("/api/v1/health")

    assert response.status_code == 200
    body = response.json()
    assert body["status"] in {"ok", "degraded"}
    assert body["database"]["status"] == "online"
    assert "deadline_email" in body


def test_health_endpoint_reports_database_offline(monkeypatch):
    monkeypatch.setattr("app.main.is_database_online", lambda: False)

    with TestClient(app) as client:
        response = client.get("/api/v1/health")

    assert response.status_code == 503
    body = response.json()
    assert body["status"] == "degraded"
    assert body["database"]["status"] == "offline"


def test_cors_preflight_allows_frontend_on_fallback_port(client):
    response = client.options(
        "/api/v1/auth/login",
        headers={
            "Origin": "http://localhost:5501",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type,x-csrf-token,x-idempotency-key",
        },
    )

    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == "http://localhost:5501"


def test_cors_preflight_allows_frontend_on_loopback_ip(client):
    response = client.options(
        "/api/v1/auth/login",
        headers={
            "Origin": "http://127.0.0.1:5500",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type,x-csrf-token,x-idempotency-key",
        },
    )

    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == "http://127.0.0.1:5500"


def test_openapi_document_is_available():
    with TestClient(app) as client:
        response = client.get("/api/v1/openapi.json")

    assert response.status_code == 200
    document = response.json()
    assert document["info"]["title"] == "Scholaris API"
    assert "/api/v1/health" in document["paths"]


def test_database_startup_retries_after_starting_local_service(monkeypatch):
    from app.core import database

    checks = iter([False, True])
    service_starts = []
    monkeypatch.setattr(database, "is_database_online", lambda: next(checks))
    monkeypatch.setattr(
        database,
        "_start_local_postgres_service",
        lambda: service_starts.append(True),
    )
    monkeypatch.setattr(database.time, "sleep", lambda _: None)

    database.ensure_database_online(timeout_seconds=1, retry_interval_seconds=0)

    assert service_starts == [True]


def test_database_startup_fails_explicitly_when_database_stays_offline(monkeypatch):
    import pytest

    from app.core import database

    monkeypatch.setattr(database, "is_database_online", lambda: False)
    monkeypatch.setattr(database, "_start_local_postgres_service", lambda: None)

    with pytest.raises(RuntimeError, match="Database is unavailable"):
        database.ensure_database_online(timeout_seconds=0)
