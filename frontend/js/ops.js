/*
 * NHAI TIEMS Workspace Operations:
 * Instant 1-click role switching (no login gate) for Field Responder, Dispatcher, and Supervisor.
 * Vanilla JS, XSS-safe (textContent / DOM builders only).
 */
(function () {
  "use strict";

  const ROLE_KEY = "toc_active_role";
  const USER_KEY = "toc_active_user_id";
  const REQUEST_TIMEOUT_MS = 80000;

  function resolveApiBase() {
    let base = (window.APP_CONFIG && window.APP_CONFIG.apiBase) || "";
    const override = new URLSearchParams(window.location.search).get("api");
    if (override) {
      try {
        const u = new URL(override);
        if (u.hostname === "localhost" || u.hostname === "127.0.0.1") base = u.origin;
      } catch (e) {}
    }
    return base.replace(/\/+$/, "");
  }

  const API_BASE = resolveApiBase();
  const VALID_ROLES = ["dispatcher", "responder", "supervisor"];

  function resolveInitialRole() {
    const fromUrl = (new URLSearchParams(window.location.search).get("role") || "").toLowerCase();
    if (VALID_ROLES.indexOf(fromUrl) !== -1) return fromUrl;
    const saved = (localStorage.getItem(ROLE_KEY) || "").toLowerCase();
    if (VALID_ROLES.indexOf(saved) !== -1) return saved;
    return "dispatcher";
  }

  const ops = {
    activeRole: resolveInitialRole(),
    activeUserId: parseInt(localStorage.getItem(USER_KEY) || "", 10) || null,
    directory: [],
    activeView: "assess",
    incidents: [],
    units: [],
    responders: [],
    supFilter: "all",
    auditOverridesOnly: false
  };

  function $(id) { return document.getElementById(id); }
  function show(node, on) { if (node) node.hidden = !on; }
  function clearChildren(node) { if (node) node.textContent = ""; }
  function pad2(n) { return n < 10 ? "0" + n : String(n); }

  function el(tag, opts, children) {
    const node = document.createElement(tag);
    opts = opts || {};
    if (opts.className) node.className = opts.className;
    if (opts.text != null) node.textContent = opts.text;
    if (opts.attrs) {
      for (const k in opts.attrs) node.setAttribute(k, opts.attrs[k]);
    }
    (children || []).forEach(c => { if (c) node.appendChild(c); });
    return node;
  }

  function showMsg(node, kind, text) {
    if (!node) return;
    clearChildren(node);
    if (!text) { show(node, false); return; }
    node.dataset.kind = kind;
    node.appendChild(el("p", { text: text }));
    show(node, true);
  }

  function apiFetch(path, options) {
    options = options || {};
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
    const headers = {};
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    if (!options.noRoleHeader) {
      headers["X-Role"] = ops.activeRole;
      if (ops.activeUserId) headers["X-User-Id"] = String(ops.activeUserId);
    }
    return fetch(API_BASE + path, {
      method: options.method || "GET",
      headers: headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: ctrl.signal
    }).then(res => {
      return res.text().then(txt => {
        let data = null;
        try { data = txt ? JSON.parse(txt) : null; } catch (e) {}
        if (!res.ok) {
          const detail = data && data.detail
            ? (typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail))
            : ("Request failed (" + res.status + ")");
          const err = new Error(detail);
          err.status = res.status;
          throw err;
        }
        return data;
      });
    }, err => {
      if (err && err.name === "AbortError") {
        throw new Error("Server timed out. Please retry.");
      }
      throw new Error("Can’t reach the server. If idle, it may take up to a minute to wake up.");
    }).then(
      data => { clearTimeout(timer); return data; },
      err => { clearTimeout(timer); throw err; }
    );
  }

  function fmtStatus(s) { return String(s || "").replace(/_/g, " "); }
  function fmtUnitType(t) {
    if (t === "surveillance_vehicle") return "Surveillance Vehicle";
    if (t === "rescue_ambulance") return "Rescue Ambulance";
    if (t === "tow_crane") return "Tow-away Crane";
    return fmtStatus(t);
  }

  function fmtTime(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    const datePart = d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
    return datePart + ", " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  }

  const AUDIT_ACTION_LABELS = {
    CREATED: "Created",
    VERIFIED: "Scene verified",
    FIELD_PROGRESS: "Field update",
    UNIT_ARRIVED: "Unit arrived",
    ROADWAY_CLEARED_REPORTED: "Clearance reported",
    UNITS_ASSIGNED: "Units assigned",
    UNITS_DISPATCHED: "Units dispatched",
    UNIT_DISPATCHED: "Unit dispatched",
    UNIT_RELEASED: "Unit released",
    REASSESSED: "ML re-run",
    RESPONDER_ASSIGNED: "Responder assigned",
    UPDATED: "Updated",
    INCIDENT_CLOSED: "Closed",
    SUPERVISOR_OVERRIDE: "Override"
  };

  function fmtAuditAction(action) {
    return AUDIT_ACTION_LABELS[action] || fmtStatus(action);
  }

  function fmtAuditDetail(detail) {
    return String(detail || "")
      .replace(/(\d+)\s+vehicle\(s\)/g, (_, n) => n + (n === "1" ? " vehicle" : " vehicles"))
      .replace(/lane blockage='none'/g, "no lane blockage")
      .replace(/lane blockage='shoulder'/g, "shoulder blocked")
      .replace(/lane blockage='partial_lane'/g, "partial lane blocked")
      .replace(/lane blockage='full_carriageway'/g, "full carriageway blocked")
      .replace(/traffic_control=True/g, "traffic control required")
      .replace(/traffic_control=False/g, "no traffic control")
      .replace("Roadway clearance reported (awaiting Dispatcher closure).", "Roadway cleared; awaiting Dispatcher closure.")
      .replace("Officially closed incident.", "Incident officially closed.");
  }

  function buildAuditListItem(log, includeRef) {
    const badges = [];
    if (includeRef) {
      badges.push(el("span", { className: "ref-code", text: log.incident_ref || ("#" + log.incident_id) }));
    }
    if (log.is_override && log.action !== "SUPERVISOR_OVERRIDE") {
      badges.push(el("span", { className: "audit-badge", text: "Override", attrs: { "data-kind": "override" } }));
    }
    const kind = log.is_override ? "override"
      : (log.action === "INCIDENT_CLOSED" || log.action === "ROADWAY_CLEARED_REPORTED" ? "ok" : "default");
    badges.push(el("span", { className: "audit-badge", text: fmtAuditAction(log.action), attrs: { "data-kind": kind } }));

    const extra = log.is_override && log.previous_value ? (" (" + log.previous_value + " → " + log.new_value + ")") : "";
    return el("li", { className: "audit-item", attrs: log.is_override ? { "data-override": "true" } : {} }, [
      el("div", { className: "audit-head" }, [
        el("div", { className: "audit-badges" }, badges),
        el("span", { className: "audit-time", text: fmtTime(log.created_at) })
      ]),
      el("div", { className: "audit-detail", text: fmtAuditDetail(log.detail) + extra }),
      el("div", { className: "timeline-meta", text: log.actor_name })
    ]);
  }

  /* ------------------------------------------------------------------ */
  /* Instant Role Switcher & Role-Specific Navigation                    */
  /* ------------------------------------------------------------------ */

  function syncActorForRole() {
    const matches = ops.directory.filter(u => u.role === ops.activeRole);
    const found = matches.some(u => u.id === ops.activeUserId);
    if (!found) {
      ops.activeUserId = matches.length ? matches[0].id : null;
    }
    if (ops.activeUserId) localStorage.setItem(USER_KEY, String(ops.activeUserId));
    else localStorage.removeItem(USER_KEY);

    const sel = $("active-actor-select");
    if (!sel) return;
    clearChildren(sel);
    matches.forEach(u => {
      const shortName = String(u.full_name || "").replace(/\s*\([^)]*\)\s*$/, "");
      sel.appendChild(el("option", { text: shortName, attrs: { value: String(u.id) } }));
    });
    if (ops.activeUserId) sel.value = String(ops.activeUserId);
    show(sel, matches.length > 1);
  }

  function loadDirectory() {
    return apiFetch("/api/roles/directory", { noRoleHeader: true })
      .then(list => {
        ops.directory = Array.isArray(list) ? list : [];
        syncActorForRole();
      })
      .catch(() => {
        ops.directory = [];
        syncActorForRole();
      });
  }

  function switchRole(role, preferredView) {
    if (VALID_ROLES.indexOf(role) === -1) role = "dispatcher";
    ops.activeRole = role;
    localStorage.setItem(ROLE_KEY, role);
    syncActorForRole();
    if (preferredView) ops.activeView = preferredView;
    applyRoleUI();
  }

  function applyRoleUI() {
    const role = ops.activeRole;
    const tabAssess = $("tab-assess");
    const tabQueue = $("tab-queue");
    const tabAnalytics = $("tab-analytics");

    document.querySelectorAll(".role-btn").forEach(btn => {
      btn.setAttribute("aria-pressed", btn.dataset.role === role ? "true" : "false");
    });

    show($("ws-tabs"), true);

    if (role === "responder") {
      show(tabAssess, false);
      show(tabQueue, true);
      tabQueue.textContent = "Assigned Incidents";
      show(tabAnalytics, false);
      switchView("queue");
    } else if (role === "supervisor") {
      show(tabAssess, false);
      show(tabQueue, false);
      show(tabAnalytics, true);
      tabAnalytics.textContent = "Operations Oversight";
      switchView("analytics");
    } else {
      show(tabAssess, true);
      tabAssess.textContent = "Register Incident";
      show(tabQueue, true);
      tabQueue.textContent = "Command Queue";
      show(tabAnalytics, false);
      if (ops.activeView !== "assess" && ops.activeView !== "queue") ops.activeView = "assess";
      switchView(ops.activeView);
      loadRespondersDropdown();
    }
    syncDispatchMetaVisibility();
  }

  function syncDispatchMetaVisibility() {
    const box = $("dispatch-meta-fields");
    if (!box) return;
    const isDispatcher = ops.activeRole === "dispatcher";
    show(box, isDispatcher);
    if (isDispatcher && ops.responders.length === 0) loadRespondersDropdown();
  }

  function loadRespondersDropdown() {
    if (ops.activeRole !== "dispatcher" && ops.activeRole !== "supervisor") return Promise.resolve([]);
    return apiFetch("/api/users/staff?role=responder")
      .then(list => {
        ops.responders = list || [];
        const sel = $("rep-responder");
        if (sel) {
          const prev = sel.value;
          clearChildren(sel);
          sel.appendChild(el("option", { text: "Unassigned", attrs: { value: "" } }));
          ops.responders.forEach(r => {
            sel.appendChild(el("option", { text: r.full_name, attrs: { value: String(r.id) } }));
          });
          sel.value = prev;
        }
        return ops.responders;
      })
      .catch(() => []);
  }

  function switchView(view) {
    ops.activeView = view;
    $("tab-assess").setAttribute("aria-pressed", view === "assess" ? "true" : "false");
    $("tab-queue").setAttribute("aria-pressed", view === "queue" ? "true" : "false");
    $("tab-analytics").setAttribute("aria-pressed", view === "analytics" ? "true" : "false");

    show($("view-assess"), view === "assess");
    show($("assess-steps-bar"), view === "assess");
    show($("view-queue"), view === "queue");
    show($("view-analytics"), view === "analytics");

    if (view === "queue") loadQueue();
    if (view === "analytics") loadSupervisorOversight();
  }

  /* ------------------------------------------------------------------ */
  /* Role Queue: Responder (Assigned) & Dispatcher (Command Queue)       */
  /* ------------------------------------------------------------------ */

  function loadQueue() {
    if (ops.activeRole !== "responder" && ops.activeRole !== "dispatcher") return;
    const isResp = ops.activeRole === "responder";
    $("h-queue").textContent = isResp ? "Assigned Incidents" : "Command Queue";
    $("queue-subtitle").textContent = isResp
      ? "Verify scenes, mark arrivals, and report clearance."
      : "Review reports, dispatch units, and close cleared incidents.";

    show($("queue-detail"), false);
    show($("queue-body"), true);
    showMsg($("queue-msg"), "loading", "Loading incidents…");

    const params = new URLSearchParams();
    const q = $("filter-q").value.trim();
    const st = $("filter-status").value;
    const sev = $("filter-severity").value;
    if (q) params.set("q", q);
    if (st) params.set("status", st);
    if (sev) params.set("severity", sev);
    const qs = params.toString() ? "?" + params.toString() : "";

    const calls = [apiFetch("/api/incidents" + qs)];
    if (!isResp) {
      calls.push(apiFetch("/api/units").catch(() => []));
      calls.push(loadRespondersDropdown());
    }

    Promise.all(calls)
      .then(res => {
        ops.incidents = res[0] || [];
        if (!isResp) ops.units = res[1] || [];
        showMsg($("queue-msg"), "loading", "");
        renderQueueKPIs(ops.incidents, isResp);
        if (!isResp) renderResourceStrip(ops.units);
        else show($("queue-resources"), false);
        renderQueueList(ops.incidents, id => openIncidentDetail(id));
      })
      .catch(err => showMsg($("queue-msg"), "error", err.message || "Could not load incidents."));
  }

  function renderQueueKPIs(list, isResp) {
    const host = $("queue-kpis");
    clearChildren(host);
    const unverified = list.filter(i => !i.is_verified && i.status !== "cleared").length;
    const active = list.filter(i => i.status === "dispatched" || i.status === "in_clearance").length;
    const cleared = list.filter(i => i.status === "cleared").length;
    const cards = isResp
      ? [[list.length, "Assigned"], [unverified, "Unverified"], [active, "On scene"], [cleared, "Cleared"]]
      : [[list.length, "Total"], [unverified, "Unverified"], [active, "Active"], [cleared, "Closed"]];
    cards.forEach(pair => {
      host.appendChild(el("div", { className: "kpi-card" }, [
        el("div", { className: "kpi-val", text: String(pair[0]) }),
        el("div", { className: "kpi-lbl", text: pair[1] })
      ]));
    });
  }

  function renderResourceStrip(units) {
    const host = $("queue-resources");
    clearChildren(host);
    if (!units || !units.length) { show(host, false); return; }
    show(host, true);
    host.appendChild(el("div", { className: "res-strip-title", text: "Demo Response Units" }));
    const row = el("div", { className: "unit-chips" });
    units.forEach(u => {
      let label = u.unit_code + " · " + fmtUnitType(u.unit_type) + " (" + fmtStatus(u.operational_status) + ")";
      if (u.active_incident_ref) label += " → " + u.active_incident_ref;
      row.appendChild(el("span", {
        className: "unit-chip",
        text: label,
        attrs: { "data-status": u.operational_status }
      }));
    });
    host.appendChild(row);
  }

  function renderQueueList(list, onSelect) {
    const host = $("queue-list");
    clearChildren(host);
    if (!list.length) {
      host.appendChild(el("p", { className: "note", text: "No matching incidents." }));
      return;
    }
    list.forEach(inc => {
      const a = inc.latest_assessment;
      const sev = a ? a.predicted_severity_level : "?";
      const prio = a ? a.dispatch_priority : "—";
      const respName = inc.assigned_responder ? inc.assigned_responder.full_name : "Unassigned";

      const badges = [
        el("span", { className: "ref-code", text: inc.reference_code }),
        el("span", { className: "status-pill", text: fmtStatus(inc.status), attrs: { "data-status": inc.status } }),
        el("span", { className: "tier-badge", text: "L" + sev + " · " + prio, attrs: { "data-level": String(sev) } }),
        el("span", { className: "badge-flag", text: inc.is_verified ? "Verified" : "Unverified", attrs: { "data-kind": inc.is_verified ? "ok" : "warn" } })
      ];
      if (inc.roadway_cleared_reported && inc.status !== "cleared") {
        badges.push(el("span", { className: "badge-flag", text: "Clearance reported", attrs: { "data-kind": "ok" } }));
      }
      if (inc.is_escalated) {
        badges.push(el("span", { className: "badge-flag", text: "Escalated", attrs: { "data-kind": "bad" } }));
      }
      if (inc.is_delayed) {
        badges.push(el("span", { className: "badge-flag", text: "Delayed", attrs: { "data-kind": "bad" } }));
      }

      const card = el("button", { className: "q-card", attrs: { type: "button" } }, [
        el("div", { className: "q-card-main" }, [
          el("div", { className: "q-card-top" }, badges),
          el("div", { className: "q-loc", text: inc.location_label }),
          el("div", {
            className: "q-meta",
            text: fmtStatus(inc.reporting_channel) + " · " + respName + " · " + inc.active_unit_count + " unit(s)"
          })
        ])
      ]);
      card.addEventListener("click", () => onSelect(inc.id));
      host.appendChild(card);
    });
  }

  function openIncidentDetail(id) {
    show($("queue-body"), false);
    show($("queue-detail"), true);
    const host = $("detail-content");
    clearChildren(host);
    host.appendChild(el("p", { className: "note", text: "Loading incident…" }));

    const calls = [apiFetch("/api/incidents/" + id)];
    if (ops.activeRole === "dispatcher") {
      calls.push(apiFetch("/api/units").catch(() => []));
      calls.push(loadRespondersDropdown());
    }

    Promise.all(calls)
      .then(res => {
        if (ops.activeRole === "dispatcher") ops.units = res[1] || ops.units;
        if (ops.activeRole === "responder") renderResponderDetail(res[0]);
        else renderDispatcherDetail(res[0]);
      })
      .catch(err => {
        clearChildren(host);
        host.appendChild(el("p", { className: "error", text: err.message || "Failed to load incident." }));
      });
  }

  function renderCommonIncidentHeader(host, inc) {
    const a = inc.latest_assessment;
    const badges = [
      el("span", { className: "status-pill", text: fmtStatus(inc.status), attrs: { "data-status": inc.status } }),
      a ? el("span", { className: "tier-badge", text: "Level " + a.predicted_severity_level + " · " + a.dispatch_priority, attrs: { "data-level": String(a.predicted_severity_level) } }) : null,
      el("span", { className: "badge-flag", text: inc.is_verified ? "Verified" : "Unverified", attrs: { "data-kind": inc.is_verified ? "ok" : "warn" } })
    ];
    if (inc.is_escalated) badges.push(el("span", { className: "badge-flag", text: "Escalated", attrs: { "data-kind": "bad" } }));

    host.appendChild(el("div", { className: "q-card-top" }, badges));
    host.appendChild(el("h2", {
      text: inc.location_label,
      attrs: { style: "margin: 10px 0 4px; text-transform: none; letter-spacing: -0.01em; font-size: 1.25rem; color: var(--ink);" }
    }));
    host.appendChild(el("p", {
      className: "hint",
      text: fmtStatus(inc.reporting_channel) + " · " + fmtTime(inc.occurred_at) + " · " + inc.latitude.toFixed(4) + ", " + inc.longitude.toFixed(4)
    }));

    let riskSummary = "—";
    if (inc.risk_analysis) {
      const ra = inc.risk_analysis;
      const fNames = (ra.active_factors || []).map(f => f.factor);
      const sign = ra.severe_risk_shift_percent >= 0 ? "+" : "";
      riskSummary = "L3–4: " + ra.severe_probability_percent + "% (" + sign + ra.severe_risk_shift_percent + "% vs. baseline)" +
        (fNames.length ? " · " + fNames.join(", ") : " · No elevated flags");
    }

    const sop = el("dl", { className: "sop" });
    [
      ["Impact Advisory", a ? (a.impact_tier + " (" + a.estimated_clearance_time + ") — " + a.recommended_action) : "—"],
      ["Risk Factors", riskSummary],
      ["Responder", inc.assigned_responder ? inc.assigned_responder.full_name : "Unassigned"],
      ["Scene Check", inc.is_verified
        ? (inc.vehicles_involved + " vehicle(s) · " + fmtStatus(inc.lane_blockage) + (inc.traffic_control_required ? " · Traffic control" : "") + (inc.obstruction_summary ? " — " + inc.obstruction_summary : ""))
        : "Pending verification"],
      ["Timeline", "Logged " + fmtTime(inc.created_at) + (inc.responder_arrived_at ? " · Arrived " + fmtTime(inc.responder_arrived_at) : "") + (inc.cleared_at ? " · Closed " + fmtTime(inc.cleared_at) : "")],
      ["Notes", inc.notes || "None"]
    ].forEach(pair => {
      sop.appendChild(el("div", {}, [el("dt", { text: pair[0] }), el("dd", { text: pair[1] })]));
    });
    host.appendChild(sop);
  }

  function renderAuditTimeline(host, inc) {
    const logSec = el("div", { className: "detail-section" });
    logSec.appendChild(el("h3", { text: "Audit Trail" }));
    const logList = el("ul", { className: "timeline" });
    (inc.audit_logs || []).forEach(log => {
      logList.appendChild(buildAuditListItem(log, false));
    });
    logSec.appendChild(logList);
    host.appendChild(logSec);
  }

  /* ---- Field Responder Detail ---- */
  function renderResponderDetail(inc) {
    $("detail-ref").textContent = inc.reference_code;
    const host = $("detail-content");
    clearChildren(host);
    renderCommonIncidentHeader(host, inc);

    if (inc.status !== "cleared") {
      // 1. Scene Verification Form
      const verSec = el("div", { className: "detail-section" });
      verSec.appendChild(el("h3", { text: "Scene Verification" }));
      const vehInput = el("input", { attrs: { type: "number", min: "0", max: "200", id: "ver-vehicles" } });
      vehInput.value = inc.vehicles_involved != null ? String(inc.vehicles_involved) : "1";

      const blkSel = el("select", { attrs: { id: "ver-blockage" } });
      [["none", "No lane blockage"], ["shoulder", "Shoulder blocked"], ["partial_lane", "Partial lane blocked"], ["full_carriageway", "Full carriageway blocked"]]
        .forEach(opt => blkSel.appendChild(el("option", { text: opt[1], attrs: { value: opt[0] } })));
      if (inc.lane_blockage && inc.lane_blockage !== "unverified") blkSel.value = inc.lane_blockage;

      const obsInput = el("input", { attrs: { type: "text", id: "ver-obstruction", placeholder: "e.g., Overturned truck in left lane" } });
      obsInput.value = inc.obstruction_summary || "";

      const tcChk = el("input", { attrs: { type: "checkbox", id: "ver-tc" } });
      tcChk.checked = !!inc.traffic_control_required;

      const verMsg = el("div", { className: "msg", attrs: { role: "status", hidden: "hidden" } });
      const verBtn = el("button", { className: "btn primary small", text: inc.is_verified ? "Update verification" : "Confirm verification", attrs: { type: "button" } });
      verBtn.addEventListener("click", () => {
        verBtn.disabled = true;
        apiFetch("/api/incidents/" + inc.id + "/verify", {
          method: "POST",
          body: {
            vehicles_involved: parseInt(vehInput.value || "0", 10),
            lane_blockage: blkSel.value,
            obstruction_summary: obsInput.value,
            traffic_control_required: tcChk.checked
          }
        })
          .then(updated => renderResponderDetail(updated))
          .catch(err => showMsg(verMsg, "error", err.message))
          .then(() => { verBtn.disabled = false; });
      });

      verSec.appendChild(el("div", { className: "grid-2" }, [
        el("div", { className: "field" }, [el("label", { text: "Vehicles", attrs: { "for": "ver-vehicles" } }), vehInput]),
        el("div", { className: "field" }, [el("label", { text: "Lane blockage", attrs: { "for": "ver-blockage" } }), blkSel])
      ]));
      verSec.appendChild(el("div", { className: "field" }, [el("label", { text: "Obstruction notes", attrs: { "for": "ver-obstruction" } }), obsInput]));
      verSec.appendChild(el("div", { className: "field" }, [el("label", { className: "mine-toggle" }, [tcChk, document.createTextNode(" Traffic control required")])]));
      verSec.appendChild(verBtn);
      verSec.appendChild(verMsg);
      host.appendChild(verSec);

      // 2. Arrival & Clearance Progress
      const progSec = el("div", { className: "detail-section" });
      progSec.appendChild(el("h3", { text: "Scene Progress" }));
      const progMsg = el("div", { className: "msg", attrs: { role: "status", hidden: "hidden" } });

      const notesEl = el("textarea", { attrs: { id: "resp-notes", placeholder: "Field notes…" } });
      notesEl.value = inc.notes || "";
      progSec.appendChild(el("div", { className: "field" }, [el("label", { text: "Field Notes", attrs: { "for": "resp-notes" } }), notesEl]));

      const actRow = el("div", { className: "actions row", attrs: { style: "margin-top: 10px;" } });
      if (!inc.responder_arrived_at) {
        const arrBtn = el("button", { className: "btn small", text: "Mark Arrived", attrs: { type: "button" } });
        arrBtn.addEventListener("click", () => {
          arrBtn.disabled = true;
          apiFetch("/api/incidents/" + inc.id + "/progress", {
            method: "POST",
            body: { report_responder_arrival: true, notes: notesEl.value }
          })
            .then(updated => renderResponderDetail(updated))
            .catch(err => { showMsg(progMsg, "error", err.message); arrBtn.disabled = false; });
        });
        actRow.appendChild(arrBtn);
      }

      if (!inc.roadway_cleared_reported) {
        const clrBtn = el("button", { className: "btn primary small", text: "Report Roadway Cleared", attrs: { type: "button" } });
        clrBtn.addEventListener("click", () => {
          clrBtn.disabled = true;
          apiFetch("/api/incidents/" + inc.id + "/progress", {
            method: "POST",
            body: { report_roadway_cleared: true, notes: notesEl.value }
          })
            .then(updated => renderResponderDetail(updated))
            .catch(err => { showMsg(progMsg, "error", err.message); clrBtn.disabled = false; });
        });
        actRow.appendChild(clrBtn);
      } else {
        progSec.appendChild(el("p", { className: "note", text: "Clearance reported; awaiting Dispatcher closure." }));
      }

      const saveNoteBtn = el("button", { className: "btn small", text: "Save Note", attrs: { type: "button" } });
      saveNoteBtn.addEventListener("click", () => {
        saveNoteBtn.disabled = true;
        apiFetch("/api/incidents/" + inc.id + "/progress", {
          method: "POST",
          body: { notes: notesEl.value }
        })
          .then(updated => renderResponderDetail(updated))
          .catch(err => { showMsg(progMsg, "error", err.message); saveNoteBtn.disabled = false; });
      });
      actRow.appendChild(saveNoteBtn);
      progSec.appendChild(actRow);

      // Per-unit arrival reporting (explicitly tied to unit_assignment_id)
      const activeUnits = (inc.unit_assignments || []).filter(ua =>
        ua.assignment_status === "assigned" || ua.assignment_status === "dispatched" || ua.assignment_status === "arrived"
      );
      if (activeUnits.length) {
        progSec.appendChild(el("p", { className: "hint", text: "Assigned units:" }));
        const uList = el("ul", { className: "timeline", attrs: { style: "margin-top: 8px;" } });
        activeUnits.forEach(ua => {
          const item = el("li", { className: "unit-row" });
          item.appendChild(el("div", {}, [
            el("div", { text: ua.unit_code + " · " + fmtUnitType(ua.unit_type) + " (" + fmtStatus(ua.assignment_status) + ")" }),
            el("div", { className: "timeline-meta", text: ua.arrived_at ? ("Arrived " + fmtTime(ua.arrived_at)) : "En route" })
          ]));
          if (ua.assignment_status === "assigned" || ua.assignment_status === "dispatched") {
            const uArrBtn = el("button", { className: "btn small", text: "Mark Arrived", attrs: { type: "button" } });
            uArrBtn.addEventListener("click", () => {
              uArrBtn.disabled = true;
              apiFetch("/api/incidents/" + inc.id + "/progress", {
                method: "POST",
                body: { arrived_unit_assignment_id: ua.id }
              })
                .then(updated => renderResponderDetail(updated))
                .catch(err => { showMsg(progMsg, "error", err.message); uArrBtn.disabled = false; });
            });
            item.appendChild(uArrBtn);
          }
          uList.appendChild(item);
        });
        progSec.appendChild(uList);
      }
      progSec.appendChild(progMsg);
      host.appendChild(progSec);
    }

    renderAuditTimeline(host, inc);
  }

  /* ---- Dispatcher Detail ---- */
  function renderDispatcherDetail(inc) {
    $("detail-ref").textContent = inc.reference_code;
    const host = $("detail-content");
    clearChildren(host);
    renderCommonIncidentHeader(host, inc);

    const dispMsg = el("div", { className: "msg", attrs: { role: "status", hidden: "hidden" } });

    if (inc.status !== "cleared") {
      // 1. Assign Responder + Re-run ML + Close
      const coordSec = el("div", { className: "detail-section" });
      coordSec.appendChild(el("h3", { text: "Coordination & Closure" }));

      const respSel = el("select", { attrs: { id: "disp-resp-sel" } });
      respSel.appendChild(el("option", { text: "Unassigned", attrs: { value: "" } }));
      ops.responders.forEach(r => {
        respSel.appendChild(el("option", { text: r.full_name, attrs: { value: String(r.id) } }));
      });
      respSel.value = inc.assigned_responder ? String(inc.assigned_responder.id) : "";

      const notesEl = el("textarea", { attrs: { id: "disp-notes", placeholder: "Coordination notes…" } });
      notesEl.value = inc.notes || "";

      const saveBtn = el("button", { className: "btn primary small", text: "Save", attrs: { type: "button" } });
      saveBtn.addEventListener("click", () => {
        saveBtn.disabled = true;
        const body = { notes: notesEl.value };
        if (respSel.value) body.assigned_responder_id = parseInt(respSel.value, 10);
        else body.clear_responder = true;
        apiFetch("/api/incidents/" + inc.id, { method: "PATCH", body: body })
          .then(updated => renderDispatcherDetail(updated))
          .catch(err => { showMsg(dispMsg, "error", err.message); saveBtn.disabled = false; });
      });

      const reassessBtn = el("button", { className: "btn small", text: "Re-run ML", attrs: { type: "button" } });
      reassessBtn.addEventListener("click", () => {
        reassessBtn.disabled = true;
        apiFetch("/api/incidents/" + inc.id, { method: "PATCH", body: { reassess: true } })
          .then(updated => renderDispatcherDetail(updated))
          .catch(err => { showMsg(dispMsg, "error", err.message); reassessBtn.disabled = false; });
      });

      const closeBtn = el("button", { className: "btn small", text: "Close Incident", attrs: { type: "button" } });
      closeBtn.addEventListener("click", () => {
        closeBtn.disabled = true;
        apiFetch("/api/incidents/" + inc.id, { method: "PATCH", body: { status: "cleared" } })
          .then(updated => renderDispatcherDetail(updated))
          .catch(err => { showMsg(dispMsg, "error", err.message); closeBtn.disabled = false; });
      });

      coordSec.appendChild(el("div", { className: "field" }, [el("label", { text: "Field Responder", attrs: { "for": "disp-resp-sel" } }), respSel]));
      coordSec.appendChild(el("div", { className: "field" }, [el("label", { text: "Notes", attrs: { "for": "disp-notes" } }), notesEl]));
      coordSec.appendChild(el("div", { className: "actions row", attrs: { style: "margin-top: 10px;" } }, [saveBtn, reassessBtn, closeBtn]));
      host.appendChild(coordSec);

      // 2. Physical Response Units Assignment & Lifecycle
      const unitSec = el("div", { className: "detail-section" });
      unitSec.appendChild(el("h3", { text: "Response Units" }));

      const standbyUnits = (ops.units || []).filter(u => u.operational_status === "standby");
      if (standbyUnits.length) {
        const checkWrap = el("div", { className: "unit-check-grid" });
        const selectedIds = {};
        standbyUnits.forEach(u => {
          const cb = el("input", { attrs: { type: "checkbox", value: String(u.id) } });
          cb.addEventListener("change", () => {
            if (cb.checked) selectedIds[u.id] = true;
            else delete selectedIds[u.id];
          });
          checkWrap.appendChild(el("label", { className: "unit-check" }, [
            cb,
            document.createTextNode(" " + u.unit_code + " (" + fmtUnitType(u.unit_type) + " · " + u.corridor_zone + ")")
          ]));
        });
        unitSec.appendChild(checkWrap);

        const assignBtn = el("button", { className: "btn primary small", text: "Dispatch Selected", attrs: { type: "button", style: "margin-top: 10px;" } });
        assignBtn.addEventListener("click", () => {
          const ids = [];
          for (const k in selectedIds) ids.push(parseInt(k, 10));
          if (!ids.length) { showMsg(dispMsg, "error", "Select at least one standby unit."); return; }
          assignBtn.disabled = true;
          apiFetch("/api/incidents/" + inc.id + "/units", {
            method: "POST",
            body: { unit_ids: ids, dispatch_immediately: true }
          })
            .then(updated => apiFetch("/api/units").then(u => { ops.units = u; renderDispatcherDetail(updated); }))
            .catch(err => { showMsg(dispMsg, "error", err.message); assignBtn.disabled = false; });
        });
        unitSec.appendChild(assignBtn);
      } else {
        unitSec.appendChild(el("p", { className: "note", text: "No standby units available." }));
      }

      if (inc.unit_assignments && inc.unit_assignments.length) {
        const aList = el("ul", { className: "timeline", attrs: { style: "margin-top: 12px;" } });
        inc.unit_assignments.forEach(ua => {
          const row = el("li", { className: "unit-row" });
          const times = ["Assigned " + fmtTime(ua.assigned_at)];
          if (ua.dispatched_at) times.push("Dispatched " + fmtTime(ua.dispatched_at));
          if (ua.arrived_at) times.push("Arrived " + fmtTime(ua.arrived_at));
          if (ua.released_at) times.push("Released " + fmtTime(ua.released_at));
          row.appendChild(el("div", {}, [
            el("div", { text: ua.unit_code + " · " + fmtUnitType(ua.unit_type) + " — " + fmtStatus(ua.assignment_status) }),
            el("div", { className: "timeline-meta", text: times.join(" · ") })
          ]));
          const btns = el("div", { className: "user-row-controls" });
          if (ua.assignment_status === "assigned") {
            const dBtn = el("button", { className: "btn small", text: "Dispatch", attrs: { type: "button" } });
            dBtn.addEventListener("click", () => {
              dBtn.disabled = true;
              apiFetch("/api/unit-assignments/" + ua.id, { method: "PATCH", body: { action: "dispatch" } })
                .then(updated => apiFetch("/api/units").then(u => { ops.units = u; renderDispatcherDetail(updated); }))
                .catch(err => { showMsg(dispMsg, "error", err.message); dBtn.disabled = false; });
            });
            btns.appendChild(dBtn);
          }
          if (ua.assignment_status === "assigned" || ua.assignment_status === "dispatched" || ua.assignment_status === "arrived") {
            const rBtn = el("button", { className: "btn small", text: "Release", attrs: { type: "button" } });
            rBtn.addEventListener("click", () => {
              rBtn.disabled = true;
              apiFetch("/api/unit-assignments/" + ua.id, { method: "PATCH", body: { action: "release" } })
                .then(updated => apiFetch("/api/units").then(u => { ops.units = u; renderDispatcherDetail(updated); }))
                .catch(err => { showMsg(dispMsg, "error", err.message); rBtn.disabled = false; });
            });
            btns.appendChild(rBtn);
          }
          row.appendChild(btns);
          aList.appendChild(row);
        });
        unitSec.appendChild(aList);
      }
      host.appendChild(unitSec);
    }

    host.appendChild(dispMsg);
    renderAuditTimeline(host, inc);
  }

  /* ------------------------------------------------------------------ */
  /* Supervisor Operations Oversight Dashboard                           */
  /* ------------------------------------------------------------------ */

  function loadSupervisorOversight() {
    if (ops.activeRole !== "supervisor") return;
    show($("analytics-detail"), false);
    show($("analytics-content"), true);
    showMsg($("analytics-msg"), "loading", "Loading oversight…");

    let incPath = "/api/incidents";
    if (ops.supFilter === "delayed") incPath += "?delayed_only=true";
    else if (ops.supFilter === "escalated") incPath += "?escalated_only=true";
    else if (ops.supFilter === "cleared") incPath += "?status=cleared";

    Promise.all([
      apiFetch("/api/analytics/summary"),
      apiFetch(incPath),
      apiFetch("/api/units"),
      apiFetch("/api/users"),
      apiFetch("/api/audit-logs?limit=30" + (ops.auditOverridesOnly ? "&overrides_only=true" : "")),
      loadRespondersDropdown()
    ])
      .then(res => {
        showMsg($("analytics-msg"), "loading", "");
        ops.units = res[2] || [];
        let incidents = res[1] || [];
        if (ops.supFilter === "active") incidents = incidents.filter(i => i.status !== "cleared");
        renderSupervisorOversight(res[0], incidents, ops.units, res[3] || [], res[4] || []);
      })
      .catch(err => showMsg($("analytics-msg"), "error", err.message || "Could not load oversight data."));
  }

  function renderSupervisorOversight(summary, incidents, units, users, auditLogs) {
    const host = $("analytics-content");
    clearChildren(host);

    // 1. Oversight KPIs
    const deployedUnits = units.filter(u => u.operational_status !== "standby" && u.operational_status !== "out_of_service").length;
    const kpis = el("div", { className: "kpi-grid" });
    [
      [summary.active_incidents, "Active"],
      [summary.delayed_incidents, "Delayed"],
      [summary.escalated_incidents, "Escalated"],
      [deployedUnits + " / " + summary.unit_utilization.total_units, "Units deployed"]
    ].forEach(pair => {
      kpis.appendChild(el("div", { className: "kpi-card" }, [
        el("div", { className: "kpi-val", text: String(pair[0]) }),
        el("div", { className: "kpi-lbl", text: pair[1] })
      ]));
    });
    host.appendChild(kpis);

    // 2. Incident Oversight Queue + Filters
    host.appendChild(el("h2", { text: "Incidents" }));
    const pills = el("div", { className: "sup-pills" });
    [["all", "All"], ["active", "Active"], ["delayed", "Delayed"], ["escalated", "Escalated"], ["cleared", "Closed"]].forEach(p => {
      const b = el("button", {
        className: "btn small",
        text: p[1],
        attrs: { type: "button", "aria-pressed": ops.supFilter === p[0] ? "true" : "false" }
      });
      b.addEventListener("click", () => { ops.supFilter = p[0]; loadSupervisorOversight(); });
      pills.appendChild(b);
    });
    host.appendChild(pills);

    const listHost = el("div", { className: "queue-list", attrs: { style: "margin-top: 12px;" } });
    if (!incidents.length) {
      listHost.appendChild(el("p", { className: "note", text: "No incidents in this category." }));
    } else {
      incidents.forEach(inc => {
        const a = inc.latest_assessment;
        const sev = a ? a.predicted_severity_level : "?";
        const badges = [
          el("span", { className: "ref-code", text: inc.reference_code }),
          el("span", { className: "status-pill", text: fmtStatus(inc.status), attrs: { "data-status": inc.status } }),
          el("span", { className: "tier-badge", text: "L" + sev, attrs: { "data-level": String(sev) } })
        ];
        if (inc.is_delayed) badges.push(el("span", { className: "badge-flag", text: "Delayed", attrs: { "data-kind": "bad" } }));
        if (inc.is_escalated) badges.push(el("span", { className: "badge-flag", text: "Escalated", attrs: { "data-kind": "bad" } }));

        const c = el("button", { className: "q-card", attrs: { type: "button" } }, [
          el("div", { className: "q-card-main" }, [
            el("div", { className: "q-card-top" }, badges),
            el("div", { className: "q-loc", text: inc.location_label }),
            el("div", { className: "q-meta", text: (inc.assigned_to ? inc.assigned_to.full_name : "—") + " · " + (inc.assigned_responder ? inc.assigned_responder.full_name : "Unassigned") + " · " + inc.active_unit_count + " unit(s)" })
          ])
        ]);
        c.addEventListener("click", () => openSupervisorIncident(inc.id));
        listHost.appendChild(c);
      });
    }
    host.appendChild(listHost);

    // 3. Unit Utilization & Dispatcher Workload
    host.appendChild(el("h2", { text: "Utilization & Workload" }));
    const twoCol = el("div", { className: "grid-2" });

    const utilCard = el("div", { className: "chosen" });
    utilCard.appendChild(el("div", { className: "chosen-label", text: "Units by Type (Demo)" }));
    const byType = summary.unit_utilization.by_type || {};
    for (const t in byType) {
      const stats = byType[t];
      utilCard.appendChild(el("div", {
        className: "q-meta",
        text: fmtUnitType(t) + ": " + stats.standby + " standby · " + stats.deployed + " deployed · " + stats.out_of_service + " offline"
      }));
    }
    twoCol.appendChild(utilCard);

    const wlCard = el("div", { className: "chosen" });
    wlCard.appendChild(el("div", { className: "chosen-label", text: "Dispatcher Workload" }));
    (summary.dispatcher_workload || []).forEach(d => {
      wlCard.appendChild(el("div", {
        className: "q-meta",
        text: d.full_name + ": " + d.active_incidents + " active (" + d.total_incidents + " total)"
      }));
    });
    twoCol.appendChild(wlCard);
    host.appendChild(twoCol);

    if (summary.risk_trends) {
      const rt = summary.risk_trends;
      const rtCard = el("div", { className: "chosen", attrs: { style: "margin-top: 12px;" } });
      rtCard.appendChild(el("div", { className: "chosen-label", text: "Level 3–4 Risk Trends (" + rt.high_severity_total + " incidents)" }));
      rtCard.appendChild(el("div", {
        className: "q-meta",
        text: "Junctions: " + rt.junction_count + " · Night: " + rt.nighttime_count +
          " · Adverse weather: " + rt.adverse_weather_count + " · Low vis (<5 mi): " + rt.low_visibility_count +
          " · Lane blockage: " + rt.lane_blockage_count
      }));
      host.appendChild(rtCard);
    }

    // 4. Unit Service Availability Control
    host.appendChild(el("h2", { text: "Unit Availability" }));
    const uGrid = el("div", { className: "user-list" });
    units.forEach(u => {
      const row = el("div", { className: "user-row" }, [
        el("div", {}, [
          el("div", { className: "q-loc", text: u.unit_code + " · " + fmtUnitType(u.unit_type) }),
          el("div", { className: "q-meta", text: u.corridor_zone + " · " + fmtStatus(u.operational_status) + (u.active_incident_ref ? " (" + u.active_incident_ref + ")" : "") })
        ])
      ]);
      if (u.operational_status === "standby" || u.operational_status === "out_of_service") {
        const nextSt = u.operational_status === "standby" ? "out_of_service" : "standby";
        const tog = el("button", {
          className: "btn small",
          text: u.operational_status === "standby" ? "Mark Offline" : "Set Standby",
          attrs: { type: "button" }
        });
        tog.addEventListener("click", () => {
          apiFetch("/api/units/" + u.id, { method: "PATCH", body: { operational_status: nextSt } })
            .then(() => loadSupervisorOversight())
            .catch(err => showMsg($("analytics-msg"), "error", err.message));
        });
        row.appendChild(tog);
      }
      uGrid.appendChild(row);
    });
    host.appendChild(uGrid);

    // 5. Stakeholder User Account Governance (Create, Role Switch, Deactivation)
    host.appendChild(el("h2", { text: "Staff Accounts" }));
    const addUserCard = el("div", { className: "chosen", attrs: { style: "margin-bottom: 12px;" } });
    addUserCard.appendChild(el("div", { className: "chosen-label", text: "Add Staff Member" }));
    const newNameEl = el("input", { attrs: { type: "text", id: "new-staff-name", placeholder: "Full name" } });
    const newEmailEl = el("input", { attrs: { type: "email", id: "new-staff-email", placeholder: "Email" } });
    const newRoleEl = el("select", { attrs: { id: "new-staff-role" } });
    [["responder", "Field Responder"], ["dispatcher", "TOC Dispatcher"], ["supervisor", "TOC Supervisor"]].forEach(pair => {
      newRoleEl.appendChild(el("option", { text: pair[1], attrs: { value: pair[0] } }));
    });
    const addUserBtn = el("button", { className: "btn primary small", text: "Add Staff", attrs: { type: "button", style: "margin-top: 8px;" } });
    addUserBtn.addEventListener("click", () => {
      const fullName = newNameEl.value.trim();
      const email = newEmailEl.value.trim();
      if (fullName.length < 2 || !email) {
        showMsg($("analytics-msg"), "error", "Enter a valid name and email.");
        return;
      }
      addUserBtn.disabled = true;
      apiFetch("/api/users", {
        method: "POST",
        body: { full_name: fullName, email: email, role: newRoleEl.value }
      })
        .then(() => loadDirectory())
        .then(() => loadSupervisorOversight())
        .catch(err => { showMsg($("analytics-msg"), "error", err.message); addUserBtn.disabled = false; });
    });
    addUserCard.appendChild(el("div", { className: "grid-2", attrs: { style: "margin-top: 8px;" } }, [
      el("div", { className: "field" }, [el("label", { text: "Full name", attrs: { "for": "new-staff-name" } }), newNameEl]),
      el("div", { className: "field" }, [el("label", { text: "Email", attrs: { "for": "new-staff-email" } }), newEmailEl])
    ]));
    addUserCard.appendChild(el("div", { className: "field", attrs: { style: "margin-bottom: 6px;" } }, [
      el("label", { text: "Role", attrs: { "for": "new-staff-role" } }), newRoleEl
    ]));
    addUserCard.appendChild(addUserBtn);
    host.appendChild(addUserCard);

    const usrList = el("div", { className: "user-list" });
    users.forEach(u => {
      const roleSel = el("select", { attrs: { "aria-label": "Role for " + u.full_name } });
      ["responder", "dispatcher", "supervisor"].forEach(r => {
        roleSel.appendChild(el("option", { text: r, attrs: { value: r } }));
      });
      roleSel.value = u.role;
      roleSel.addEventListener("change", () => {
        apiFetch("/api/users/" + u.id, { method: "PATCH", body: { role: roleSel.value } })
          .then(() => loadDirectory())
          .then(() => loadSupervisorOversight())
          .catch(err => showMsg($("analytics-msg"), "error", err.message));
      });

      const actBtn = el("button", {
        className: "btn small",
        text: u.is_active ? "Deactivate" : "Reactivate",
        attrs: { type: "button" }
      });
      actBtn.addEventListener("click", () => {
        apiFetch("/api/users/" + u.id, { method: "PATCH", body: { is_active: !u.is_active } })
          .then(() => loadDirectory())
          .then(() => loadSupervisorOversight())
          .catch(err => showMsg($("analytics-msg"), "error", err.message));
      });

      usrList.appendChild(el("div", { className: "user-row" }, [
        el("div", {}, [
          el("div", { className: "q-loc", text: u.full_name + (u.is_active ? "" : " (Inactive)") }),
          el("div", { className: "q-meta", text: u.email })
        ]),
        el("div", { className: "user-row-controls" }, [roleSel, actBtn])
      ]));
    });
    host.appendChild(usrList);

    // 6. System Audit & Override Log
    host.appendChild(el("h2", { text: "Audit Feed" }));
    const ovChk = el("input", { attrs: { type: "checkbox" } });
    ovChk.checked = ops.auditOverridesOnly;
    ovChk.addEventListener("change", () => {
      ops.auditOverridesOnly = ovChk.checked;
      loadSupervisorOversight();
    });
    host.appendChild(el("label", { className: "mine-toggle", attrs: { style: "margin-bottom: 10px;" } }, [
      ovChk, document.createTextNode(" Overrides only")
    ]));

    const feed = el("ul", { className: "timeline" });
    auditLogs.forEach(log => {
      feed.appendChild(buildAuditListItem(log, true));
    });
    host.appendChild(feed);
  }

  function openSupervisorIncident(id) {
    show($("analytics-content"), false);
    show($("analytics-detail"), true);
    const host = $("sup-detail-content");
    clearChildren(host);
    host.appendChild(el("p", { className: "note", text: "Loading incident…" }));
    Promise.all([
      apiFetch("/api/incidents/" + id),
      apiFetch("/api/units")
    ])
      .then(res => {
        ops.units = res[1] || [];
        renderSupervisorIncidentDetail(res[0]);
      })
      .catch(err => {
        clearChildren(host);
        host.appendChild(el("p", { className: "error", text: err.message }));
      });
  }

  function renderSupervisorIncidentDetail(inc) {
    $("sup-detail-ref").textContent = inc.reference_code;
    const host = $("sup-detail-content");
    clearChildren(host);
    renderCommonIncidentHeader(host, inc);

    // Explicit Supervisor Emergency Override Panel (Strictly bounded actions)
    const ovSec = el("div", { className: "detail-section override-box" });
    ovSec.appendChild(el("h3", { text: "Supervisor Override (Audited)" }));

    const actSel = el("select", { attrs: { id: "ov-action" } });
    [
      ["set_escalation", "Escalation / De-escalation"],
      ["reassign_responder", "Reassign Field Responder"],
      ["reassign_unit", "Reassign Response Unit"],
      ["correct_status", "Correct Incident Status"]
    ].forEach(opt => actSel.appendChild(el("option", { text: opt[1], attrs: { value: opt[0] } })));

    const dynBox = el("div", { attrs: { style: "margin-top: 10px;" } });
    const reasonEl = el("textarea", { attrs: { id: "ov-reason", placeholder: "Required reason (min 5 characters)…" } });
    const ovMsg = el("div", { className: "msg", attrs: { role: "status", hidden: "hidden" } });

    const activeAssignments = (inc.unit_assignments || []).filter(ua =>
      ua.assignment_status === "assigned" || ua.assignment_status === "dispatched" || ua.assignment_status === "arrived"
    );
    const standbyUnits = (ops.units || []).filter(u => u.operational_status === "standby");

    function renderDynFields() {
      clearChildren(dynBox);
      const act = actSel.value;
      if (act === "set_escalation") {
        const escSel = el("select", { attrs: { id: "ov-esc" } });
        escSel.appendChild(el("option", { text: "Escalate incident", attrs: { value: "true" } }));
        escSel.appendChild(el("option", { text: "Clear escalation", attrs: { value: "false" } }));
        escSel.value = inc.is_escalated ? "false" : "true";
        dynBox.appendChild(el("div", { className: "field" }, [el("label", { text: "Escalation", attrs: { "for": "ov-esc" } }), escSel]));
      } else if (act === "reassign_responder") {
        const rSel = el("select", { attrs: { id: "ov-resp" } });
        ops.responders.forEach(r => rSel.appendChild(el("option", { text: r.full_name, attrs: { value: String(r.id) } })));
        dynBox.appendChild(el("div", { className: "field" }, [el("label", { text: "New Responder", attrs: { "for": "ov-resp" } }), rSel]));
      } else if (act === "reassign_unit") {
        const oldSel = el("select", { attrs: { id: "ov-old-ua" } });
        activeAssignments.forEach(ua => {
          oldSel.appendChild(el("option", { text: ua.unit_code + " (" + fmtStatus(ua.assignment_status) + ")", attrs: { value: String(ua.id) } }));
        });
        const newSel = el("select", { attrs: { id: "ov-new-unit" } });
        standbyUnits.forEach(u => {
          newSel.appendChild(el("option", { text: u.unit_code + " · " + fmtUnitType(u.unit_type), attrs: { value: String(u.id) } }));
        });
        if (!activeAssignments.length || !standbyUnits.length) {
          dynBox.appendChild(el("p", { className: "note", text: "Needs an active assignment and a standby unit." }));
        } else {
          dynBox.appendChild(el("div", { className: "grid-2" }, [
            el("div", { className: "field" }, [el("label", { text: "Replace unit", attrs: { "for": "ov-old-ua" } }), oldSel]),
            el("div", { className: "field" }, [el("label", { text: "With standby unit", attrs: { "for": "ov-new-unit" } }), newSel])
          ]));
        }
      } else if (act === "correct_status") {
        const stSel = el("select", { attrs: { id: "ov-status" } });
        ["open", "dispatched", "in_clearance", "cleared"].forEach(s => {
          stSel.appendChild(el("option", { text: fmtStatus(s), attrs: { value: s } }));
        });
        stSel.value = inc.status;
        const relChk = el("input", { attrs: { type: "checkbox", id: "ov-release" } });
        dynBox.appendChild(el("div", { className: "field" }, [el("label", { text: "Status", attrs: { "for": "ov-status" } }), stSel]));
        if (activeAssignments.length) {
          dynBox.appendChild(el("label", { className: "mine-toggle", attrs: { style: "margin-bottom: 10px;" } }, [
            relChk, document.createTextNode(" Release " + activeAssignments.length + " active unit(s) if closing")
          ]));
        }
      }
    }

    actSel.addEventListener("change", renderDynFields);
    renderDynFields();

    const applyBtn = el("button", { className: "btn primary small", text: "Apply Override", attrs: { type: "button" } });
    applyBtn.addEventListener("click", () => {
      const act = actSel.value;
      const body = { action: act, reason: reasonEl.value.trim() };
      if (body.reason.length < 5) { showMsg(ovMsg, "error", "Enter a reason (min 5 characters)."); return; }
      if (act === "set_escalation") body.is_escalated = $("ov-esc").value === "true";
      else if (act === "reassign_responder") {
        if (!$("ov-resp") || !$("ov-resp").value) { showMsg(ovMsg, "error", "No active responder available."); return; }
        body.assigned_responder_id = parseInt($("ov-resp").value, 10);
      } else if (act === "reassign_unit") {
        if (!$("ov-old-ua") || !$("ov-new-unit")) { showMsg(ovMsg, "error", "Active assignment and standby unit required."); return; }
        body.old_assignment_id = parseInt($("ov-old-ua").value, 10);
        body.new_unit_id = parseInt($("ov-new-unit").value, 10);
      } else if (act === "correct_status") {
        body.status = $("ov-status").value;
        body.release_active_units = !!($("ov-release") && $("ov-release").checked);
      }

      applyBtn.disabled = true;
      apiFetch("/api/incidents/" + inc.id + "/override", { method: "POST", body: body })
        .then(updated => apiFetch("/api/units").then(u => { ops.units = u; renderSupervisorIncidentDetail(updated); }))
        .catch(err => { showMsg(ovMsg, "error", err.message); applyBtn.disabled = false; });
    });

    ovSec.appendChild(el("div", { className: "field" }, [el("label", { text: "Action", attrs: { "for": "ov-action" } }), actSel]));
    ovSec.appendChild(dynBox);
    ovSec.appendChild(el("div", { className: "field" }, [el("label", { text: "Reason (required)", attrs: { "for": "ov-reason" } }), reasonEl]));
    ovSec.appendChild(applyBtn);
    ovSec.appendChild(ovMsg);
    host.appendChild(ovSec);

    const delSec = el("div", { className: "detail-section" });
    delSec.appendChild(el("h3", { text: "Delete Incident" }));
    delSec.appendChild(el("p", {
      className: "hint",
      text: "Permanently deletes this incident and its audit trail, and frees assigned units."
    }));
    const delMsg = el("div", { className: "msg", attrs: { role: "status", hidden: "hidden" } });
    const delBtn = el("button", {
      className: "btn small danger",
      text: "Delete Incident",
      attrs: { type: "button", style: "margin-top: 10px;" }
    });
    delBtn.addEventListener("click", () => {
      if (!window.confirm("Permanently delete " + inc.reference_code + " and release assigned units?")) return;
      delBtn.disabled = true;
      apiFetch("/api/incidents/" + inc.id, { method: "DELETE" })
        .then(() => loadSupervisorOversight())
        .catch(err => { showMsg(delMsg, "error", err.message); delBtn.disabled = false; });
    });
    delSec.appendChild(delBtn);
    delSec.appendChild(delMsg);
    host.appendChild(delSec);

    renderAuditTimeline(host, inc);
  }

  /* ------------------------------------------------------------------ */
  /* Public Bridge for app.js                                            */
  /* ------------------------------------------------------------------ */

  window.WorkspaceOps = {
    onEnterReview: syncDispatchMetaVisibility,
    submitAssessment: (payload, context) => {
      if (ops.activeRole !== "dispatcher") {
        return apiFetch("/predict", { method: "POST", body: payload, noRoleHeader: true }).then(data => {
          return { persisted: false, prediction: data, incident: null };
        });
      }
      const body = {};
      for (const k in payload) body[k] = payload[k];
      body.location_label = context.location_label;
      body.latitude = context.latitude;
      body.longitude = context.longitude;
      body.occurred_at = context.occurred_at;
      body.reporting_channel = context.reporting_channel || "caller";
      body.assigned_responder_id = context.assigned_responder_id || null;
      body.telemetry_provenance = context.telemetry_provenance || {};
      body.notes = "";
      return apiFetch("/api/incidents", { method: "POST", body: body }).then(inc => {
        return { persisted: true, prediction: inc.latest_assessment, incident: inc };
      });
    },
    openIncidentDetail: id => { switchView("queue"); openIncidentDetail(id); },
    switchView: switchView,
    switchRole: switchRole
  };

  /* ------------------------------------------------------------------ */
  /* Wiring                                                              */
  /* ------------------------------------------------------------------ */

  function init() {
    $("tab-assess").addEventListener("click", () => switchView("assess"));
    $("tab-queue").addEventListener("click", () => switchView("queue"));
    $("tab-analytics").addEventListener("click", () => switchView("analytics"));

    document.querySelectorAll(".role-btn").forEach(btn => {
      btn.addEventListener("click", () => switchRole(btn.dataset.role));
    });

    const actorSel = $("active-actor-select");
    if (actorSel) {
      actorSel.addEventListener("change", () => {
        ops.activeUserId = parseInt(actorSel.value, 10) || null;
        if (ops.activeUserId) localStorage.setItem(USER_KEY, String(ops.activeUserId));
        if (ops.activeView === "queue") loadQueue();
        if (ops.activeView === "analytics") loadSupervisorOversight();
      });
    }

    $("queue-refresh-btn").addEventListener("click", loadQueue);
    $("filter-q").addEventListener("input", loadQueue);
    $("filter-status").addEventListener("change", loadQueue);
    $("filter-severity").addEventListener("change", loadQueue);
    $("detail-back-btn").addEventListener("click", loadQueue);

    $("sup-refresh-btn").addEventListener("click", loadSupervisorOversight);
    $("sup-detail-back-btn").addEventListener("click", loadSupervisorOversight);

    loadDirectory().then(() => applyRoleUI());
  }

  init();
})();
