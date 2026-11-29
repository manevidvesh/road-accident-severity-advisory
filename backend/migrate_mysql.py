"""
Explicit, idempotent MySQL 8.0 schema migration for the Highway Incident Management System.

Usage:
    python migrate_mysql.py --target test   # Migrate TEST_DATABASE_URL (toc_incidents_test)
    python migrate_mysql.py --target dev    # Migrate DATABASE_URL (toc_incidents)

Preserves all existing tables, rows, foreign keys, InnoDB engine, and utf8mb4_unicode_ci collation.
Does NOT drop or recreate existing tables.
"""

import argparse
import os
from pathlib import Path
from dotenv import load_dotenv
from sqlalchemy import create_engine, text

load_dotenv(Path(__file__).resolve().parent / ".env")


INCIDENT_COLUMNS = [
    ("assigned_responder_id", "INT NULL"),
    ("reporting_channel", "VARCHAR(32) NOT NULL DEFAULT 'web_portal'"),
    ("is_verified", "TINYINT(1) NOT NULL DEFAULT 0"),
    ("verified_at", "DATETIME NULL"),
    ("responder_arrived_at", "DATETIME NULL"),
    ("vehicles_involved", "INT NULL"),
    ("lane_blockage", "VARCHAR(32) NOT NULL DEFAULT 'unverified'"),
    ("obstruction_summary", "VARCHAR(300) NOT NULL DEFAULT ''"),
    ("traffic_control_required", "TINYINT(1) NOT NULL DEFAULT 0"),
    ("roadway_cleared_reported", "TINYINT(1) NOT NULL DEFAULT 0"),
    ("is_escalated", "TINYINT(1) NOT NULL DEFAULT 0"),
    ("escalation_reason", "VARCHAR(300) NOT NULL DEFAULT ''"),
    ("dispatched_at", "DATETIME NULL"),
    ("in_clearance_at", "DATETIME NULL"),
    ("cleared_at", "DATETIME NULL"),
]

INCIDENT_CHECKS = [
    (
        "ck_incident_reporting_channel",
        "reporting_channel IN ('caller', 'patrol', 'police', 'other', 'web_portal')",
    ),
    (
        "ck_incident_vehicles_nonneg",
        "vehicles_involved IS NULL OR vehicles_involved >= 0",
    ),
    (
        "ck_incident_lane_blockage",
        "lane_blockage IN ('unverified', 'none', 'shoulder', 'partial_lane', 'full_carriageway')",
    ),
]

AUDIT_COLUMNS = [
    ("is_override", "TINYINT(1) NOT NULL DEFAULT 0"),
    ("previous_value", "TEXT NULL"),
    ("new_value", "TEXT NULL"),
]


def _column_exists(conn, schema: str, table: str, column: str) -> bool:
    row = conn.execute(
        text(
            "SELECT 1 FROM information_schema.COLUMNS "
            "WHERE TABLE_SCHEMA = :s AND TABLE_NAME = :t AND COLUMN_NAME = :c"
        ),
        {"s": schema, "t": table, "c": column},
    ).first()
    return row is not None


def _constraint_exists(conn, schema: str, table: str, constraint_name: str) -> bool:
    row = conn.execute(
        text(
            "SELECT 1 FROM information_schema.TABLE_CONSTRAINTS "
            "WHERE TABLE_SCHEMA = :s AND TABLE_NAME = :t AND CONSTRAINT_NAME = :n"
        ),
        {"s": schema, "t": table, "n": constraint_name},
    ).first()
    return row is not None


def _index_exists(conn, schema: str, table: str, index_name: str) -> bool:
    row = conn.execute(
        text(
            "SELECT 1 FROM information_schema.STATISTICS "
            "WHERE TABLE_SCHEMA = :s AND TABLE_NAME = :t AND INDEX_NAME = :n"
        ),
        {"s": schema, "t": table, "n": index_name},
    ).first()
    return row is not None


def run_migration(database_url: str) -> None:
    os.environ["DATABASE_URL"] = database_url
    # Import models after DATABASE_URL is set so Base knows about new tables
    from db import Base
    import models  # noqa: F401

    engine = create_engine(database_url, pool_pre_ping=True, future=True)
    if engine.dialect.name != "mysql":
        raise RuntimeError(f"migrate_mysql.py only supports MySQL, got {engine.dialect.name}")

    # 1. Create missing tables only (response_units, unit_assignments, or fresh DB tables)
    Base.metadata.create_all(bind=engine)

    with engine.begin() as conn:
        schema = conn.execute(text("SELECT DATABASE()")).scalar()
        print(f"Migrating MySQL schema '{schema}'...")

        # 2. Add missing columns to incidents
        for col_name, col_def in INCIDENT_COLUMNS:
            if not _column_exists(conn, schema, "incidents", col_name):
                conn.execute(text(f"ALTER TABLE incidents ADD COLUMN `{col_name}` {col_def}"))
                print(f"  + incidents.{col_name}")
            else:
                print(f"  = incidents.{col_name} (already exists)")

        # 3. Index + FK on incidents.assigned_responder_id
        if not _index_exists(conn, schema, "incidents", "ix_incidents_assigned_responder_id"):
            conn.execute(
                text("CREATE INDEX ix_incidents_assigned_responder_id ON incidents (assigned_responder_id)")
            )
            print("  + index ix_incidents_assigned_responder_id")
        if not _index_exists(conn, schema, "incidents", "ix_incidents_is_escalated"):
            conn.execute(
                text("CREATE INDEX ix_incidents_is_escalated ON incidents (is_escalated)")
            )
            print("  + index ix_incidents_is_escalated")
        if not _constraint_exists(conn, schema, "incidents", "fk_incidents_assigned_responder"):
            # Check if SQLAlchemy already created an auto-named FK on assigned_responder_id
            existing_fk = conn.execute(
                text(
                    "SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE "
                    "WHERE TABLE_SCHEMA = :s AND TABLE_NAME = 'incidents' "
                    "AND COLUMN_NAME = 'assigned_responder_id' AND REFERENCED_TABLE_NAME = 'users'"
                ),
                {"s": schema},
            ).first()
            if not existing_fk:
                conn.execute(
                    text(
                        "ALTER TABLE incidents ADD CONSTRAINT fk_incidents_assigned_responder "
                        "FOREIGN KEY (assigned_responder_id) REFERENCES users(id) ON DELETE SET NULL"
                    )
                )
                print("  + FK fk_incidents_assigned_responder")

        # 4. Add CHECK constraints to incidents
        for ck_name, ck_expr in INCIDENT_CHECKS:
            if not _constraint_exists(conn, schema, "incidents", ck_name):
                conn.execute(text(f"ALTER TABLE incidents ADD CONSTRAINT `{ck_name}` CHECK ({ck_expr})"))
                print(f"  + CHECK {ck_name}")

        # 5. Add missing columns to incident_audit_logs
        for col_name, col_def in AUDIT_COLUMNS:
            if not _column_exists(conn, schema, "incident_audit_logs", col_name):
                conn.execute(text(f"ALTER TABLE incident_audit_logs ADD COLUMN `{col_name}` {col_def}"))
                print(f"  + incident_audit_logs.{col_name}")
            else:
                print(f"  = incident_audit_logs.{col_name} (already exists)")

        tables = [r[0] for r in conn.execute(text("SHOW TABLES")).fetchall()]
        print(f"Verified tables in '{schema}': {', '.join(sorted(tables))}")

    engine.dispose()
    print("Migration completed cleanly.")


def main():
    parser = argparse.ArgumentParser(description="Apply NHAI TIEMS MySQL schema migration.")
    parser.add_argument(
        "--target",
        choices=["test", "dev"],
        required=True,
        help="Target database from .env ('test' = TEST_DATABASE_URL, 'dev' = DATABASE_URL)",
    )
    args = parser.parse_args()
    env_key = "TEST_DATABASE_URL" if args.target == "test" else "DATABASE_URL"
    url = os.getenv(env_key)
    if not url:
        raise SystemExit(f"{env_key} is not set in environment or .env")
    run_migration(url)


if __name__ == "__main__":
    main()
