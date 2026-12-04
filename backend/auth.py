from fastapi import Depends, Header, HTTPException, status
from sqlalchemy.orm import Session, joinedload

from db import get_db
from models import ResponseUnit, Role, User

ROLE_DEFINITIONS = {
    "responder": "Field Responder — verifies scene conditions, reports arrival, field progress, and roadway clearance.",
    "dispatcher": "TOC Dispatcher — registers incidents, assigns responders and physical units, coordinates dispatch, and closes cleared incidents.",
    "supervisor": "TOC Supervisor — monitors active/delayed/escalated incidents, unit utilization, dispatcher workload, user access, incident deletion, and explicit overrides.",
}

NO_LOGIN_PASSWORD_MARKER = "role-switcher-no-login"


def get_current_user(
    x_role: str | None = Header(default=None, alias="X-Role"),
    x_user_id: int | None = Header(default=None, alias="X-User-Id"),
    db: Session = Depends(get_db),
) -> User:
    """Resolve the active stakeholder account from request role/actor headers (no login gate)."""
    if x_user_id is not None:
        user = (
            db.query(User)
            .options(joinedload(User.role))
            .filter(User.id == x_user_id)
            .first()
        )
        if not user or not user.is_active:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Selected stakeholder account not found or deactivated.",
            )
        if x_role and (not user.role or user.role.name != x_role.strip().lower()):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Selected user does not match the active stakeholder role.",
            )
        return user

    if not x_role:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Stakeholder role header (X-Role) is required.",
        )

    role_name = x_role.strip().lower()
    if role_name not in ROLE_DEFINITIONS:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Invalid stakeholder role '{role_name}'. Must be one of: {', '.join(ROLE_DEFINITIONS)}.",
        )

    user = (
        db.query(User)
        .join(Role)
        .options(joinedload(User.role))
        .filter(Role.name == role_name, User.is_active.is_(True))
        .order_by(User.id.asc())
        .first()
    )
    if not user:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"No active stakeholder account available for role '{role_name}'.",
        )
    return user


def require_roles(*allowed_roles: str):
    """Dependency enforcing that the active stakeholder holds one of the allowed roles."""
    def _checker(user: User = Depends(get_current_user)) -> User:
        role_name = user.role.name if user.role else ""
        if role_name not in allowed_roles:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"Action restricted to roles: {', '.join(allowed_roles)}.",
            )
        return user

    return _checker


def seed_initial_data(db: Session) -> None:
    """Seed normalized roles, default stakeholder accounts, and clearly labelled demo response units."""
    roles_by_name = {}
    for role_name, desc in ROLE_DEFINITIONS.items():
        role = db.query(Role).filter(Role.name == role_name).first()
        if not role:
            role = Role(name=role_name, description=desc)
            db.add(role)
            db.flush()
        else:
            role.description = desc
        roles_by_name[role_name] = role

    demo_accounts = [
        ("Alex Rivera (Field Responder)", "responder@toc.gov", "responder"),
        ("Vikram Rao (Field Responder)", "vikram.responder@toc.gov", "responder"),
        ("Maya Chen (TOC Dispatcher)", "dispatcher@toc.gov", "dispatcher"),
        ("Jordan Patel (TOC Supervisor)", "supervisor@toc.gov", "supervisor"),
    ]
    for full_name, email, role_name in demo_accounts:
        existing = db.query(User).filter(User.email == email).first()
        if not existing:
            db.add(
                User(
                    full_name=full_name,
                    email=email,
                    password_hash=NO_LOGIN_PASSWORD_MARKER,
                    role_id=roles_by_name[role_name].id,
                    is_active=True,
                )
            )

    demo_units = [
        ("DEMO-HSV-01", "surveillance_vehicle", "Demo NH-44 North Plaza"),
        ("DEMO-HSV-02", "surveillance_vehicle", "Demo NH-48 Interchange"),
        ("DEMO-AMB-01", "rescue_ambulance", "Demo NH-44 Trauma Post"),
        ("DEMO-AMB-02", "rescue_ambulance", "Demo NH-48 Toll Bay"),
        ("DEMO-CRN-01", "tow_crane", "Demo NH-44 Heavy Yard"),
        ("DEMO-CRN-02", "tow_crane", "Demo NH-48 Junction Yard"),
    ]
    if db.query(ResponseUnit).count() == 0:
        for code, unit_type, zone in demo_units:
            db.add(
                ResponseUnit(
                    unit_code=code,
                    unit_type=unit_type,
                    corridor_zone=zone,
                    operational_status="standby",
                    is_demo=True,
                )
            )

    db.commit()
