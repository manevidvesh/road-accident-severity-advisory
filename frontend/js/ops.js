/*
 * NHAI TIEMS Workspace Operations:
 * Distinct role interfaces for Field Responder, Dispatcher, and Supervisor.
 * Vanilla JS, XSS-safe (textContent / DOM builders only).
 */
(function () {
  "use strict";

  var TOKEN_KEY = "toc_access_token";

  function resolveApiBase() {
    var base = (window.APP_CONFIG && window.APP_CONFIG.apiBase) || "";
    var override = new URLSearchParams(window.location.search).get("api");
    if (override) {
      try {
        var u = new URL(override);
        if (u.hostname === "localhost" || u.hostname === "127.0.0.1") base = u.origin;
      } catch (e) {}
    }
    return base.replace(/\/+$/, "");
  }

  var API_BASE = resolveApiBase();

  var ops = {
    token: localStorage.getItem(TOKEN_KEY) || "",
    user: null,
    activeView: "assess",
    incidents: [],
    units: [],
    responders: [],
    supFilter: "all",
    auditOverridesOnly: false
  };

  function $(id) { return document.getElementById(id); }
  function show(node, on) { if (node) node.hidden = !on; }

  function el(tag, opts, children) {
    var node = document.createElement(tag);
    opts = opts || {};
    if (opts.className) node.className = opts.className;
    if (opts.text != null) node.textContent = opts.text;
    if (opts.attrs) Object.keys(opts.attrs).forEach(function (k) { node.setAttribute(k, opts.attrs[k]); });
    (children || []).forEach(function (c) { if (c) node.appendChild(c); });
    return node;
  }

  function showMsg(node, kind, text) {
    if (!node) return;
    node.replaceChildren();
    if (!text) { show(node, false); return; }
    node.dataset.kind = kind;
    node.appendChild(el("p", { text: text }));
    show(node, true);
  }

  function apiFetch(path, options) {
    options = options || {};
    var headers = {};
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    if (ops.token) headers["Authorization"] = "Bearer " + ops.token;
    return fetch(API_BASE + path, {
      method: options.method || "GET",
      headers: headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined
    }).then(function (res) {
      return res.text().then(function (txt) {
        var data = null;
        try { data = txt ? JSON.parse(txt) : null; } catch (e) {}
        if (!res.ok) {
          var detail = data && data.detail
            ? (typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail))
            : ("Request failed (" + res.status + ")");
          var err = new Error(detail);
          err.status = res.status;
          throw err;
        }
        return data;
      });
    });
  }

  function fmtStatus(s) { return String(s || "").replace(/_/g, " "); }
  function fmtUnitType(t) {
    if (t === "surveillance_vehicle") return "Surveillance Vehicle";
    if (t === "rescue_ambulance") return "Rescue Ambulance";
    if (t === "tow_crane") return "Tow-away Crane";
    return fmtStatus(t);
  }

  /* ------------------------------------------------------------------ */
  /* Auth Session & Role-Specific Navigation                             */
  /* ------------------------------------------------------------------ */

  function setToken(token) {
    ops.token = token || "";
    if (ops.token) localStorage.setItem(TOKEN_KEY, ops.token);
    else localStorage.removeItem(TOKEN_KEY);
  }

  function applyRoleUI() {
    var role = ops.user ? ops.user.role : "guest";
    var pill = $("auth-user-pill");
    var openBtn = $("open-auth-btn");
    var outBtn = $("signout-btn");
    var tabAssess = $("tab-assess");
    var tabQueue = $("tab-queue");
    var tabAnalytics = $("tab-analytics");
    var banner = $("auth-status-banner");

    if (ops.user) {
      var shortName = String(ops.user.full_name || "").replace(/\s*\([^)]*\)\s*$/, "");
      pill.replaceChildren(
        el("span", { className: "user-pill-name", text: shortName }),
        el("span", { className: "role-tag", text: role })
      );
      show(pill, true);
      show(openBtn, false);
      show(outBtn, true);
      show(banner, false);
    } else {
      show(pill, false);
      show(openBtn, true);
      show(outBtn, false);
      banner.replaceChildren();
      banner.appendChild(document.createTextNode("Guest preview — "));
      var signLink = el("button", { className: "link", text: "sign in", attrs: { type: "button" } });
      signLink.addEventListener("click", function () { openAuthModal("login"); });
      banner.appendChild(signLink);
      banner.appendChild(document.createTextNode(" to save incidents and manage highway response."));
    }

    var wsTabs = $("ws-tabs");
    show(wsTabs, role !== "guest");

    // Distinct role tabs:
    // - Guest: ML Preview only (tabs hidden on mobile/desktop)
    // - Responder: Assigned Incidents only
    // - Dispatcher: Register Incident + Command Queue
    // - Supervisor: Operations Oversight only
    if (role === "responder") {
      show(tabAssess, false);
      show(tabQueue, true);
      tabQueue.textContent = "Assigned Incidents";
      show(tabAnalytics, false);
      switchView("queue");
    } else if (role === "dispatcher") {
      show(tabAssess, true);
      tabAssess.textContent = "Register Incident";
      show(tabQueue, true);
      tabQueue.textContent = "Command Queue";
      show(tabAnalytics, false);
      if (ops.activeView === "analytics") switchView("queue");
      else switchView(ops.activeView);
      loadRespondersDropdown();
    } else if (role === "supervisor") {
      show(tabAssess, false);
      show(tabQueue, false);
      show(tabAnalytics, true);
      tabAnalytics.textContent = "Operations Oversight";
      switchView("analytics");
    } else {
      show(tabAssess, true);
      tabAssess.textContent = "ML Preview";
      show(tabQueue, false);
      show(tabAnalytics, false);
      switchView("assess");
    }
    syncDispatchMetaVisibility();
  }

  function syncDispatchMetaVisibility() {
    var box = $("dispatch-meta-fields");
    if (!box) return;
    var isDispatcher = ops.user && ops.user.role === "dispatcher";
    show(box, !!isDispatcher);
    if (isDispatcher && ops.responders.length === 0) loadRespondersDropdown();
  }

  function loadRespondersDropdown() {
    if (!ops.user || (ops.user.role !== "dispatcher" && ops.user.role !== "supervisor")) return Promise.resolve([]);
    return apiFetch("/api/users/staff?role=responder")
      .then(function (list) {
        ops.responders = list || [];
        var sel = $("rep-responder");
        if (sel) {
          var prev = sel.value;
          sel.replaceChildren(el("option", { text: "Unassigned (assign later)", attrs: { value: "" } }));
          ops.responders.forEach(function (r) {
            sel.appendChild(el("option", { text: r.full_name, attrs: { value: String(r.id) } }));
          });
          sel.value = prev;
        }
        return ops.responders;
      })
      .catch(function () { return []; });
  }

  var lastModalFocus = null;

  function getModalFocusables() {
    var modal = $("auth-modal");
    if (!modal || modal.hidden) return [];
    var all = modal.querySelectorAll("button, input, select, a[href], [tabindex]:not([tabindex='-1'])");
    return Array.prototype.filter.call(all, function (node) {
      return !node.disabled && node.offsetParent !== null;
    });
  }

  function onModalKeydown(ev) {
    var modal = $("auth-modal");
    if (!modal || modal.hidden) return;
    if (ev.key === "Escape") {
      ev.preventDefault();
      closeAuthModal();
      return;
    }
    if (ev.key === "Tab") {
      var list = getModalFocusables();
      if (!list.length) return;
      var first = list[0];
      var last = list[list.length - 1];
      if (ev.shiftKey && (document.activeElement === first || !modal.contains(document.activeElement))) {
        ev.preventDefault();
        last.focus();
      } else if (!ev.shiftKey && document.activeElement === last) {
        ev.preventDefault();
        first.focus();
      }
    }
  }

  function openAuthModal(tab) {
    lastModalFocus = document.activeElement;
    switchAuthTab(tab || "login");
    showMsg($("login-msg"), "error", "");
    showMsg($("reg-msg"), "error", "");
    show($("auth-modal"), true);
    var focusEl = tab === "register" ? $("reg-name") : $("login-email");
    if (focusEl) focusEl.focus();
  }

  function closeAuthModal() {
    show($("auth-modal"), false);
    if (lastModalFocus && lastModalFocus.focus) {
      lastModalFocus.focus();
      lastModalFocus = null;
    }
  }

  function switchAuthTab(tab) {
    var isLogin = tab !== "register";
    $("auth-tab-login").setAttribute("aria-selected", isLogin ? "true" : "false");
    $("auth-tab-register").setAttribute("aria-selected", isLogin ? "false" : "true");
    show($("login-form"), isLogin);
    show($("register-form"), !isLogin);
  }

  function handleLogin(ev) {
    ev.preventDefault();
    showMsg($("login-msg"), "error", "");
    var email = $("login-email").value.trim();
    var password = $("login-password").value;
    if (!email || !password) { showMsg($("login-msg"), "error", "Enter email and password."); return; }
    var btn = $("login-submit");
    btn.disabled = true;
    apiFetch("/api/auth/login", { method: "POST", body: { email: email, password: password } })
      .then(function (data) {
        setToken(data.access_token);
        ops.user = data.user;
        ops.responders = [];
        closeAuthModal();
        applyRoleUI();
      })
      .catch(function (err) { showMsg($("login-msg"), "error", err.message || "Sign in failed."); })
      .then(function () { btn.disabled = false; });
  }

  function handleRegister(ev) {
    ev.preventDefault();
    showMsg($("reg-msg"), "error", "");
    var fullName = $("reg-name").value.trim();
    var email = $("reg-email").value.trim();
    var password = $("reg-password").value;
    var role = $("reg-role").value;
    if (fullName.length < 2 || !email || password.length < 6) {
      showMsg($("reg-msg"), "error", "Enter your name, valid email, and password (min 6 characters).");
      return;
    }
    var btn = $("reg-submit");
    btn.disabled = true;
    apiFetch("/api/auth/register", {
      method: "POST",
      body: { full_name: fullName, email: email, password: password, role: role }
    })
      .then(function (data) {
        setToken(data.access_token);
        ops.user = data.user;
        ops.responders = [];
        closeAuthModal();
        applyRoleUI();
      })
      .catch(function (err) { showMsg($("reg-msg"), "error", err.message || "Registration failed."); })
      .then(function () { btn.disabled = false; });
  }

  function signOut() {
    setToken("");
    ops.user = null;
    ops.incidents = [];
    ops.units = [];
    ops.responders = [];
    applyRoleUI();
  }

  function restoreSession() {
    if (!ops.token) { applyRoleUI(); return Promise.resolve(); }
    return apiFetch("/api/auth/me")
      .then(function (user) { ops.user = user; })
      .catch(function () { setToken(""); ops.user = null; })
      .then(function () { applyRoleUI(); });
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
    show($("auth-status-banner"), view === "assess" && !ops.user);

    if (view === "queue") loadQueue();
    if (view === "analytics") loadSupervisorOversight();
  }

  /* ------------------------------------------------------------------ */
  /* Role Queue: Responder (Assigned) & Dispatcher (Command Queue)       */
  /* ------------------------------------------------------------------ */

  function loadQueue() {
    if (!ops.user || (ops.user.role !== "responder" && ops.user.role !== "dispatcher")) return;
    var isResp = ops.user.role === "responder";
    $("h-queue").textContent = isResp ? "Assigned Incidents" : "Command Queue";
    $("queue-subtitle").textContent = isResp
      ? "Verify scene conditions, report responder/unit arrival, and report roadway clearance."
      : "Review reports, coordinate responders & response units, and record official closure.";

    show($("queue-detail"), false);
    show($("queue-body"), true);
    showMsg($("queue-msg"), "loading", "Loading incidents…");

    var params = new URLSearchParams();
    var q = $("filter-q").value.trim();
    var st = $("filter-status").value;
    var sev = $("filter-severity").value;
    if (q) params.set("q", q);
    if (st) params.set("status", st);
    if (sev) params.set("severity", sev);
    var qs = params.toString() ? "?" + params.toString() : "";

    var calls = [apiFetch("/api/incidents" + qs)];
    if (!isResp) {
      calls.push(apiFetch("/api/units").catch(function () { return []; }));
      calls.push(loadRespondersDropdown());
    }

    Promise.all(calls)
      .then(function (res) {
        ops.incidents = res[0] || [];
        if (!isResp) ops.units = res[1] || [];
        showMsg($("queue-msg"), "loading", "");
        renderQueueKPIs(ops.incidents, isResp);
        if (!isResp) renderResourceStrip(ops.units);
        else show($("queue-resources"), false);
        renderQueueList(ops.incidents, function (id) { openIncidentDetail(id); });
      })
      .catch(function (err) { showMsg($("queue-msg"), "error", err.message || "Could not load incidents."); });
  }

  function renderQueueKPIs(list, isResp) {
    var host = $("queue-kpis");
    host.replaceChildren();
    var unverified = list.filter(function (i) { return !i.is_verified && i.status !== "cleared"; }).length;
    var active = list.filter(function (i) { return i.status === "dispatched" || i.status === "in_clearance"; }).length;
    var cleared = list.filter(function (i) { return i.status === "cleared"; }).length;
    var cards = isResp
      ? [[list.length, "Assigned to me"], [unverified, "Pending verification"], [active, "Active on scene"], [cleared, "Cleared"]]
      : [[list.length, "Total in queue"], [unverified, "Awaiting verification"], [active, "Dispatched / In clearance"], [cleared, "Closed"]];
    cards.forEach(function (pair) {
      host.appendChild(el("div", { className: "kpi-card" }, [
        el("div", { className: "kpi-val", text: String(pair[0]) }),
        el("div", { className: "kpi-lbl", text: pair[1] })
      ]));
    });
  }

  function renderResourceStrip(units) {
    var host = $("queue-resources");
    host.replaceChildren();
    if (!units || !units.length) { show(host, false); return; }
    show(host, true);
    host.appendChild(el("div", { className: "res-strip-title", text: "Demo Response Units (NHAI Demonstration Assets)" }));
    var row = el("div", { className: "unit-chips" });
    units.forEach(function (u) {
      var label = u.unit_code + " · " + fmtUnitType(u.unit_type) + " (" + fmtStatus(u.operational_status) + ")";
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
    var host = $("queue-list");
    host.replaceChildren();
    if (!list.length) {
      host.appendChild(el("p", { className: "note", text: "No incidents match the current filters." }));
      return;
    }
    list.forEach(function (inc) {
      var a = inc.latest_assessment;
      var sev = a ? a.predicted_severity_level : "?";
      var prio = a ? a.dispatch_priority : "—";
      var respName = inc.assigned_responder ? inc.assigned_responder.full_name : "Unassigned";

      var badges = [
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

      var card = el("button", { className: "q-card", attrs: { type: "button" } }, [
        el("div", { className: "q-card-main" }, [
          el("div", { className: "q-card-top" }, badges),
          el("div", { className: "q-loc", text: inc.location_label }),
          el("div", {
            className: "q-meta",
            text: "Channel: " + fmtStatus(inc.reporting_channel) + " · Responder: " + respName + " · Units: " + inc.active_unit_count
          })
        ])
      ]);
      card.addEventListener("click", function () { onSelect(inc.id); });
      host.appendChild(card);
    });
  }

  function openIncidentDetail(id) {
    show($("queue-body"), false);
    show($("queue-detail"), true);
    var host = $("detail-content");
    host.replaceChildren(el("p", { className: "note", text: "Loading incident…" }));

    var calls = [apiFetch("/api/incidents/" + id)];
    if (ops.user.role === "dispatcher") {
      calls.push(apiFetch("/api/units").catch(function () { return []; }));
      calls.push(loadRespondersDropdown());
    }

    Promise.all(calls)
      .then(function (res) {
        if (ops.user.role === "dispatcher") ops.units = res[1] || ops.units;
        if (ops.user.role === "responder") renderResponderDetail(res[0]);
        else renderDispatcherDetail(res[0]);
      })
      .catch(function (err) {
        host.replaceChildren(el("p", { className: "error", text: err.message || "Failed to load incident." }));
      });
  }

  function renderCommonIncidentHeader(host, inc) {
    var a = inc.latest_assessment;
    var badges = [
      el("span", { className: "status-pill", text: fmtStatus(inc.status), attrs: { "data-status": inc.status } }),
      a ? el("span", { className: "tier-badge", text: "Level " + a.predicted_severity_level + " · " + a.dispatch_priority, attrs: { "data-level": String(a.predicted_severity_level) } }) : null,
      el("span", { className: "badge-flag", text: inc.is_verified ? "Scene Verified" : "Unverified", attrs: { "data-kind": inc.is_verified ? "ok" : "warn" } })
    ];
    if (inc.is_escalated) badges.push(el("span", { className: "badge-flag", text: "Escalated", attrs: { "data-kind": "bad" } }));

    host.appendChild(el("div", { className: "q-card-top" }, badges));
    host.appendChild(el("h2", {
      text: inc.location_label,
      attrs: { style: "margin: 10px 0 4px; text-transform: none; letter-spacing: -0.01em; font-size: 1.25rem; color: var(--ink);" }
    }));
    host.appendChild(el("p", {
      className: "hint",
      text: "Channel: " + fmtStatus(inc.reporting_channel) + " · Occurred: " + inc.occurred_at + " · Coords: " + inc.latitude.toFixed(4) + ", " + inc.longitude.toFixed(4)
    }));

    var riskSummary = "—";
    if (inc.risk_analysis) {
      var ra = inc.risk_analysis;
      var fNames = (ra.active_factors || []).map(function (f) { return f.factor; });
      var sign = ra.severe_risk_shift_percent >= 0 ? "+" : "";
      riskSummary = "L3–4 prob " + ra.severe_probability_percent + "% (" + sign + ra.severe_risk_shift_percent + "% vs. baseline)" +
        (fNames.length ? " · Drivers: " + fNames.join(", ") : " · No elevated flags");
    }

    var sop = el("dl", { className: "sop" });
    [
      ["ML Impact Advisory", a ? (a.impact_tier + " (" + a.estimated_clearance_time + ") — " + a.recommended_action) : "—"],
      ["Risk Factor Analysis", riskSummary],
      ["Assigned Responder", inc.assigned_responder ? inc.assigned_responder.full_name : "Unassigned"],
      ["Scene Verification", inc.is_verified
        ? ("Vehicles: " + inc.vehicles_involved + " · Blockage: " + fmtStatus(inc.lane_blockage) + (inc.traffic_control_required ? " · Traffic control required" : "") + (inc.obstruction_summary ? " (" + inc.obstruction_summary + ")" : ""))
        : "Pending Field Responder verification"],
      ["Lifecycle Timestamps", "Registered: " + (inc.created_at || "—") + (inc.responder_arrived_at ? " · Responder arrived: " + inc.responder_arrived_at : "") + (inc.cleared_at ? " · Closed: " + inc.cleared_at : "")],
      ["Operational Notes", inc.notes || "None"]
    ].forEach(function (pair) {
      sop.appendChild(el("div", {}, [el("dt", { text: pair[0] }), el("dd", { text: pair[1] })]));
    });
    host.appendChild(sop);
  }

  function renderAuditTimeline(host, inc) {
    var logSec = el("div", { className: "detail-section" });
    logSec.appendChild(el("h3", { text: "Audit Trail" }));
    var logList = el("ul", { className: "timeline" });
    (inc.audit_logs || []).forEach(function (log) {
      var extra = log.is_override && log.previous_value ? (" [" + log.previous_value + " → " + log.new_value + "]") : "";
      logList.appendChild(el("li", { attrs: log.is_override ? { "data-override": "true" } : {} }, [
        el("div", { text: (log.is_override ? "OVERRIDE · " : "") + log.action + " — " + log.detail + extra }),
        el("div", { className: "timeline-meta", text: log.actor_name + " · " + log.created_at })
      ]));
    });
    logSec.appendChild(logList);
    host.appendChild(logSec);
  }

  /* ---- Field Responder Detail ---- */
  function renderResponderDetail(inc) {
    $("detail-ref").textContent = inc.reference_code;
    var host = $("detail-content");
    host.replaceChildren();
    renderCommonIncidentHeader(host, inc);

    if (inc.status !== "cleared") {
      // 1. Scene Verification Form
      var verSec = el("div", { className: "detail-section" });
      verSec.appendChild(el("h3", { text: "Scene Verification" }));
      var vehInput = el("input", { attrs: { type: "number", min: "0", max: "200", id: "ver-vehicles" } });
      vehInput.value = inc.vehicles_involved != null ? String(inc.vehicles_involved) : "1";

      var blkSel = el("select", { attrs: { id: "ver-blockage" } });
      [["none", "No lane blockage"], ["shoulder", "Shoulder blocked"], ["partial_lane", "Partial lane blocked"], ["full_carriageway", "Full carriageway blocked"]]
        .forEach(function (opt) { blkSel.appendChild(el("option", { text: opt[1], attrs: { value: opt[0] } })); });
      if (inc.lane_blockage && inc.lane_blockage !== "unverified") blkSel.value = inc.lane_blockage;

      var obsInput = el("input", { attrs: { type: "text", id: "ver-obstruction", placeholder: "e.g., Overturned truck in left lane" } });
      obsInput.value = inc.obstruction_summary || "";

      var tcChk = el("input", { attrs: { type: "checkbox", id: "ver-tc" } });
      tcChk.checked = !!inc.traffic_control_required;

      var verMsg = el("div", { className: "msg", attrs: { role: "status", hidden: "hidden" } });
      var verBtn = el("button", { className: "btn primary small", text: inc.is_verified ? "Update verification" : "Confirm scene verification", attrs: { type: "button" } });
      verBtn.addEventListener("click", function () {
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
          .then(function (updated) { renderResponderDetail(updated); })
          .catch(function (err) { showMsg(verMsg, "error", err.message); })
          .then(function () { verBtn.disabled = false; });
      });

      verSec.appendChild(el("div", { className: "grid-2" }, [
        el("div", { className: "field" }, [el("label", { text: "Vehicles involved", attrs: { "for": "ver-vehicles" } }), vehInput]),
        el("div", { className: "field" }, [el("label", { text: "Lane blockage", attrs: { "for": "ver-blockage" } }), blkSel])
      ]));
      verSec.appendChild(el("div", { className: "field" }, [el("label", { text: "Obstruction & traffic-control notes", attrs: { "for": "ver-obstruction" } }), obsInput]));
      verSec.appendChild(el("div", { className: "field" }, [el("label", { className: "mine-toggle" }, [tcChk, document.createTextNode(" Traffic control / diversion required")])]));
      verSec.appendChild(verBtn);
      verSec.appendChild(verMsg);
      host.appendChild(verSec);

      // 2. Arrival & Clearance Progress
      var progSec = el("div", { className: "detail-section" });
      progSec.appendChild(el("h3", { text: "Arrival & Clearance Progress" }));
      var progMsg = el("div", { className: "msg", attrs: { role: "status", hidden: "hidden" } });

      var notesEl = el("textarea", { attrs: { id: "resp-notes", placeholder: "Field progress notes…" } });
      notesEl.value = inc.notes || "";
      progSec.appendChild(el("div", { className: "field" }, [el("label", { text: "Field Notes", attrs: { "for": "resp-notes" } }), notesEl]));

      var actRow = el("div", { className: "actions row", attrs: { style: "margin-top: 10px;" } });
      if (!inc.responder_arrived_at) {
        var arrBtn = el("button", { className: "btn small", text: "Report Responder Arrival", attrs: { type: "button" } });
        arrBtn.addEventListener("click", function () {
          arrBtn.disabled = true;
          apiFetch("/api/incidents/" + inc.id + "/progress", {
            method: "POST",
            body: { report_responder_arrival: true, notes: notesEl.value }
          })
            .then(function (updated) { renderResponderDetail(updated); })
            .catch(function (err) { showMsg(progMsg, "error", err.message); arrBtn.disabled = false; });
        });
        actRow.appendChild(arrBtn);
      }

      if (!inc.roadway_cleared_reported) {
        var clrBtn = el("button", { className: "btn primary small", text: "Report Roadway Cleared", attrs: { type: "button" } });
        clrBtn.addEventListener("click", function () {
          clrBtn.disabled = true;
          apiFetch("/api/incidents/" + inc.id + "/progress", {
            method: "POST",
            body: { report_roadway_cleared: true, notes: notesEl.value }
          })
            .then(function (updated) { renderResponderDetail(updated); })
            .catch(function (err) { showMsg(progMsg, "error", err.message); clrBtn.disabled = false; });
        });
        actRow.appendChild(clrBtn);
      } else {
        progSec.appendChild(el("p", { className: "note", text: "Roadway clearance reported. Awaiting official Dispatcher closure." }));
      }

      var saveNoteBtn = el("button", { className: "btn small", text: "Save Progress Note", attrs: { type: "button" } });
      saveNoteBtn.addEventListener("click", function () {
        saveNoteBtn.disabled = true;
        apiFetch("/api/incidents/" + inc.id + "/progress", {
          method: "POST",
          body: { notes: notesEl.value }
        })
          .then(function (updated) { renderResponderDetail(updated); })
          .catch(function (err) { showMsg(progMsg, "error", err.message); saveNoteBtn.disabled = false; });
      });
      actRow.appendChild(saveNoteBtn);
      progSec.appendChild(actRow);

      // Per-unit arrival reporting (explicitly tied to unit_assignment_id)
      var activeUnits = (inc.unit_assignments || []).filter(function (ua) {
        return ua.assignment_status === "assigned" || ua.assignment_status === "dispatched" || ua.assignment_status === "arrived";
      });
      if (activeUnits.length) {
        progSec.appendChild(el("p", { className: "hint", text: "Assigned response units (report individual unit arrival):" }));
        var uList = el("ul", { className: "timeline", attrs: { style: "margin-top: 8px;" } });
        activeUnits.forEach(function (ua) {
          var item = el("li", { className: "unit-row" });
          item.appendChild(el("div", {}, [
            el("div", { text: ua.unit_code + " · " + fmtUnitType(ua.unit_type) + " (" + fmtStatus(ua.assignment_status) + ")" }),
            el("div", { className: "timeline-meta", text: ua.arrived_at ? ("Arrived: " + ua.arrived_at) : "En route / assigned" })
          ]));
          if (ua.assignment_status === "assigned" || ua.assignment_status === "dispatched") {
            var uArrBtn = el("button", { className: "btn small", text: "Mark Unit Arrived", attrs: { type: "button" } });
            uArrBtn.addEventListener("click", function () {
              uArrBtn.disabled = true;
              apiFetch("/api/incidents/" + inc.id + "/progress", {
                method: "POST",
                body: { arrived_unit_assignment_id: ua.id }
              })
                .then(function (updated) { renderResponderDetail(updated); })
                .catch(function (err) { showMsg(progMsg, "error", err.message); uArrBtn.disabled = false; });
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
    var host = $("detail-content");
    host.replaceChildren();
    renderCommonIncidentHeader(host, inc);

    var dispMsg = el("div", { className: "msg", attrs: { role: "status", hidden: "hidden" } });

    if (inc.status !== "cleared") {
      // 1. Assign Responder + Re-run ML + Close
      var coordSec = el("div", { className: "detail-section" });
      coordSec.appendChild(el("h3", { text: "Responder Assignment & Incident Closure" }));

      var respSel = el("select", { attrs: { id: "disp-resp-sel" } });
      respSel.appendChild(el("option", { text: "Unassigned", attrs: { value: "" } }));
      ops.responders.forEach(function (r) {
        respSel.appendChild(el("option", { text: r.full_name, attrs: { value: String(r.id) } }));
      });
      respSel.value = inc.assigned_responder ? String(inc.assigned_responder.id) : "";

      var notesEl = el("textarea", { attrs: { id: "disp-notes", placeholder: "Command centre coordination notes…" } });
      notesEl.value = inc.notes || "";

      var saveBtn = el("button", { className: "btn primary small", text: "Save coordination", attrs: { type: "button" } });
      saveBtn.addEventListener("click", function () {
        saveBtn.disabled = true;
        var body = { notes: notesEl.value };
        if (respSel.value) body.assigned_responder_id = parseInt(respSel.value, 10);
        else body.clear_responder = true;
        apiFetch("/api/incidents/" + inc.id, { method: "PATCH", body: body })
          .then(function (updated) { renderDispatcherDetail(updated); })
          .catch(function (err) { showMsg(dispMsg, "error", err.message); saveBtn.disabled = false; });
      });

      var reassessBtn = el("button", { className: "btn small", text: "Re-run ML Advisory", attrs: { type: "button" } });
      reassessBtn.addEventListener("click", function () {
        reassessBtn.disabled = true;
        apiFetch("/api/incidents/" + inc.id, { method: "PATCH", body: { reassess: true } })
          .then(function (updated) { renderDispatcherDetail(updated); })
          .catch(function (err) { showMsg(dispMsg, "error", err.message); reassessBtn.disabled = false; });
      });

      var closeBtn = el("button", { className: "btn small", text: "Close Incident (Cleared)", attrs: { type: "button" } });
      closeBtn.addEventListener("click", function () {
        closeBtn.disabled = true;
        apiFetch("/api/incidents/" + inc.id, { method: "PATCH", body: { status: "cleared" } })
          .then(function (updated) { renderDispatcherDetail(updated); })
          .catch(function (err) { showMsg(dispMsg, "error", err.message); closeBtn.disabled = false; });
      });

      coordSec.appendChild(el("div", { className: "field" }, [el("label", { text: "Assigned Field Responder", attrs: { "for": "disp-resp-sel" } }), respSel]));
      coordSec.appendChild(el("div", { className: "field" }, [el("label", { text: "Operational Notes", attrs: { "for": "disp-notes" } }), notesEl]));
      coordSec.appendChild(el("div", { className: "actions row", attrs: { style: "margin-top: 10px;" } }, [saveBtn, reassessBtn, closeBtn]));
      host.appendChild(coordSec);

      // 2. Physical Response Units Assignment & Lifecycle
      var unitSec = el("div", { className: "detail-section" });
      unitSec.appendChild(el("h3", { text: "Physical Response Units (Dispatcher Judgment)" }));

      var standbyUnits = (ops.units || []).filter(function (u) { return u.operational_status === "standby"; });
      if (standbyUnits.length) {
        var checkWrap = el("div", { className: "unit-check-grid" });
        var selectedIds = {};
        standbyUnits.forEach(function (u) {
          var cb = el("input", { attrs: { type: "checkbox", value: String(u.id) } });
          cb.addEventListener("change", function () {
            if (cb.checked) selectedIds[u.id] = true;
            else delete selectedIds[u.id];
          });
          checkWrap.appendChild(el("label", { className: "unit-check" }, [
            cb,
            document.createTextNode(" " + u.unit_code + " (" + fmtUnitType(u.unit_type) + " · " + u.corridor_zone + ")")
          ]));
        });
        unitSec.appendChild(checkWrap);

        var assignBtn = el("button", { className: "btn primary small", text: "Assign & Dispatch Selected Units", attrs: { type: "button", style: "margin-top: 10px;" } });
        assignBtn.addEventListener("click", function () {
          var ids = Object.keys(selectedIds).map(function (k) { return parseInt(k, 10); });
          if (!ids.length) { showMsg(dispMsg, "error", "Select at least one standby response unit."); return; }
          assignBtn.disabled = true;
          apiFetch("/api/incidents/" + inc.id + "/units", {
            method: "POST",
            body: { unit_ids: ids, dispatch_immediately: true }
          })
            .then(function (updated) {
              return apiFetch("/api/units").then(function (u) { ops.units = u; renderDispatcherDetail(updated); });
            })
            .catch(function (err) { showMsg(dispMsg, "error", err.message); assignBtn.disabled = false; });
        });
        unitSec.appendChild(assignBtn);
      } else {
        unitSec.appendChild(el("p", { className: "note", text: "No standby units currently available." }));
      }

      if (inc.unit_assignments && inc.unit_assignments.length) {
        var aList = el("ul", { className: "timeline", attrs: { style: "margin-top: 12px;" } });
        inc.unit_assignments.forEach(function (ua) {
          var row = el("li", { className: "unit-row" });
          row.appendChild(el("div", {}, [
            el("div", { text: ua.unit_code + " · " + fmtUnitType(ua.unit_type) + " — " + fmtStatus(ua.assignment_status) }),
            el("div", {
              className: "timeline-meta",
              text: "Assigned: " + (ua.assigned_at || "—") + (ua.dispatched_at ? " · Dispatched: " + ua.dispatched_at : "") + (ua.arrived_at ? " · Arrived: " + ua.arrived_at : "") + (ua.released_at ? " · Released: " + ua.released_at : "")
            })
          ]));
          var btns = el("div", { className: "user-row-controls" });
          if (ua.assignment_status === "assigned") {
            var dBtn = el("button", { className: "btn small", text: "Dispatch", attrs: { type: "button" } });
            dBtn.addEventListener("click", function () {
              dBtn.disabled = true;
              apiFetch("/api/unit-assignments/" + ua.id, { method: "PATCH", body: { action: "dispatch" } })
                .then(function (updated) {
                  return apiFetch("/api/units").then(function (u) { ops.units = u; renderDispatcherDetail(updated); });
                })
                .catch(function (err) { showMsg(dispMsg, "error", err.message); dBtn.disabled = false; });
            });
            btns.appendChild(dBtn);
          }
          if (ua.assignment_status === "assigned" || ua.assignment_status === "dispatched" || ua.assignment_status === "arrived") {
            var rBtn = el("button", { className: "btn small", text: "Release", attrs: { type: "button" } });
            rBtn.addEventListener("click", function () {
              rBtn.disabled = true;
              apiFetch("/api/unit-assignments/" + ua.id, { method: "PATCH", body: { action: "release" } })
                .then(function (updated) {
                  return apiFetch("/api/units").then(function (u) { ops.units = u; renderDispatcherDetail(updated); });
                })
                .catch(function (err) { showMsg(dispMsg, "error", err.message); rBtn.disabled = false; });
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
    if (!ops.user || ops.user.role !== "supervisor") return;
    show($("analytics-detail"), false);
    show($("analytics-content"), true);
    showMsg($("analytics-msg"), "loading", "Loading oversight data…");

    var incPath = "/api/incidents";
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
      .then(function (res) {
        showMsg($("analytics-msg"), "loading", "");
        ops.units = res[2] || [];
        var incidents = res[1] || [];
        if (ops.supFilter === "active") incidents = incidents.filter(function (i) { return i.status !== "cleared"; });
        renderSupervisorOversight(res[0], incidents, ops.units, res[3] || [], res[4] || []);
      })
      .catch(function (err) { showMsg($("analytics-msg"), "error", err.message || "Could not load oversight data."); });
  }

  function renderSupervisorOversight(summary, incidents, units, users, auditLogs) {
    var host = $("analytics-content");
    host.replaceChildren();

    // 1. Oversight KPIs
    var deployedUnits = units.filter(function (u) { return u.operational_status !== "standby" && u.operational_status !== "out_of_service"; }).length;
    var kpis = el("div", { className: "kpi-grid" });
    [
      [summary.active_incidents, "Active incidents"],
      [summary.delayed_incidents, "Delayed responses"],
      [summary.escalated_incidents, "Escalated cases"],
      [deployedUnits + " / " + summary.unit_utilization.total_units, "Units deployed"]
    ].forEach(function (pair) {
      kpis.appendChild(el("div", { className: "kpi-card" }, [
        el("div", { className: "kpi-val", text: String(pair[0]) }),
        el("div", { className: "kpi-lbl", text: pair[1] })
      ]));
    });
    host.appendChild(kpis);

    // 2. Incident Oversight Queue + Filters
    host.appendChild(el("h2", { text: "Incident Monitoring & Escalations" }));
    var pills = el("div", { className: "sup-pills" });
    [["all", "All"], ["active", "Active"], ["delayed", "Delayed"], ["escalated", "Escalated"], ["cleared", "Closed"]].forEach(function (p) {
      var b = el("button", {
        className: "btn small",
        text: p[1],
        attrs: { type: "button", "aria-pressed": ops.supFilter === p[0] ? "true" : "false" }
      });
      b.addEventListener("click", function () { ops.supFilter = p[0]; loadSupervisorOversight(); });
      pills.appendChild(b);
    });
    host.appendChild(pills);

    var listHost = el("div", { className: "queue-list", attrs: { style: "margin-top: 12px;" } });
    if (!incidents.length) {
      listHost.appendChild(el("p", { className: "note", text: "No incidents in this category." }));
    } else {
      incidents.forEach(function (inc) {
        var a = inc.latest_assessment;
        var sev = a ? a.predicted_severity_level : "?";
        var badges = [
          el("span", { className: "ref-code", text: inc.reference_code }),
          el("span", { className: "status-pill", text: fmtStatus(inc.status), attrs: { "data-status": inc.status } }),
          el("span", { className: "tier-badge", text: "L" + sev, attrs: { "data-level": String(sev) } })
        ];
        if (inc.is_delayed) badges.push(el("span", { className: "badge-flag", text: "Delayed", attrs: { "data-kind": "bad" } }));
        if (inc.is_escalated) badges.push(el("span", { className: "badge-flag", text: "Escalated", attrs: { "data-kind": "bad" } }));

        var c = el("button", { className: "q-card", attrs: { type: "button" } }, [
          el("div", { className: "q-card-main" }, [
            el("div", { className: "q-card-top" }, badges),
            el("div", { className: "q-loc", text: inc.location_label }),
            el("div", { className: "q-meta", text: "Dispatcher: " + (inc.assigned_to ? inc.assigned_to.full_name : "—") + " · Responder: " + (inc.assigned_responder ? inc.assigned_responder.full_name : "Unassigned") + " · Active units: " + inc.active_unit_count })
          ])
        ]);
        c.addEventListener("click", function () { openSupervisorIncident(inc.id); });
        listHost.appendChild(c);
      });
    }
    host.appendChild(listHost);

    // 3. Unit Utilization & Dispatcher Workload
    host.appendChild(el("h2", { text: "Resource Utilization & Dispatcher Workload" }));
    var twoCol = el("div", { className: "grid-2" });

    var utilCard = el("div", { className: "chosen" });
    utilCard.appendChild(el("div", { className: "chosen-label", text: "Response Units by Type (Demo)" }));
    var byType = summary.unit_utilization.by_type || {};
    Object.keys(byType).forEach(function (t) {
      var stats = byType[t];
      utilCard.appendChild(el("div", {
        className: "q-meta",
        text: fmtUnitType(t) + ": " + stats.standby + " standby · " + stats.deployed + " deployed · " + stats.out_of_service + " out of service"
      }));
    });
    twoCol.appendChild(utilCard);

    var wlCard = el("div", { className: "chosen" });
    wlCard.appendChild(el("div", { className: "chosen-label", text: "Dispatcher Workload" }));
    (summary.dispatcher_workload || []).forEach(function (d) {
      wlCard.appendChild(el("div", {
        className: "q-meta",
        text: d.full_name + ": " + d.active_incidents + " active (" + d.total_incidents + " total)"
      }));
    });
    twoCol.appendChild(wlCard);
    host.appendChild(twoCol);

    if (summary.risk_trends) {
      var rt = summary.risk_trends;
      var rtCard = el("div", { className: "chosen", attrs: { style: "margin-top: 12px;" } });
      rtCard.appendChild(el("div", { className: "chosen-label", text: "Historical Risk Factor Trends (Level 3–4 Incidents: " + rt.high_severity_total + ")" }));
      rtCard.appendChild(el("div", {
        className: "q-meta",
        text: "Junctions: " + rt.junction_count + " · Nighttime: " + rt.nighttime_count +
          " · Adverse weather: " + rt.adverse_weather_count + " · Low visibility (<5 mi): " + rt.low_visibility_count +
          " · Partial/full lane blockage: " + rt.lane_blockage_count
      }));
      host.appendChild(rtCard);
    }

    // 4. Unit Service Availability Control
    host.appendChild(el("h2", { text: "Demo Response Unit Service Control" }));
    var uGrid = el("div", { className: "user-list" });
    units.forEach(function (u) {
      var row = el("div", { className: "user-row" }, [
        el("div", {}, [
          el("div", { className: "q-loc", text: u.unit_code + " · " + fmtUnitType(u.unit_type) }),
          el("div", { className: "q-meta", text: u.corridor_zone + " · Status: " + fmtStatus(u.operational_status) + (u.active_incident_ref ? " (" + u.active_incident_ref + ")" : "") })
        ])
      ]);
      if (u.operational_status === "standby" || u.operational_status === "out_of_service") {
        var nextSt = u.operational_status === "standby" ? "out_of_service" : "standby";
        var tog = el("button", {
          className: "btn small",
          text: u.operational_status === "standby" ? "Mark Out of Service" : "Return to Standby",
          attrs: { type: "button" }
        });
        tog.addEventListener("click", function () {
          apiFetch("/api/units/" + u.id, { method: "PATCH", body: { operational_status: nextSt } })
            .then(function () { loadSupervisorOversight(); })
            .catch(function (err) { showMsg($("analytics-msg"), "error", err.message); });
        });
        row.appendChild(tog);
      }
      uGrid.appendChild(row);
    });
    host.appendChild(uGrid);

    // 5. Stakeholder User Account Governance (Deactivation, no physical deletion)
    host.appendChild(el("h2", { text: "Stakeholder Access & Deactivation" }));
    var usrList = el("div", { className: "user-list" });
    users.forEach(function (u) {
      var roleSel = el("select", { attrs: { "aria-label": "Role for " + u.full_name } });
      ["responder", "dispatcher", "supervisor"].forEach(function (r) {
        roleSel.appendChild(el("option", { text: r, attrs: { value: r } }));
      });
      roleSel.value = u.role;
      roleSel.addEventListener("change", function () {
        apiFetch("/api/users/" + u.id, { method: "PATCH", body: { role: roleSel.value } })
          .then(function () { loadSupervisorOversight(); })
          .catch(function (err) { showMsg($("analytics-msg"), "error", err.message); });
      });

      var actBtn = el("button", {
        className: "btn small",
        text: u.is_active ? "Deactivate" : "Reactivate",
        attrs: { type: "button" }
      });
      actBtn.addEventListener("click", function () {
        apiFetch("/api/users/" + u.id, { method: "PATCH", body: { is_active: !u.is_active } })
          .then(function () { loadSupervisorOversight(); })
          .catch(function (err) { showMsg($("analytics-msg"), "error", err.message); });
      });

      usrList.appendChild(el("div", { className: "user-row" }, [
        el("div", {}, [
          el("div", { className: "q-loc", text: u.full_name + (u.is_active ? "" : " (Deactivated)") }),
          el("div", { className: "q-meta", text: u.email })
        ]),
        el("div", { className: "user-row-controls" }, [roleSel, actBtn])
      ]));
    });
    host.appendChild(usrList);

    // 6. System Audit & Override Log
    host.appendChild(el("h2", { text: "Operational & Override Audit Feed" }));
    var ovChk = el("input", { attrs: { type: "checkbox" } });
    ovChk.checked = ops.auditOverridesOnly;
    ovChk.addEventListener("change", function () {
      ops.auditOverridesOnly = ovChk.checked;
      loadSupervisorOversight();
    });
    host.appendChild(el("label", { className: "mine-toggle", attrs: { style: "margin-bottom: 10px;" } }, [
      ovChk, document.createTextNode(" Show Supervisor overrides only")
    ]));

    var feed = el("ul", { className: "timeline" });
    auditLogs.forEach(function (log) {
      feed.appendChild(el("li", { attrs: log.is_override ? { "data-override": "true" } : {} }, [
        el("div", { text: (log.incident_ref || ("#" + log.incident_id)) + " · " + log.action + " — " + log.detail }),
        el("div", { className: "timeline-meta", text: log.actor_name + " · " + log.created_at })
      ]));
    });
    host.appendChild(feed);
  }

  function openSupervisorIncident(id) {
    show($("analytics-content"), false);
    show($("analytics-detail"), true);
    var host = $("sup-detail-content");
    host.replaceChildren(el("p", { className: "note", text: "Loading incident…" }));
    Promise.all([
      apiFetch("/api/incidents/" + id),
      apiFetch("/api/units")
    ])
      .then(function (res) {
        ops.units = res[1] || [];
        renderSupervisorIncidentDetail(res[0]);
      })
      .catch(function (err) { host.replaceChildren(el("p", { className: "error", text: err.message })); });
  }

  function renderSupervisorIncidentDetail(inc) {
    $("sup-detail-ref").textContent = inc.reference_code;
    var host = $("sup-detail-content");
    host.replaceChildren();
    renderCommonIncidentHeader(host, inc);

    // Explicit Supervisor Emergency Override Panel (Strictly bounded actions)
    var ovSec = el("div", { className: "detail-section override-box" });
    ovSec.appendChild(el("h3", { text: "Supervisor Emergency Override (Audited)" }));

    var actSel = el("select", { attrs: { id: "ov-action" } });
    [
      ["set_escalation", "Escalation / De-escalation"],
      ["reassign_responder", "Reassign Field Responder"],
      ["reassign_unit", "Reassign Response Unit (Atomic)"],
      ["correct_status", "Correct Incident Status"]
    ].forEach(function (opt) { actSel.appendChild(el("option", { text: opt[1], attrs: { value: opt[0] } })); });

    var dynBox = el("div", { attrs: { style: "margin-top: 10px;" } });
    var reasonEl = el("textarea", { attrs: { id: "ov-reason", placeholder: "Mandatory reason for override (min 5 characters)…" } });
    var ovMsg = el("div", { className: "msg", attrs: { role: "status", hidden: "hidden" } });

    var activeAssignments = (inc.unit_assignments || []).filter(function (ua) {
      return ua.assignment_status === "assigned" || ua.assignment_status === "dispatched" || ua.assignment_status === "arrived";
    });
    var standbyUnits = (ops.units || []).filter(function (u) { return u.operational_status === "standby"; });

    function renderDynFields() {
      dynBox.replaceChildren();
      var act = actSel.value;
      if (act === "set_escalation") {
        var escSel = el("select", { attrs: { id: "ov-esc" } });
        escSel.appendChild(el("option", { text: "Escalate incident", attrs: { value: "true" } }));
        escSel.appendChild(el("option", { text: "Clear escalation", attrs: { value: "false" } }));
        escSel.value = inc.is_escalated ? "false" : "true";
        dynBox.appendChild(el("div", { className: "field" }, [el("label", { text: "Escalation state", attrs: { "for": "ov-esc" } }), escSel]));
      } else if (act === "reassign_responder") {
        var rSel = el("select", { attrs: { id: "ov-resp" } });
        ops.responders.forEach(function (r) { rSel.appendChild(el("option", { text: r.full_name, attrs: { value: String(r.id) } })); });
        dynBox.appendChild(el("div", { className: "field" }, [el("label", { text: "New Field Responder", attrs: { "for": "ov-resp" } }), rSel]));
      } else if (act === "reassign_unit") {
        var oldSel = el("select", { attrs: { id: "ov-old-ua" } });
        activeAssignments.forEach(function (ua) {
          oldSel.appendChild(el("option", { text: ua.unit_code + " (" + fmtStatus(ua.assignment_status) + ")", attrs: { value: String(ua.id) } }));
        });
        var newSel = el("select", { attrs: { id: "ov-new-unit" } });
        standbyUnits.forEach(function (u) {
          newSel.appendChild(el("option", { text: u.unit_code + " · " + fmtUnitType(u.unit_type), attrs: { value: String(u.id) } }));
        });
        if (!activeAssignments.length || !standbyUnits.length) {
          dynBox.appendChild(el("p", { className: "note", text: "Requires at least one active assignment on this incident and one standby unit." }));
        } else {
          dynBox.appendChild(el("div", { className: "grid-2" }, [
            el("div", { className: "field" }, [el("label", { text: "Active unit to replace", attrs: { "for": "ov-old-ua" } }), oldSel]),
            el("div", { className: "field" }, [el("label", { text: "Replacement standby unit", attrs: { "for": "ov-new-unit" } }), newSel])
          ]));
        }
      } else if (act === "correct_status") {
        var stSel = el("select", { attrs: { id: "ov-status" } });
        ["open", "dispatched", "in_clearance", "cleared"].forEach(function (s) {
          stSel.appendChild(el("option", { text: fmtStatus(s), attrs: { value: s } }));
        });
        stSel.value = inc.status;
        var relChk = el("input", { attrs: { type: "checkbox", id: "ov-release" } });
        dynBox.appendChild(el("div", { className: "field" }, [el("label", { text: "Corrected status", attrs: { "for": "ov-status" } }), stSel]));
        if (activeAssignments.length) {
          dynBox.appendChild(el("label", { className: "mine-toggle", attrs: { style: "margin-bottom: 10px;" } }, [
            relChk, document.createTextNode(" Explicitly release " + activeAssignments.length + " active unit(s) if closing to cleared")
          ]));
        }
      }
    }

    actSel.addEventListener("change", renderDynFields);
    renderDynFields();

    var applyBtn = el("button", { className: "btn primary small", text: "Apply Override", attrs: { type: "button" } });
    applyBtn.addEventListener("click", function () {
      var act = actSel.value;
      var body = { action: act, reason: reasonEl.value.trim() };
      if (body.reason.length < 5) { showMsg(ovMsg, "error", "Enter a reason (at least 5 characters)."); return; }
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
        .then(function (updated) {
          return apiFetch("/api/units").then(function (u) { ops.units = u; renderSupervisorIncidentDetail(updated); });
        })
        .catch(function (err) { showMsg(ovMsg, "error", err.message); applyBtn.disabled = false; });
    });

    ovSec.appendChild(el("div", { className: "field" }, [el("label", { text: "Override action", attrs: { "for": "ov-action" } }), actSel]));
    ovSec.appendChild(dynBox);
    ovSec.appendChild(el("div", { className: "field" }, [el("label", { text: "Override Reason (Required)", attrs: { "for": "ov-reason" } }), reasonEl]));
    ovSec.appendChild(applyBtn);
    ovSec.appendChild(ovMsg);
    host.appendChild(ovSec);

    renderAuditTimeline(host, inc);
  }

  /* ------------------------------------------------------------------ */
  /* Public Bridge for app.js                                            */
  /* ------------------------------------------------------------------ */

  window.WorkspaceOps = {
    isAuthenticated: function () { return !!ops.user; },
    onEnterReview: syncDispatchMetaVisibility,
    submitAssessment: function (payload, context) {
      if (!ops.user || ops.user.role !== "dispatcher") {
        return apiFetch("/predict", { method: "POST", body: payload }).then(function (data) {
          return { persisted: false, prediction: data, incident: null };
        });
      }
      var body = Object.assign({}, payload, {
        location_label: context.location_label,
        latitude: context.latitude,
        longitude: context.longitude,
        occurred_at: context.occurred_at,
        reporting_channel: context.reporting_channel || "caller",
        assigned_responder_id: context.assigned_responder_id || null,
        telemetry_provenance: context.telemetry_provenance || {},
        notes: ""
      });
      return apiFetch("/api/incidents", { method: "POST", body: body }).then(function (inc) {
        return { persisted: true, prediction: inc.latest_assessment, incident: inc };
      });
    },
    openAuthModal: openAuthModal,
    openIncidentDetail: function (id) { switchView("queue"); openIncidentDetail(id); },
    switchView: switchView
  };

  /* ------------------------------------------------------------------ */
  /* Wiring                                                              */
  /* ------------------------------------------------------------------ */

  function init() {
    $("tab-assess").addEventListener("click", function () { switchView("assess"); });
    $("tab-queue").addEventListener("click", function () { switchView("queue"); });
    $("tab-analytics").addEventListener("click", function () { switchView("analytics"); });

    $("open-auth-btn").addEventListener("click", function () { openAuthModal("login"); });
    $("close-auth-btn").addEventListener("click", closeAuthModal);
    $("auth-modal").addEventListener("click", function (ev) {
      if (ev.target === $("auth-modal")) closeAuthModal();
    });
    document.addEventListener("keydown", onModalKeydown);
    $("signout-btn").addEventListener("click", signOut);
    $("auth-tab-login").addEventListener("click", function () { switchAuthTab("login"); });
    $("auth-tab-register").addEventListener("click", function () { switchAuthTab("register"); });
    $("login-form").addEventListener("submit", handleLogin);
    $("register-form").addEventListener("submit", handleRegister);

    document.querySelectorAll(".demo-fill").forEach(function (btn) {
      btn.addEventListener("click", function () {
        $("login-email").value = btn.dataset.email;
        $("login-password").value = "TocDemo@2026";
      });
    });

    $("queue-refresh-btn").addEventListener("click", loadQueue);
    $("filter-q").addEventListener("input", loadQueue);
    $("filter-status").addEventListener("change", loadQueue);
    $("filter-severity").addEventListener("change", loadQueue);
    $("detail-back-btn").addEventListener("click", loadQueue);

    $("sup-refresh-btn").addEventListener("click", loadSupervisorOversight);
    $("sup-detail-back-btn").addEventListener("click", loadSupervisorOversight);

    restoreSession();
  }

  init();
})();
