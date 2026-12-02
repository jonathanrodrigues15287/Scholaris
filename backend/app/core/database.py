import logging
import os
import subprocess
import time
from contextvars import ContextVar, Token
from collections.abc import Generator
from dataclasses import dataclass
from time import perf_counter

from sqlalchemy import create_engine, event, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker

from app.core.config import settings


logger = logging.getLogger(__name__)


@dataclass
class QueryMetrics:
	query_count: int = 0
	db_time: float = 0.0


_active_query_metrics: ContextVar[QueryMetrics | None] = ContextVar(
	"active_query_metrics",
	default=None,
)


def begin_query_metrics() -> Token[QueryMetrics | None]:
	return _active_query_metrics.set(QueryMetrics())


def end_query_metrics(token: Token[QueryMetrics | None]) -> QueryMetrics:
	metrics = _active_query_metrics.get()
	_active_query_metrics.reset(token)
	if metrics is None:
		raise RuntimeError("No active query metrics scope")
	return metrics


class Base(DeclarativeBase):
	pass


engine = create_engine(settings.DATABASE_URL, pool_pre_ping=True)
SessionLocal = sessionmaker(bind=engine, autoflush=False, autocommit=False)


def is_database_online() -> bool:
	try:
		with engine.connect() as connection:
			connection.execute(text("SELECT 1"))
	except SQLAlchemyError:
		return False
	return True


def ensure_database_online(timeout_seconds: int = 30, retry_interval_seconds: float = 1) -> None:
	if is_database_online():
		return

	_start_local_postgres_service()
	deadline = time.monotonic() + timeout_seconds
	while time.monotonic() < deadline:
		if is_database_online():
			return
		time.sleep(min(retry_interval_seconds, max(0, deadline - time.monotonic())))

	raise RuntimeError(
		f"Database is unavailable after {timeout_seconds} seconds; "
		"check DATABASE_URL and the local database service."
	)


def _start_local_postgres_service() -> None:
	database_url = make_url(settings.DATABASE_URL)
	if (
		os.name != "nt"
		or database_url.drivername.partition("+")[0] != "postgresql"
		or database_url.host not in {None, "", "localhost", "127.0.0.1", "::1"}
	):
		return

	command = r"""
$services = @(Get-Service -Name 'postgresql*' -ErrorAction SilentlyContinue)
if ($services.Count -eq 0) { exit 3 }
if ($services.Count -gt 1) {
    $running = @($services | Where-Object { $_.Status -eq 'Running' })
    if ($running.Count -gt 0) { exit 0 }
    Write-Error 'Multiple stopped PostgreSQL services were found; start the intended service manually.'
    exit 4
}
$service = $services[0]
if ($service.Status -eq 'Running') { exit 0 }
try {
    Start-Service -Name $service.Name -ErrorAction Stop
} catch {
    Write-Error $_
    exit 1
}
"""
	try:
		result = subprocess.run(
			["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command],
			capture_output=True,
			text=True,
			timeout=30,
			check=False,
		)
	except (OSError, subprocess.TimeoutExpired) as error:
		raise RuntimeError("Could not start the local PostgreSQL service.") from error

	if result.returncode == 3:
		return
	if result.returncode != 0:
		details = result.stderr.strip() or result.stdout.strip()
		raise RuntimeError(f"Could not start the local PostgreSQL service: {details}")


@event.listens_for(engine, "before_cursor_execute")
def _start_query_timer(
	conn,
	cursor,
	statement,
	parameters,
	context,
	executemany,
):
	if _active_query_metrics.get() is not None:
		context._scholaris_query_started_at = perf_counter()


@event.listens_for(engine, "after_cursor_execute")
def _record_query_metrics(
	conn,
	cursor,
	statement,
	parameters,
	context,
	executemany,
):
	metrics = _active_query_metrics.get()
	started_at = getattr(context, "_scholaris_query_started_at", None)
	if metrics is not None and started_at is not None:
		metrics.query_count += 1
		metrics.db_time += perf_counter() - started_at


def get_db() -> Generator[Session, None, None]:
	db = SessionLocal()
	try:
		yield db
	finally:
		db.close()
