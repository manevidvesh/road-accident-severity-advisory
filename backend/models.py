from datetime import datetime, timezone
from sqlalchemy import (
    Boolean,
    CheckConstraint,
    Column,
    DateTime,
    Float,
    ForeignKey,
    Integer,
    String,
    Text,
)
from sqlalchemy.orm import relationship
from db import Base

VALID_ROLES = ("responder", "dispatcher", "supervisor")
VALID_STATUSES = ("open", "dispatched", "in_clearance", "cleared")
VALID_UNIT_TYPES = ("surveillance_vehicle", "rescue_ambulance", "tow_crane")
VALID_UNIT_STATUSES = ("standby", "assigned", "dispatched", "on_scene", "out_of_service")
VALID_ASSIGNMENT_STATUSES = ("assigned", "dispatched", "arrived", "released", "reassigned")
ACTIVE_ASSIGNMENT_STATUSES = ("assigned", "dispatched", "arrived")
VALID_REPORTING_CHANNELS = ("caller", "patrol", "police", "other", "web_portal")
VALID_LANE_BLOCKAGES = ("unverified", "none", "shoulder", "partial_lane", "full_carriageway")


def utcnow():
    return datetime.now(timezone.utc)


class Role(Base):
    """Normalized stakeholder role definition."""

    __tablename__ = "roles"

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String(32), unique=True, nullable=False, index=True)
    description = Column(String(255), nullable=False)

    users = relationship("User", back_populates="role")


class User(Base):
    """Registered TOC stakeholder account."""

    __tablename__ = "users"

    id = Column(Integer, primary_key=True, index=True)
    full_name = Column(String(120), nullable=False)
    email = Column(String(180), unique=True, nullable=False, index=True)
    password_hash = Column(String(255), nullable=False)
    role_id = Column(Integer, ForeignKey("roles.id", ondelete="RESTRICT"), nullable=False, index=True)
    is_active = Column(Boolean, nullable=False, default=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)

    role = relationship("Role", back_populates="users")
    reported_incidents = relationship(
        "Incident", foreign_keys="Incident.reported_by_id", back_populates="reported_by"
    )
    assigned_incidents = relationship(
        "Incident", foreign_keys="Incident.assigned_to_id", back_populates="assigned_to"
    )
    responder_incidents = relationship(
        "Incident", foreign_keys="Incident.assigned_responder_id", back_populates="assigned_responder"
    )


class Incident(Base):
    """Core highway incident record with telemetry snapshot, verification, and lifecycle timestamps."""

    __tablename__ = "incidents"
    __table_args__ = (
        CheckConstraint("latitude >= -90.0 AND latitude <= 90.0", name="ck_incident_lat"),
        CheckConstraint("longitude >= -180.0 AND longitude <= 180.0", name="ck_incident_lon"),
        CheckConstraint("month >= 1 AND month <= 12", name="ck_incident_month"),
        CheckConstraint("hour >= 0 AND hour <= 23", name="ck_incident_hour"),
        CheckConstraint(
            "status IN ('open', 'dispatched', 'in_clearance', 'cleared')",
            name="ck_incident_status",
        ),
        CheckConstraint(
            "reporting_channel IN ('caller', 'patrol', 'police', 'other', 'web_portal')",
            name="ck_incident_reporting_channel",
        ),
        CheckConstraint(
            "vehicles_involved IS NULL OR vehicles_involved >= 0",
            name="ck_incident_vehicles_nonneg",
        ),
        CheckConstraint(
            "lane_blockage IN ('unverified', 'none', 'shoulder', 'partial_lane', 'full_carriageway')",
            name="ck_incident_lane_blockage",
        ),
    )

    id = Column(Integer, primary_key=True, index=True)
    reference_code = Column(String(32), unique=True, nullable=False, index=True)
    reported_by_id = Column(Integer, ForeignKey("users.id", ondelete="RESTRICT"), nullable=False, index=True)
    assigned_to_id = Column(Integer, ForeignKey("users.id", ondelete="SET NULL"), nullable=True, index=True)
    assigned_responder_id = Column(Integer, ForeignKey("users.id", ondelete="SET NULL"), nullable=True, index=True)

    reporting_channel = Column(String(32), nullable=False, default="web_portal")
    location_label = Column(String(300), nullable=False)
    latitude = Column(Float, nullable=False)
    longitude = Column(Float, nullable=False)
    occurred_at = Column(String(64), nullable=False)
    month = Column(Integer, nullable=False)
    hour = Column(Integer, nullable=False)

    temperature = Column(Float, nullable=True)
    humidity = Column(Float, nullable=True)
    visibility = Column(Float, nullable=True)
    wind_speed = Column(Float, nullable=True)
    precipitation = Column(Float, nullable=True)

    crossing = Column(Boolean, nullable=False, default=False)
    junction = Column(Boolean, nullable=False, default=False)
    traffic_signal = Column(Boolean, nullable=False, default=False)

    weather_condition = Column(String(80), nullable=False, default="Unknown")
    sunrise_sunset = Column(String(16), nullable=False, default="Unknown")
    telemetry_provenance = Column(Text, nullable=False, default="{}")

    is_verified = Column(Boolean, nullable=False, default=False)
    verified_at = Column(DateTime(timezone=True), nullable=True)
    responder_arrived_at = Column(DateTime(timezone=True), nullable=True)
    vehicles_involved = Column(Integer, nullable=True)
    lane_blockage = Column(String(32), nullable=False, default="unverified")
    obstruction_summary = Column(String(300), nullable=False, default="")
    traffic_control_required = Column(Boolean, nullable=False, default=False)
    roadway_cleared_reported = Column(Boolean, nullable=False, default=False)

    is_escalated = Column(Boolean, nullable=False, default=False, index=True)
    escalation_reason = Column(String(300), nullable=False, default="")

    status = Column(String(24), nullable=False, default="open", index=True)
    notes = Column(Text, nullable=False, default="")
    dispatched_at = Column(DateTime(timezone=True), nullable=True)
    in_clearance_at = Column(DateTime(timezone=True), nullable=True)
    cleared_at = Column(DateTime(timezone=True), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, onupdate=utcnow)

    reported_by = relationship("User", foreign_keys=[reported_by_id], back_populates="reported_incidents")
    assigned_to = relationship("User", foreign_keys=[assigned_to_id], back_populates="assigned_incidents")
    assigned_responder = relationship("User", foreign_keys=[assigned_responder_id], back_populates="responder_incidents")
    assessments = relationship(
        "SeverityAssessment",
        back_populates="incident",
        cascade="all, delete-orphan",
        order_by="SeverityAssessment.created_at.desc()",
    )
    audit_logs = relationship(
        "IncidentAuditLog",
        back_populates="incident",
        cascade="all, delete-orphan",
        order_by="IncidentAuditLog.created_at.desc()",
    )
    unit_assignments = relationship(
        "UnitAssignment",
        back_populates="incident",
        order_by="UnitAssignment.assigned_at.desc()",
    )


class SeverityAssessment(Base):
    """Persisted ML traffic-impact prediction and SOP advisory tier for an incident."""

    __tablename__ = "severity_assessments"
    __table_args__ = (
        CheckConstraint("predicted_severity >= 1 AND predicted_severity <= 4", name="ck_assessment_severity"),
    )

    id = Column(Integer, primary_key=True, index=True)
    incident_id = Column(Integer, ForeignKey("incidents.id", ondelete="CASCADE"), nullable=False, index=True)
    assessed_by_id = Column(Integer, ForeignKey("users.id", ondelete="RESTRICT"), nullable=False)

    predicted_severity = Column(Integer, nullable=False)
    impact_tier = Column(String(80), nullable=False)
    estimated_clearance_time = Column(String(80), nullable=False)
    dispatch_priority = Column(String(24), nullable=False)
    recommended_action = Column(Text, nullable=False)
    confidence_json = Column(Text, nullable=False)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)

    incident = relationship("Incident", back_populates="assessments")
    assessed_by = relationship("User")


class IncidentAuditLog(Base):
    """Operational audit trail tracking incident creation, verifications, dispatches, and overrides."""

    __tablename__ = "incident_audit_logs"

    id = Column(Integer, primary_key=True, index=True)
    incident_id = Column(Integer, ForeignKey("incidents.id", ondelete="CASCADE"), nullable=False, index=True)
    actor_id = Column(Integer, ForeignKey("users.id", ondelete="RESTRICT"), nullable=False)

    action = Column(String(48), nullable=False)
    from_status = Column(String(24), nullable=True)
    to_status = Column(String(24), nullable=True)
    detail = Column(Text, nullable=False)
    is_override = Column(Boolean, nullable=False, default=False)
    previous_value = Column(Text, nullable=True)
    new_value = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)

    incident = relationship("Incident", back_populates="audit_logs")
    actor = relationship("User")


class ResponseUnit(Base):
    """Physical NHAI-style highway response unit (separate from staff user accounts)."""

    __tablename__ = "response_units"
    __table_args__ = (
        CheckConstraint(
            "unit_type IN ('surveillance_vehicle', 'rescue_ambulance', 'tow_crane')",
            name="ck_unit_type",
        ),
        CheckConstraint(
            "operational_status IN ('standby', 'assigned', 'dispatched', 'on_scene', 'out_of_service')",
            name="ck_unit_operational_status",
        ),
    )

    id = Column(Integer, primary_key=True, index=True)
    unit_code = Column(String(32), unique=True, nullable=False, index=True)
    unit_type = Column(String(32), nullable=False, index=True)
    corridor_zone = Column(String(120), nullable=False)
    operational_status = Column(String(24), nullable=False, default="standby", index=True)
    is_demo = Column(Boolean, nullable=False, default=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)

    assignments = relationship(
        "UnitAssignment",
        back_populates="unit",
        order_by="UnitAssignment.assigned_at.desc()",
    )


class UnitAssignment(Base):
    """Tracks assignment, dispatch, arrival, and release of a physical response unit on an incident."""

    __tablename__ = "unit_assignments"
    __table_args__ = (
        CheckConstraint(
            "assignment_status IN ('assigned', 'dispatched', 'arrived', 'released', 'reassigned')",
            name="ck_unit_assignment_status",
        ),
    )

    id = Column(Integer, primary_key=True, index=True)
    incident_id = Column(Integer, ForeignKey("incidents.id", ondelete="RESTRICT"), nullable=False, index=True)
    unit_id = Column(Integer, ForeignKey("response_units.id", ondelete="RESTRICT"), nullable=False, index=True)
    assigned_by_id = Column(Integer, ForeignKey("users.id", ondelete="RESTRICT"), nullable=False)

    assignment_status = Column(String(24), nullable=False, default="assigned", index=True)
    assigned_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    dispatched_at = Column(DateTime(timezone=True), nullable=True)
    arrived_at = Column(DateTime(timezone=True), nullable=True)
    released_at = Column(DateTime(timezone=True), nullable=True)
    notes = Column(Text, nullable=False, default="")

    incident = relationship("Incident", back_populates="unit_assignments")
    unit = relationship("ResponseUnit", back_populates="assignments")
    assigned_by = relationship("User")
