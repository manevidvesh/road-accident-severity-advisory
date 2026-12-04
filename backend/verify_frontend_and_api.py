import os
from pathlib import Path
from dotenv import load_dotenv

BACKEND_DIR = Path(__file__).resolve().parent
ROOT_DIR = BACKEND_DIR.parent
load_dotenv(BACKEND_DIR / ".env")

test_db_url = os.getenv(
    "TEST_DATABASE_URL",
    "mysql+pymysql://root:admin@127.0.0.1:3306/toc_incidents_test",
)
os.environ["DATABASE_URL"] = test_db_url

from fastapi.testclient import TestClient
from db import Base, engine
from main import app


def test_all():
    print("=== STARTING COMPREHENSIVE NHAI TIEMS MYSQL VERIFICATION ===")
    assert engine.dialect.name == "mysql", f"Expected mysql dialect, got {engine.dialect.name}"

    # Reset clean test schema in MySQL
    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)

    with TestClient(app) as client:
        # 1. Health & root checks
        res = client.get("/health")
        assert res.status_code == 200 and res.json()["database_connected"] is True
        res_root = client.get("/", headers={"Accept": "text/html,application/json"})
        assert res_root.status_code == 200 and "system" in res_root.json()
        print("PASS: /health (MySQL connected) and / root API metadata verified")

        # 2. Frontend files check (no login modal / sign-in gate)
        for fpath in [
            "frontend/index.html",
            "frontend/workspace.html",
            "frontend/css/styles.css",
            "frontend/js/config.js",
            "frontend/js/model-options.js",
            "frontend/js/ops.js",
            "frontend/js/app.js",
        ]:
            assert (ROOT_DIR / fpath).exists(), f"Missing frontend file: {fpath}"
        ws_html = (ROOT_DIR / "frontend/workspace.html").read_text(encoding="utf-8")
        assert "role-switcher" in ws_html and "auth-modal" not in ws_html and "open-auth-btn" not in ws_html
        print("PASS: All frontend files present (role switcher active, sign-in modal removed)")

        # 3. ML preservation (/auto-populate + /predict)
        auto_res = client.post("/auto-populate", json={
            "latitude": 17.3850,
            "longitude": 78.4867,
            "timestamp": "2026-11-28T14:30:00",
        })
        assert auto_res.status_code == 200
        report = auto_res.json()["prefilled_incident_report"]
        pred_payload = {
            "temperature": report["temperature"],
            "humidity": report["humidity"],
            "visibility": report["visibility"],
            "wind_speed": report["wind_speed"],
            "precipitation": report["precipitation"],
            "crossing": False,
            "junction": True,
            "traffic_signal": False,
            "month": report["month"],
            "hour": report["hour"],
            "weather_condition": report["weather_condition"],
            "sunrise_sunset": report["sunrise_sunset"],
        }
        pred_res = client.post("/predict", json=pred_payload)
        assert pred_res.status_code == 200
        pred_json = pred_res.json()
        assert pred_json["predicted_severity_level"] in [1, 2, 3, 4]
        assert "risk_analysis" in pred_json and "active_factors" in pred_json["risk_analysis"]
        assert any("Junction" in f["factor"] for f in pred_json["risk_analysis"]["active_factors"])
        print("PASS: Existing ML /auto-populate and /predict (with risk_analysis) verified")

        # 4. Role directory & header-based RBAC setup (no login endpoints)
        assert client.get("/api/incidents").status_code == 401
        assert client.get("/api/incidents", headers={"X-Role": "invalid_role"}).status_code == 422

        dir_res = client.get("/api/roles/directory")
        assert dir_res.status_code == 200
        directory = dir_res.json()
        responders = [u for u in directory if u["role"] == "responder"]
        assert len(responders) >= 2
        resp1_id = responders[0]["id"]
        resp2_id = responders[1]["id"]

        resp1_headers = {"X-Role": "responder", "X-User-Id": str(resp1_id)}
        resp2_headers = {"X-Role": "responder", "X-User-Id": str(resp2_id)}
        disp_headers = {"X-Role": "dispatcher"}
        sup_headers = {"X-Role": "supervisor"}

        # Only Supervisor can create new staff users via POST /api/users
        assert client.post("/api/users", json={
            "full_name": "Unauthorized Staff",
            "email": "unauth@toc.gov",
            "role": "responder",
        }, headers=disp_headers).status_code == 403

        create_staff_res = client.post("/api/users", json={
            "full_name": "Priya Sharma",
            "email": "priya.responder@toc.gov",
            "role": "responder",
        }, headers=sup_headers)
        assert create_staff_res.status_code == 201
        staff3_id = create_staff_res.json()["id"]
        print("PASS: Role directory, header RBAC, and Supervisor staff creation verified")

        # 5. Dispatcher registers incident; Responder & Supervisor blocked from routine registration
        create_payload = dict(pred_payload, **{
            "location_label": "NH-44 Km 142, Outer Ring Junction",
            "latitude": 17.3850,
            "longitude": 78.4867,
            "occurred_at": "2026-11-28T14:30:00",
            "reporting_channel": "caller",
            "assigned_responder_id": resp1_id,
            "telemetry_provenance": auto_res.json()["field_status"],
            "notes": "Caller reported multi-vehicle collision.",
        })
        assert client.post("/api/incidents", json=create_payload, headers=resp1_headers).status_code == 403
        assert client.post("/api/incidents", json=create_payload, headers=sup_headers).status_code == 403

        c_res = client.post("/api/incidents", json=create_payload, headers=disp_headers)
        assert c_res.status_code == 201, c_res.text
        inc = c_res.json()
        inc_id = inc["id"]
        assert inc["status"] == "open"
        assert inc["reporting_channel"] == "caller"
        assert inc["assigned_responder"]["id"] == resp1_id
        assert inc["is_verified"] is False
        print("PASS: Incident registration restricted to Dispatcher and assigned_responder_id preserved")

        # 6. Responder scoping & scene verification
        assert len(client.get("/api/incidents", headers=resp2_headers).json()) == 0
        assert client.get(f"/api/incidents/{inc_id}", headers=resp2_headers).status_code == 403
        assert client.post(
            f"/api/incidents/{inc_id}/verify",
            json={"vehicles_involved": 2, "lane_blockage": "partial_lane", "obstruction_summary": "Truck blocking left lane", "traffic_control_required": True},
            headers=resp2_headers,
        ).status_code == 403

        v_res = client.post(
            f"/api/incidents/{inc_id}/verify",
            json={"vehicles_involved": 2, "lane_blockage": "partial_lane", "obstruction_summary": "Truck blocking left lane", "traffic_control_required": True},
            headers=resp1_headers,
        )
        assert v_res.status_code == 200
        assert v_res.json()["is_verified"] is True
        assert v_res.json()["vehicles_involved"] == 2
        assert v_res.json()["lane_blockage"] == "partial_lane"
        print("PASS: Field Responder scoping and scene verification verified")

        # 7. Physical response units, availability, concurrency 409 check
        units = client.get("/api/units", headers=disp_headers).json()
        assert len(units) == 6 and all(u["is_demo"] is True and u["operational_status"] == "standby" for u in units)
        hsv = next(u for u in units if u["unit_type"] == "surveillance_vehicle")
        amb = next(u for u in units if u["unit_type"] == "rescue_ambulance")
        crn = next(u for u in units if u["unit_type"] == "tow_crane")
        crn2 = [u for u in units if u["unit_type"] == "tow_crane"][1]

        # Responder cannot assign units
        assert client.post(f"/api/incidents/{inc_id}/units", json={"unit_ids": [hsv["id"]]}, headers=resp1_headers).status_code == 403

        # Dispatcher assigns HSV + AMB
        a_res = client.post(
            f"/api/incidents/{inc_id}/units",
            json={"unit_ids": [hsv["id"], amb["id"]], "dispatch_immediately": True, "notes": "Proceed to NH-44 Km 142"},
            headers=disp_headers,
        )
        assert a_res.status_code == 200
        inc = a_res.json()
        assert inc["status"] == "dispatched"
        assert inc["dispatched_at"] is not None
        assert len(inc["unit_assignments"]) == 2

        # Create second incident and verify busy unit returns 409 Conflict
        c2_res = client.post("/api/incidents", json=create_payload, headers=disp_headers)
        inc2_id = c2_res.json()["id"]
        busy_res = client.post(
            f"/api/incidents/{inc2_id}/units",
            json={"unit_ids": [hsv["id"]], "dispatch_immediately": True},
            headers=disp_headers,
        )
        assert busy_res.status_code == 409, f"Expected 409 for busy unit, got {busy_res.status_code}"
        print("PASS: Unit assignment & 409 busy-unit protection verified")

        # 8. Correction #1: Responder arrival must NOT mark physical units as arrived
        p1 = client.post(
            f"/api/incidents/{inc_id}/progress",
            json={"report_responder_arrival": True, "notes": "Patrol arrived ahead of crane"},
            headers=resp1_headers,
        )
        assert p1.status_code == 200
        assert p1.json()["responder_arrived_at"] is not None
        assert all(ua["arrived_at"] is None and ua["assignment_status"] == "dispatched" for ua in p1.json()["unit_assignments"])

        # Mark specific unit_assignment_id as arrived
        hsv_ua = next(ua for ua in p1.json()["unit_assignments"] if ua["unit_id"] == hsv["id"])
        p2 = client.post(
            f"/api/incidents/{inc_id}/progress",
            json={"arrived_unit_assignment_id": hsv_ua["id"]},
            headers=resp1_headers,
        )
        assert p2.status_code == 200
        assert p2.json()["status"] == "in_clearance"
        updated_hsv_ua = next(ua for ua in p2.json()["unit_assignments"] if ua["id"] == hsv_ua["id"])
        updated_amb_ua = next(ua for ua in p2.json()["unit_assignments"] if ua["unit_id"] == amb["id"])
        assert updated_hsv_ua["arrived_at"] is not None and updated_hsv_ua["unit_operational_status"] == "on_scene"
        assert updated_amb_ua["arrived_at"] is None
        print("PASS: Responder arrival separated from unit-specific arrival")

        # 9. Responder reports roadway clearance -> Dispatcher releases units & closes
        p3 = client.post(
            f"/api/incidents/{inc_id}/progress",
            json={"report_roadway_cleared": True},
            headers=resp1_headers,
        )
        assert p3.status_code == 200
        assert p3.json()["roadway_cleared_reported"] is True
        assert p3.json()["status"] == "in_clearance"  # Responder did NOT close it

        # Dispatcher cannot close while active units remain (409)
        assert client.patch(f"/api/incidents/{inc_id}", json={"status": "cleared"}, headers=disp_headers).status_code == 409

        # Release both units and close
        for ua in p3.json()["unit_assignments"]:
            rel = client.patch(f"/api/unit-assignments/{ua['id']}", json={"action": "release"}, headers=disp_headers)
            assert rel.status_code == 200
        close_res = client.patch(f"/api/incidents/{inc_id}", json={"status": "cleared"}, headers=disp_headers)
        assert close_res.status_code == 200
        assert close_res.json()["status"] == "cleared" and close_res.json()["cleared_at"] is not None
        print("PASS: Roadway clearance reporting -> unit release -> official closure verified")

        # 10. Correction #2 & #3: Supervisor overrides (atomic unit reassignment + protected status closure + escalation + audit)
        # Assign crane 1 to inc2
        a2_res = client.post(
            f"/api/incidents/{inc2_id}/units",
            json={"unit_ids": [crn["id"]], "dispatch_immediately": True},
            headers=disp_headers,
        )
        crn1_ua = a2_res.json()["unit_assignments"][0]

        # Override without reason rejected (422)
        assert client.post(
            f"/api/incidents/{inc2_id}/override",
            json={"action": "set_escalation", "reason": "ok", "is_escalated": True},
            headers=sup_headers,
        ).status_code == 422

        # Atomic unit reassignment: crn -> crn2
        swap_res = client.post(
            f"/api/incidents/{inc2_id}/override",
            json={
                "action": "reassign_unit",
                "old_assignment_id": crn1_ua["id"],
                "new_unit_id": crn2["id"],
                "reason": "Crane 1 hydraulic fault; dispatching Crane 2",
            },
            headers=sup_headers,
        )
        assert swap_res.status_code == 200, swap_res.text
        swap_uas = swap_res.json()["unit_assignments"]
        old_row = next(u for u in swap_uas if u["id"] == crn1_ua["id"])
        new_row = next(u for u in swap_uas if u["unit_id"] == crn2["id"])
        assert old_row["assignment_status"] == "reassigned" and old_row["released_at"] is not None
        assert new_row["assignment_status"] == "assigned"

        # Verify crn is back on standby
        units_after = client.get("/api/units", headers=sup_headers).json()
        assert next(u for u in units_after if u["id"] == crn["id"])["operational_status"] == "standby"
        assert next(u for u in units_after if u["id"] == crn2["id"])["operational_status"] == "assigned"

        # Protected supervisor status correction: cannot close while crn2 is active unless release_active_units=True
        prot_res = client.post(
            f"/api/incidents/{inc2_id}/override",
            json={"action": "correct_status", "status": "cleared", "reason": "Police took over scene"},
            headers=sup_headers,
        )
        assert prot_res.status_code == 409

        force_close = client.post(
            f"/api/incidents/{inc2_id}/override",
            json={
                "action": "correct_status",
                "status": "cleared",
                "release_active_units": True,
                "reason": "Police cleared scene and released crane",
            },
            headers=sup_headers,
        )
        assert force_close.status_code == 200
        assert force_close.json()["status"] == "cleared"
        assert all(u["assignment_status"] in ("released", "reassigned") for u in force_close.json()["unit_assignments"])
        print("PASS: Atomic unit reassignment and protected supervisor closure verified")

        # 11. Supervisor analytics & audit logs + user deactivation + Supervisor DELETE (full CRUD)
        assert client.delete(f"/api/incidents/{inc_id}", headers=resp1_headers).status_code == 403
        assert client.delete(f"/api/incidents/{inc_id}", headers=disp_headers).status_code == 403
        assert client.get("/api/analytics/summary", headers=disp_headers).status_code == 403

        ana = client.get("/api/analytics/summary", headers=sup_headers)
        assert ana.status_code == 200
        ana_data = ana.json()
        assert ana_data["total_incidents"] == 2
        assert "unit_utilization" in ana_data and "dispatcher_workload" in ana_data
        assert "risk_trends" in ana_data and "junction_count" in ana_data["risk_trends"]

        audits = client.get("/api/audit-logs?overrides_only=true", headers=sup_headers)
        assert audits.status_code == 200 and len(audits.json()) >= 2

        deact = client.patch(f"/api/users/{staff3_id}", json={"is_active": False}, headers=sup_headers)
        assert deact.status_code == 200 and deact.json()["is_active"] is False

        # Create a 3rd incident with an active unit, then delete via Supervisor to confirm unit release + cascade
        c3_res = client.post("/api/incidents", json=create_payload, headers=disp_headers)
        assert c3_res.status_code == 201
        inc3_id = c3_res.json()["id"]
        assert client.post(
            f"/api/incidents/{inc3_id}/units",
            json={"unit_ids": [hsv["id"]], "dispatch_immediately": True},
            headers=disp_headers,
        ).status_code == 200

        del3 = client.delete(f"/api/incidents/{inc3_id}", headers=sup_headers)
        assert del3.status_code == 200 and del3.json()["deleted"] is True
        assert client.get(f"/api/incidents/{inc3_id}", headers=sup_headers).status_code == 404
        units_post_del = client.get("/api/units", headers=sup_headers).json()
        assert next(u for u in units_post_del if u["id"] == hsv["id"])["operational_status"] == "standby"
        print("PASS: Supervisor analytics, audit logs, user deactivation, and incident DELETE verified")

    Base.metadata.drop_all(bind=engine)
    engine.dispose()
    print("\n=== ALL NHAI TIEMS MYSQL VERIFICATION CHECKS PASSED ===")


if __name__ == "__main__":
    test_all()
