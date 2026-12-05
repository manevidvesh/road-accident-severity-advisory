/*
 * Incident severity advisory — vanilla JS, no dependencies.
 *
 * Flow:  Incident (location + date/time)  ->  Review (road features + conditions)  ->  Result
 *
 * Backend (FastAPI):
 *   POST /auto-populate  { latitude, longitude, timestamp }   -> environmental values + provenance
 *   POST /predict        { month, hour, temperature, ... }    -> severity + probabilities + SOP text
 *   GET  /health         (used once, to wake a sleeping host)
 *
 * Rules:
 *   - Never show a value the backend did not provide. Missing values stay missing.
 *   - Every environmental value carries a status: retrieved | imputed | unavailable | edited.
 *   - All text from the network is written with textContent (never innerHTML).
 */
(function () {
  "use strict";

  /* ------------------------------------------------------------------ */
  /* Config                                                              */
  /* ------------------------------------------------------------------ */

  function resolveApiBase() {
    let base = (window.APP_CONFIG && window.APP_CONFIG.apiBase) || "";
    // Allow ?api=http://127.0.0.1:8000 for local development only.
    const override = new URLSearchParams(window.location.search).get("api");
    if (override) {
      try {
        const u = new URL(override);
        if (u.hostname === "localhost" || u.hostname === "127.0.0.1") base = u.origin;
      } catch (e) { /* ignore a malformed override */ }
    }
    return base.replace(/\/+$/, "");
  }

  const API_BASE = resolveApiBase();
  const SLOW_HINT_MS = 6000;       // show the "server may be waking up" hint after this
  const REQUEST_TIMEOUT_MS = 80000; // free hosts can take ~1 minute to wake
  const GEOCODE_MIN_GAP_MS = 1100;  // Nominatim usage policy: at most 1 request per second

  // Backend validation ranges (from the IncidentReport model in main.py).
  const ENV_FIELDS = [
    { key: "temperature",   label: "Temperature",   unit: "°F",  min: -80, max: 140, step: "0.1",
      fmt: v => round(v, 1) + " °F (" + round((v - 32) * 5 / 9, 1) + " °C)" },
    { key: "humidity",      label: "Humidity",      unit: "%",   min: 1,   max: 100, step: "1",
      fmt: v => round(v, 0) + " %" },
    { key: "visibility",    label: "Visibility",    unit: "mi",  min: 0,   max: 50,  step: "0.1",
      fmt: v => round(v, 1) + " mi (" + round(v * 1.60934, 1) + " km)" },
    { key: "wind_speed",    label: "Wind speed",    unit: "mph", min: 0,   max: 150, step: "0.1",
      fmt: v => round(v, 1) + " mph (" + round(v * 1.60934, 1) + " km/h)" },
    { key: "precipitation", label: "Precipitation", unit: "in",  min: 0,   max: 15,  step: "0.01",
      fmt: v => round(v, 2) + " in (" + round(v * 25.4, 1) + " mm)" }
  ];
  const CATEGORICAL = [
    { key: "weather_condition", label: "Weather" },
    { key: "sunrise_sunset",    label: "Day / Night" }
  ];
  const SOLAR_OPTIONS = ["Day", "Night", "Unknown"];
  const KNOWN_WEATHER = (window.MODEL_WEATHER_CONDITIONS || []).concat(["Unknown"]);

  function isKnownWeather(val) {
    for (const item of KNOWN_WEATHER) {
      if (item === val) return true;
    }
    return false;
  }

  const STATUS_TEXT = {
    retrieved:   "Retrieved",
    imputed:     "Imputed",
    unavailable: "Unavailable",
    edited:      "Edited"
  };

  /* ------------------------------------------------------------------ */
  /* State                                                               */
  /* ------------------------------------------------------------------ */

  let state = freshState();

  function freshState() {
    return {
      loc: null,            // { lat, lon, label, source }
      date: "", time: "",
      env: null,            // key -> { value, status, source, original, invalid }
      meta: null,           // { timezone, messages, overall }
      retrievedKey: null,   // lat|lon|date|time of the data in `env`
      road: { crossing: null, junction: null, traffic_signal: null },
      result: null,
      retrieving: false,
      running: false,
      lastGeocodeAt: 0,
      searching: false
    };
  }

  /* ------------------------------------------------------------------ */
  /* Small helpers                                                       */
  /* ------------------------------------------------------------------ */

  function $(id) { return document.getElementById(id); }
  function round(n, d) { const f = Math.pow(10, d); return Math.round(n * f) / f; }
  function isNum(v) { return typeof v === "number" && isFinite(v); }
  function show(el, on) { el.hidden = !on; }
  function clearChildren(node) { node.textContent = ""; }
  function pad2(n) { return n < 10 ? "0" + n : String(n); }
  function copyObj(src) {
    const out = {};
    if (src) {
      for (const k in src) out[k] = src[k];
    }
    return out;
  }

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

  function setMessage(node, kind, parts) {
    // parts: array of strings, or DOM nodes; each string becomes its own paragraph
    clearChildren(node);
    node.dataset.kind = kind;
    (parts || []).forEach(p => {
      if (typeof p === "string") node.appendChild(el("p", { text: p }));
      else node.appendChild(p);
    });
    show(node, parts && parts.length > 0);
  }

  function clearMessage(node) { clearChildren(node); show(node, false); }

  function setError(inputEl, errEl, text) {
    if (text) {
      errEl.textContent = text; show(errEl, true);
      if (inputEl) inputEl.setAttribute("aria-invalid", "true");
    } else {
      errEl.textContent = ""; show(errEl, false);
      if (inputEl) inputEl.removeAttribute("aria-invalid");
    }
  }

  function linkButton(text, onClick) {
    const b = el("button", { className: "link", text: text, attrs: { type: "button" } });
    b.addEventListener("click", onClick);
    return b;
  }

  function fmtCoord(n) { return n.toFixed(4); }

  /* ------------------------------------------------------------------ */
  /* Network layer                                                       */
  /* ------------------------------------------------------------------ */

  function makeApiError(kind, message, status, detail) {
    const err = new Error(message || "");
    err.isApiError = true;  // network | timeout | http | invalid
    err.kind = kind;
    err.status = status || 0;
    err.detail = detail;
    return err;
  }

  function api(path, options, timeoutMs) {
    options = options || {};
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs || REQUEST_TIMEOUT_MS);
    const init = { method: options.method || "GET", signal: ctrl.signal };
    if (options.body !== undefined) {
      init.headers = { "Content-Type": "application/json" };
      init.body = JSON.stringify(options.body);
    }
    return fetch(API_BASE + path, init).then(res => {
      return res.text().then(text => {
        let data = null;
        let parsed = true;
        try { data = text ? JSON.parse(text) : null; } catch (e) { parsed = false; }
        if (!res.ok) throw makeApiError("http", "", res.status, parsed && data ? data.detail : null);
        if (!parsed || data === null || typeof data !== "object") throw makeApiError("invalid", "Response was not valid JSON.");
        return data;
      });
    }, err => {
      throw makeApiError(err && err.name === "AbortError" ? "timeout" : "network");
    }).then(data => { clearTimeout(timer); return data; },
            err => { clearTimeout(timer); throw err; });
  }

  function describeError(err, what) {
    if (!err || !err.isApiError) return "Unexpected error. Please try again.";
    if (err.kind === "network") {
      return "Can’t reach the server. If idle, it may take up to a minute to wake up. Please retry.";
    }
    if (err.kind === "timeout") {
      return "Server took too long to respond. Try again shortly.";
    }
    if (err.kind === "invalid") {
      return "Unrecognized server response. Please try again.";
    }
    if (err.kind === "http") {
      if (err.status === 422 && Array.isArray(err.detail)) {
        const bits = err.detail.map(d => {
          const loc = Array.isArray(d.loc) ? d.loc[d.loc.length - 1] : "input";
          return String(loc).replace(/_/g, " ") + ": " + (d.msg || "invalid");
        });
        return "Rejected " + what + " (" + bits.join("; ") + ").";
      }
      if (err.status === 422 && typeof err.detail === "string") return "Rejected " + what + ": " + err.detail;
      return "Server error (" + err.status + "). Try again shortly.";
    }
    return "Something went wrong. Please try again.";
  }

  /* ------------------------------------------------------------------ */
  /* Navigation                                                          */
  /* ------------------------------------------------------------------ */

  const PANELS = { incident: "panel-incident", review: "panel-review", result: "panel-result" };
  const HEADINGS = { incident: "h-incident", review: "h-review", result: "h-result" };

  function go(step) {
    for (const k in PANELS) {
      show($(PANELS[k]), k === step);
      const li = $("step-" + k);
      if (li) {
        if (k === step) li.setAttribute("aria-current", "step"); else li.removeAttribute("aria-current");
      }
    }
    window.scrollTo(0, 0);
    if ($(HEADINGS[step])) $(HEADINGS[step]).focus({ preventScroll: true });
  }

  /* ------------------------------------------------------------------ */
  /* Step 1 — location                                                   */
  /* ------------------------------------------------------------------ */

  function setLocation(loc) {
    state.loc = loc;
    $("chosen-label").textContent = loc.label;
    $("chosen-coords").textContent = fmtCoord(loc.lat) + ", " + fmtCoord(loc.lon);
    $("lat").value = fmtCoord(loc.lat);
    $("lon").value = fmtCoord(loc.lon);
    $("osm-link").href = "https://www.openstreetmap.org/?mlat=" + loc.lat + "&mlon=" + loc.lon +
      "#map=16/" + loc.lat + "/" + loc.lon;
    show($("chosen"), true);
    setError($("place"), $("place-error"), "");
  }

  function showManualCoordinateEntry() {
    // Used when search is unavailable: let the operator type coordinates instead.
    $("chosen-label").textContent = "No location selected";
    $("chosen-coords").textContent = "Enter coordinates below";
    show($("chosen"), true);
    const details = document.querySelector("#chosen details");
    if (details) details.open = true;
  }

  function throttleGeocode() {
    const wait = state.lastGeocodeAt + GEOCODE_MIN_GAP_MS - Date.now();
    state.lastGeocodeAt = Date.now() + Math.max(wait, 0);
    return new Promise(resolve => setTimeout(resolve, Math.max(wait, 0)));
  }

  function searchPlaces() {
    if (state.searching) return;
    const q = $("place").value.trim();
    const status = $("place-status");
    const list = $("place-results");
    clearChildren(list); show(list, false);
    if (q.length < 3) { setError($("place"), $("place-error"), "Enter at least 3 characters."); return; }
    setError($("place"), $("place-error"), "");
    state.searching = true;
    $("search-btn").disabled = true;
    status.textContent = "Searching…"; show(status, true);

    throttleGeocode().then(() => {
      const url = "https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&q=" + encodeURIComponent(q);
      return fetch(url, { headers: { "Accept": "application/json" } });
    }).then(res => {
      if (!res.ok) throw new Error("geocoder " + res.status);
      return res.json();
    }).then(rows => {
      if (!Array.isArray(rows)) throw new Error("geocoder shape");
      const results = rows.filter(r => r && isFinite(parseFloat(r.lat)) && isFinite(parseFloat(r.lon)) && r.display_name);
      show(status, false);
      if (results.length === 0) {
        setError($("place"), $("place-error"), "No match found. Try adding the city or a nearby landmark.");
        return;
      }
      results.forEach(r => {
        const b = el("button", { text: r.display_name, attrs: { type: "button" } });
        b.addEventListener("click", () => {
          setLocation({ lat: parseFloat(r.lat), lon: parseFloat(r.lon), label: r.display_name, source: "search" });
          clearChildren(list); show(list, false);
        });
        list.appendChild(el("li", {}, [b]));
      });
      show(list, true);
    }).catch(() => {
      show(status, false);
      setError($("place"), $("place-error"), "Search unavailable. Enter coordinates manually below.");
      showManualCoordinateEntry();
    }).then(() => {
      state.searching = false;
      $("search-btn").disabled = false;
    });
  }

  function useDeviceLocation() {
    const status = $("place-status");
    setError($("place"), $("place-error"), "");
    if (!navigator.geolocation) {
      setError($("place"), $("place-error"), "Device location not supported. Search for the address instead.");
      return;
    }
    status.textContent = "Getting device location…"; show(status, true);
    navigator.geolocation.getCurrentPosition(pos => {
      const lat = pos.coords.latitude;
      const lon = pos.coords.longitude;
      show(status, false);
      setLocation({ lat: lat, lon: lon, label: "Device location", source: "device" });
      reverseGeocode(lat, lon);
    }, err => {
      show(status, false);
      let text;
      if (err.code === 1) text = "Location permission denied. Search by address or allow location access.";
      else if (err.code === 3) text = "Location timed out. Search by address instead.";
      else text = "Location unavailable. Search by address instead.";
      setError($("place"), $("place-error"), text);
    }, { enableHighAccuracy: false, timeout: 10000, maximumAge: 60000 });
  }

  function reverseGeocode(lat, lon) {
    // Best effort: only improves the label. Failure leaves "Device location".
    throttleGeocode().then(() => {
      return fetch("https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=17&lat=" + lat + "&lon=" + lon);
    }).then(r => r.ok ? r.json() : null).then(d => {
      if (d && d.display_name && state.loc && state.loc.source === "device" && state.loc.lat === lat) {
        state.loc.label = d.display_name;
        $("chosen-label").textContent = d.display_name;
      }
    }).catch(() => { /* keep the plain label */ });
  }

  function applyCoordinates() {
    const lat = parseFloat($("lat").value);
    const lon = parseFloat($("lon").value);
    const err = $("coords-error");
    if (!isFinite(lat) || lat < -90 || lat > 90) { err.textContent = "Latitude must be between -90 and 90."; show(err, true); return; }
    if (!isFinite(lon) || lon < -180 || lon > 180) { err.textContent = "Longitude must be between -180 and 180."; show(err, true); return; }
    show(err, false);
    const label = state.loc && state.loc.source !== "manual" ? state.loc.label + " (adjusted)" : "Custom position";
    setLocation({ lat: lat, lon: lon, label: label, source: "manual" });
  }

  /* ------------------------------------------------------------------ */
  /* Step 1 — validation and retrieval                                   */
  /* ------------------------------------------------------------------ */

  function validateIncident() {
    let ok = true;
    state.date = $("date").value;
    state.time = ($("time").value || "").slice(0, 5);

    if (!state.loc) {
      setError($("place"), $("place-error"), "Search for a location or use device location.");
      ok = false;
    }
    const dateOk = /^\d{4}-\d{2}-\d{2}$/.test(state.date) && parseInt(state.date.slice(0, 4), 10) >= 2000;
    setError($("date"), $("date-error"), dateOk ? "" : "Enter the incident date.");
    const timeOk = /^\d{2}:\d{2}$/.test(state.time);
    setError($("time"), $("time-error"), timeOk ? "" : "Enter the incident time.");
    if (!dateOk || !timeOk) ok = false;

    if (!ok) {
      const first = document.querySelector("#incident-form [aria-invalid='true'], #incident-form .error:not([hidden])");
      if (first && first.focus) first.focus();
    }
    return ok;
  }

  function incidentKey() {
    return [state.loc.lat.toFixed(4), state.loc.lon.toFixed(4), state.date, state.time].join("|");
  }

  function retrievalRequest() {
    return {
      latitude: round(state.loc.lat, 4),
      longitude: round(state.loc.lon, 4),
      timestamp: state.date + "T" + state.time + ":00"   // local time at the incident; backend resolves the zone
    };
  }

  function onGetConditions(ev) {
    ev.preventDefault();
    if (state.retrieving) return;
    if (!validateIncident()) return;
    clearMessage($("retrieve-msg"));

    // Same incident as the data we already hold: keep it, including any manual edits.
    if (state.env && state.retrievedKey === incidentKey()) { enterReview(); return; }

    runRetrieval($("retrieve-msg"), $("get-btn"), { keepEdits: false, inReview: false }).then(ok => { if (ok) enterReview(); });
  }

  // Returns a promise<boolean>. Shows its own loading/error state in `msgEl`.
  function runRetrieval(msgEl, buttonEl, opts) {
    const keepEdits = opts.keepEdits;
    state.retrieving = true;
    const idleLabel = buttonEl.textContent;
    buttonEl.disabled = true;
    buttonEl.textContent = "Retrieving…";
    const key = incidentKey();
    const req = retrievalRequest();
    const date = state.date;
    const time = state.time;

    const loading = el("p", {}, [el("span", { className: "spinner", attrs: { "aria-hidden": "true" } }),
                               document.createTextNode("Fetching weather for incident time…")]);
    setMessage(msgEl, "loading", [loading]);
    const slowTimer = setTimeout(() => {
      msgEl.appendChild(el("p", { text: "Still working — waking an idle server can take up to a minute." }));
    }, SLOW_HINT_MS);

    return api("/auto-populate", { method: "POST", body: req }).then(data => {
      const msgs = Array.isArray(data && data.messages) ? data.messages.join(" ") : "";
      if (data && data.status === "unavailable" && /could not be reached/i.test(msgs)) {
        return fetchOpenMeteoFallback(req, date, time, data).catch(() => data);
      }
      return data;
    }).then(data => {
      const norm = normaliseRetrieval(data, date, time);
      if (keepEdits && state.env) mergeEdits(state.env, norm.env);
      state.env = norm.env;
      state.meta = norm.meta;
      state.retrievedKey = key;
      clearMessage(msgEl);
      return true;
    }).catch(err => {
      const parts = [describeError(err, "incident details")];
      if (err && err.isApiError && err.kind === "http" && err.status === 422) {
        parts.push("Check the location and date/time, then try again.");
      } else if (opts.inReview) {
        parts.push(linkButton("Try again", () => {
          runRetrieval(msgEl, buttonEl, opts).then(ok => { if (ok) enterReview(); });
        }));
      } else {
        parts.push(linkButton("Continue without weather", () => {
          startManualEnvironment();
          enterReview();
        }));
      }
      setMessage(msgEl, "error", parts);
      return false;
    }).then(ok => {
      clearTimeout(slowTimer);
      state.retrieving = false;
      buttonEl.disabled = false;
      buttonEl.textContent = idleLabel;
      return ok;
    });
  }

  const WMO_CODE_MAP = {
    0: "Clear", 1: "Fair", 2: "Partly Cloudy", 3: "Overcast", 45: "Fog", 48: "Fog",
    51: "Light Drizzle", 53: "Drizzle", 55: "Heavy Drizzle",
    61: "Light Rain", 63: "Rain", 65: "Heavy Rain",
    71: "Light Snow", 73: "Snow", 75: "Heavy Snow",
    80: "Light Rain", 81: "Rain", 82: "Heavy Rain",
    85: "Light Snow", 86: "Snow",
    95: "Thunderstorm", 96: "Thunderstorm with Hail", 99: "Thunderstorm with Hail"
  };

  function fetchOpenMeteoFallback(req, date, time, serverData) {
    const url = "https://api.open-meteo.com/v1/forecast?" +
      "latitude=" + encodeURIComponent(req.latitude) +
      "&longitude=" + encodeURIComponent(req.longitude) +
      "&hourly=temperature_2m,relative_humidity_2m,visibility,wind_speed_10m,precipitation,weather_code" +
      "&daily=sunrise,sunset&temperature_unit=fahrenheit&wind_speed_unit=mph&precipitation_unit=inch" +
      "&past_days=7&timezone=auto";
    return fetch(url).then(r => {
      if (!r.ok) throw new Error("open-meteo " + r.status);
      return r.json();
    }).then(w => {
      const hourly = w.hourly || {};
      const times = hourly.time || [];
      const targetPrefix = date + "T" + time.slice(0, 2) + ":00";
      let idx = -1;
      for (let i = 0; i < times.length; i++) {
        if (String(times[i]).indexOf(targetPrefix) === 0) { idx = i; break; }
      }
      const matched = idx !== -1;
      const baseReport = (serverData && serverData.prefilled_incident_report) || {};
      const report = copyObj(baseReport);
      const status = copyObj((serverData && serverData.field_status) || {});
      const msgs = [];

      function pickNum(field, key, convert) {
        const arr = hourly[key] || [];
        if (matched && idx < arr.length && isNum(arr[idx])) {
          status[field] = "retrieved";
          report[field] = convert ? convert(arr[idx]) : arr[idx];
        } else {
          status[field] = "imputed";
        }
      }

      pickNum("temperature", "temperature_2m");
      pickNum("humidity", "relative_humidity_2m");
      pickNum("visibility", "visibility", m => round(Math.min(m / 1609.34, 10.0), 1));
      pickNum("wind_speed", "wind_speed_10m");
      pickNum("precipitation", "precipitation");

      status.weather_condition = "unavailable";
      report.weather_condition = "Unknown";
      const codes = hourly.weather_code || [];
      if (matched && idx < codes.length && codes[idx] != null) {
        const mapped = WMO_CODE_MAP[codes[idx]];
        if (mapped) {
          report.weather_condition = mapped;
          status.weather_condition = "retrieved";
        }
      }

      status.sunrise_sunset = "unavailable";
      report.sunrise_sunset = "Unknown";
      const daily = w.daily || {};
      const dTimes = daily.time || [];
      const dIdx = dTimes.indexOf(date);
      if (dIdx !== -1 && daily.sunrise && daily.sunset && daily.sunrise[dIdx] && daily.sunset[dIdx]) {
        const curIso = date + "T" + time.slice(0, 5);
        report.sunrise_sunset = (daily.sunrise[dIdx] <= curIso && curIso <= daily.sunset[dIdx]) ? "Day" : "Night";
        status.sunrise_sunset = "retrieved";
      }

      if (!matched) {
        msgs.push("Weather archive only covers roughly the past 7 days and forecast window.");
      }

      const envKeys = ["temperature", "humidity", "visibility", "wind_speed", "precipitation", "weather_condition", "sunrise_sunset"];
      const got = envKeys.filter(k => status[k] === "retrieved").length;
      return {
        status: got === envKeys.length ? "success" : (got === 0 ? "unavailable" : "partial"),
        prefilled_incident_report: report,
        field_status: status,
        messages: msgs,
        provenance: {
          resolved_timezone: w.timezone || "",
          sources: {
            environmental_metrics: matched ? "Open-Meteo Weather API" : "Unavailable (outside 7-day window)",
            weather_condition: matched ? "Open-Meteo Weather API (Mapped via WMO)" : "Unavailable",
            solar_phase: status.sunrise_sunset === "retrieved" ? "Calculated (Daily Sunrise/Sunset at Location)" : "Unavailable"
          }
        }
      };
    });
  }

  function startManualEnvironment() {
    // Retrieval failed or was skipped: every value is unavailable, nothing is invented.
    state.env = {};
    ENV_FIELDS.forEach(f => { state.env[f.key] = makeItem(null, "unavailable", ""); });
    CATEGORICAL.forEach(c => { state.env[c.key] = makeItem("Unknown", "unavailable", ""); });
    state.meta = { timezone: "", messages: ["Weather unavailable; enter values manually below if known."],
                   overall: "unavailable" };
    state.retrievedKey = null;
  }

  function makeItem(value, status, source) {
    return { value: value, status: status, source: source || "",
             original: { value: value, status: status, source: source || "" }, invalid: "" };
  }

  function mergeEdits(oldEnv, newEnv) {
    for (const k in newEnv) {
      const o = oldEnv[k];
      if (o && o.status === "edited") {
        newEnv[k] = { value: o.value, status: "edited", source: newEnv[k].source,
                      original: { value: newEnv[k].value, status: newEnv[k].status, source: newEnv[k].source },
                      invalid: o.invalid };
      }
    }
  }

  function normaliseRetrieval(data, date, time) {
    const p = data.prefilled_incident_report;
    if (!p || typeof p !== "object") throw makeApiError("invalid", "Missing prefilled_incident_report.");
    const prov = data.provenance && typeof data.provenance === "object" ? data.provenance : {};
    const sources = prov.sources && typeof prov.sources === "object" ? prov.sources : {};

    // Month/hour must match what the operator entered (local incident time).
    const wantMonth = parseInt(date.slice(5, 7), 10);
    const wantHour = parseInt(time.slice(0, 2), 10);
    if (p.month !== wantMonth || p.hour !== wantHour) {
      throw makeApiError("invalid", "Server resolved a different local time than entered.");
    }

    const messages = Array.isArray(data.messages) ? data.messages.filter(m => typeof m === "string") : [];
    const status = (data.field_status && typeof data.field_status === "object") ? data.field_status : {};

    const env = {};
    ENV_FIELDS.forEach(f => {
      const s = status[f.key];
      const v = p[f.key];
      const src = sources.environmental_metrics || "";
      if (s === "unavailable") env[f.key] = makeItem(null, "unavailable", "");
      else if (s === "retrieved" && isNum(v)) env[f.key] = makeItem(v, "retrieved", src);
      else if (s === "imputed") env[f.key] = makeItem(isNum(v) ? v : null, "imputed", "");
      else env[f.key] = makeItem(null, "unavailable", "");
    });
    const w = p.weather_condition;
    const sp = p.sunrise_sunset;
    env.weather_condition = (status.weather_condition === "retrieved" && typeof w === "string" && w)
      ? makeItem(w, "retrieved", sources.weather_condition || "") : makeItem("Unknown", "unavailable", "");
    env.sunrise_sunset = (status.sunrise_sunset === "retrieved" && SOLAR_OPTIONS.indexOf(sp) !== -1 && sp !== "Unknown")
      ? makeItem(sp, "retrieved", sources.solar_phase || "") : makeItem("Unknown", "unavailable", "");

    const all = ENV_FIELDS.map(f => f.key).concat(CATEGORICAL.map(c => c.key));
    const got = all.filter(k => env[k].status === "retrieved").length;
    const overall = got === all.length ? "complete" : (got === 0 ? "none" : "partial");

    return { env: env, meta: { timezone: String(prov.resolved_timezone || ""), messages: messages, overall: overall } };
  }

  /* ------------------------------------------------------------------ */
  /* Step 2–4 — review                                                   */
  /* ------------------------------------------------------------------ */

  function enterReview() {
    renderSummary();
    renderBanner();
    buildAdvanced();
    renderEnv();
    clearMessage($("run-msg"));
    syncRoadFromState();
    if (window.WorkspaceOps && window.WorkspaceOps.onEnterReview) window.WorkspaceOps.onEnterReview();
    go("review");
  }

  function renderSummary() {
    $("sum-place").textContent = state.loc.label;
    const y = +state.date.slice(0, 4);
    const m = +state.date.slice(5, 7);
    const d = +state.date.slice(8, 10);
    const nice = new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-GB",
      { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
    const tz = state.meta && state.meta.timezone ? " · " + state.meta.timezone.replace(/_/g, " ") : "";
    $("sum-when").textContent = nice + ", " + state.time + " local time" + tz;
  }

  function renderBanner() {
    const b = $("retrieve-banner");
    const meta = state.meta;
    if (!meta || (meta.overall === "complete" && meta.messages.length === 0)) { clearMessage(b); return; }
    const kind = meta.overall === "none" ? "none" : "partial";
    const lead = meta.overall === "none" ? "Weather conditions unavailable."
      : (meta.overall === "partial" ? "Some weather values unavailable." : "Weather notes:");
    const parts = [lead].concat(meta.messages);
    if (meta.overall !== "complete") {
      parts.push(linkButton("Retry", () => {
        runRetrieval($("retrieve-banner"), document.createElement("button"), { keepEdits: true, inReview: true })
          .then(ok => { if (ok) enterReview(); });
      }));
    }
    setMessage(b, kind === "none" ? "none" : "partial", parts);
    b.dataset.kind = kind;
  }

  function statusLine(item) {
    const line = el("div", { className: "env-status", attrs: { "data-status": item.status } });
    line.appendChild(el("span", { className: "tag", text: STATUS_TEXT[item.status] }));
    let extra = "";
    if (item.status === "retrieved") extra = item.source;
    else if (item.status === "imputed") extra = "typical default";
    else if (item.status === "unavailable") extra = "missing";
    else if (item.status === "edited") extra = "was " + STATUS_TEXT[item.original.status].toLowerCase();
    if (extra) line.appendChild(document.createTextNode(" · " + extra));
    return line;
  }

  function renderEnv() {
    const dl = $("env-list");
    clearChildren(dl);

    ENV_FIELDS.forEach(f => {
      const item = state.env[f.key];
      const valueText = isNum(item.value) ? f.fmt(item.value) : (item.status === "edited" ? "Left blank" : "—");
      addEnvRow(dl, f.label, valueText, item, f.key, item.invalid);
    });
    CATEGORICAL.forEach(c => {
      const item = state.env[c.key];
      let flag = "";
      if (c.key === "weather_condition" && item.value !== "Unknown" && !isKnownWeather(item.value)) {
        flag = "Unknown to model; sent as Unknown.";
      }
      addEnvRow(dl, c.label, item.value, item, c.key, flag);
    });

    const substituted = substitutedCount();
    $("env-note").textContent = substituted
      ? "Missing or imputed values use typical training defaults (or Unknown). Weather is a nearest-grid estimate."
      : "Weather is a nearest-grid estimate for the incident hour.";
  }

  function addEnvRow(dl, label, valueText, item, key, flagText) {
    const dd = el("dd", {}, [el("div", { className: "env-value", text: valueText }), statusLine(item)]);
    if (flagText) dd.appendChild(el("div", { className: "env-flag", text: flagText }));
    if (item.status === "unavailable" || item.status === "imputed") {
      const b = linkButton("Edit", () => openAdvancedFor(key));
      b.style.fontSize = "0.8125rem";
      dd.appendChild(b);
    }
    const row = el("div", { className: "env-row" }, [el("dt", { text: label }), dd]);
    dl.appendChild(row);
  }

  function substitutedCount() {
    let n = 0;
    for (const k in state.env) {
      const it = state.env[k];
      const isNumeric = ENV_FIELDS.some(f => f.key === k);
      if (isNumeric) { if (!isNum(sentNumeric(it))) n++; }
      else if (it.value === "Unknown" || !isKnownWeather(it.value) && k === "weather_condition") n++;
    }
    return n;
  }

  function sentNumeric(item) {
    return (item.status === "retrieved" || item.status === "edited") && isNum(item.value) ? item.value : null;
  }

  /* ---- Advanced manual input ---- */

  function buildAdvanced() {
    const host = $("advanced-fields");
    clearChildren(host);

    ENV_FIELDS.forEach(f => {
      const item = state.env[f.key];
      const id = "adv-" + f.key;
      const input = el("input", { attrs: { id: id, type: "number", step: f.step, min: String(f.min), max: String(f.max), inputmode: "decimal" } });
      const baseline = item.original.status === "retrieved" ? item.original.value : null;
      input.value = item.status === "edited" ? (isNum(item.value) ? item.value : "") : (isNum(baseline) ? baseline : "");
      if (!input.value && isNum(item.original.value)) input.placeholder = "typical " + item.original.value;
      const meta = el("div", { className: "adv-meta", attrs: { id: id + "-meta", "aria-live": "polite" } });
      const label = el("label", { attrs: { "for": id } }, [document.createTextNode(f.label + " "), el("span", { className: "unit", text: "(" + f.unit + ")" })]);
      host.appendChild(el("div", { className: "field adv-field" }, [label, input, meta]));
      input.addEventListener("input", () => onNumericEdit(f, input));
      updateAdvMeta(f.key);
    });

    // Weather condition
    const wSel = el("select", { attrs: { id: "adv-weather_condition" } });
    const current = state.env.weather_condition;
    const opts = ["Unknown"].concat(window.MODEL_WEATHER_CONDITIONS || []);
    const origValue = current.original.value;
    if (opts.indexOf(origValue) === -1) opts.push(origValue);
    opts.forEach(o => {
      const label = o + (isKnownWeather(o) ? "" : " (not a model category)");
      const op = el("option", { text: label, attrs: { value: o } });
      wSel.appendChild(op);
    });
    wSel.value = current.value;
    wSel.addEventListener("change", () => onCategoricalEdit("weather_condition", wSel.value));
    host.appendChild(el("div", { className: "field adv-field" }, [
      el("label", { text: "Weather", attrs: { "for": "adv-weather_condition" } }), wSel,
      el("div", { className: "adv-meta", attrs: { id: "adv-weather_condition-meta", "aria-live": "polite" } })]));

    // Day / Night
    const sSel = el("select", { attrs: { id: "adv-sunrise_sunset" } });
    SOLAR_OPTIONS.forEach(o => sSel.appendChild(el("option", { text: o, attrs: { value: o } })));
    sSel.value = state.env.sunrise_sunset.value;
    sSel.addEventListener("change", () => onCategoricalEdit("sunrise_sunset", sSel.value));
    host.appendChild(el("div", { className: "field adv-field" }, [
      el("label", { text: "Day / Night", attrs: { "for": "adv-sunrise_sunset" } }), sSel,
      el("div", { className: "adv-meta", attrs: { id: "adv-sunrise_sunset-meta", "aria-live": "polite" } })]));
    updateAdvMeta("weather_condition");
    updateAdvMeta("sunrise_sunset");
  }

  function numericProblem(f, item) {
    if (!isNum(item.value)) return "";
    if (item.value < f.min || item.value > f.max) {
      return "Must be " + f.min + "–" + f.max + " " + f.unit + ".";
    }
    return "";
  }

  function onNumericEdit(f, input) {
    const item = state.env[f.key];
    const raw = input.value.trim();
    const baseline = item.original.status === "retrieved" ? item.original.value : null;
    let val = raw === "" ? null : Number(raw);
    if (raw !== "" && !isFinite(val)) val = NaN;

    const same = (val === null && baseline === null) || (isNum(val) && isNum(baseline) && val === baseline);
    if (same) {
      item.value = item.original.value; item.status = item.original.status; item.source = item.original.source; item.invalid = "";
    } else {
      item.status = "edited";
      item.value = isNaN(val) ? null : val;
      item.invalid = isNaN(val) ? "Enter a number." : numericProblem(f, item);
    }
    input.setAttribute("aria-invalid", item.invalid ? "true" : "false");
    if (!item.invalid) input.removeAttribute("aria-invalid");
    updateAdvMeta(f.key);
    renderEnv();
  }

  function onCategoricalEdit(key, value) {
    const item = state.env[key];
    if (value === item.original.value) {
      item.value = item.original.value; item.status = item.original.status; item.source = item.original.source;
    } else {
      item.value = value; item.status = "edited";
    }
    updateAdvMeta(key);
    renderEnv();
  }

  function updateAdvMeta(key) {
    const meta = $("adv-" + key + "-meta");
    if (!meta) return;
    const item = state.env[key];
    clearChildren(meta);
    if (item.invalid) { meta.appendChild(el("span", { className: "error", text: item.invalid })); return; }
    if (item.status === "edited") {
      meta.appendChild(el("span", { className: "tag", text: "Edited" }));
      meta.appendChild(document.createTextNode(" · "));
      meta.appendChild(linkButton("Reset", () => resetField(key)));
    }
  }

  function resetField(key) {
    const item = state.env[key];
    item.value = item.original.value; item.status = item.original.status; item.source = item.original.source; item.invalid = "";
    const input = $("adv-" + key);
    if (input.tagName === "SELECT") input.value = item.value;
    else {
      const baseline = item.original.status === "retrieved" ? item.original.value : null;
      input.value = isNum(baseline) ? baseline : "";
      input.removeAttribute("aria-invalid");
    }
    updateAdvMeta(key);
    renderEnv();
  }

  function openAdvancedFor(key) {
    const d = $("advanced");
    d.open = true;
    const input = $("adv-" + key);
    if (input) { input.focus(); input.scrollIntoView({ block: "center" }); }
  }

  /* ---- Road features ---- */

  function syncRoadFromState() {
    ["crossing", "junction", "traffic_signal"].forEach(k => {
      const v = state.road[k];
      const yes = document.querySelector("input[name='" + k + "'][value='yes']");
      const no = document.querySelector("input[name='" + k + "'][value='no']");
      if (yes) yes.checked = v === true;
      if (no) no.checked = v === false;
    });
  }

  function onRoadChange(ev) {
    const t = ev.target;
    if (!t || t.type !== "radio") return;
    state.road[t.name] = t.value === "yes";
    const fs = document.querySelector(".q[data-key='" + t.name + "']");
    if (fs) {
      fs.removeAttribute("data-invalid");
      const err = fs.querySelector(".error");
      if (err) show(err, false);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Step 5 — run assessment                                             */
  /* ------------------------------------------------------------------ */

  function validateForRun() {
    const problems = [];
    let firstFocus = null;

    ["crossing", "junction", "traffic_signal"].forEach(k => {
      const fs = document.querySelector(".q[data-key='" + k + "']");
      if (state.road[k] === null && fs) {
        fs.dataset.invalid = "true";
        const err = fs.querySelector(".error");
        if (err) show(err, true);
        if (!firstFocus) firstFocus = fs.querySelector("input");
        problems.push("road");
      }
    });

    let envProblem = null;
    ENV_FIELDS.forEach(f => {
      const item = state.env[f.key];
      const msg = item.invalid || ((item.status === "retrieved" || item.status === "edited") ? numericProblem(f, item) : "");
      if (msg && !envProblem) {
        envProblem = { key: f.key, text: f.label + ": " + msg +
          (item.status === "retrieved" ? " Edit or clear under Manual override." : "") };
      }
    });
    if (envProblem) { problems.push("env"); }

    return { problems: problems, firstFocus: firstFocus, envProblem: envProblem };
  }

  function buildPayload() {
    const payload = {
      month: parseInt(state.date.slice(5, 7), 10),
      hour: parseInt(state.time.slice(0, 2), 10),
      crossing: state.road.crossing,
      junction: state.road.junction,
      traffic_signal: state.road.traffic_signal,
      weather_condition: state.env.weather_condition.value || "Unknown",
      sunrise_sunset: state.env.sunrise_sunset.value || "Unknown"
    };
    ENV_FIELDS.forEach(f => { payload[f.key] = sentNumeric(state.env[f.key]); });
    return payload;
  }

  function onRun() {
    if (state.running) return;
    const msg = $("run-msg");
    clearMessage(msg);

    const check = validateForRun();
    if (check.problems.length) {
      const parts = [];
      if (check.problems.indexOf("road") !== -1) parts.push("Answer all three road-feature questions.");
      if (check.envProblem) parts.push(check.envProblem.text);
      setMessage(msg, "error", parts);
      if (check.envProblem && check.problems.indexOf("road") === -1) openAdvancedFor(check.envProblem.key);
      else if (check.firstFocus) check.firstFocus.focus();
      return;
    }

    const btn = $("run-btn");
    state.running = true;
    btn.disabled = true;
    btn.textContent = "Running…";
    setMessage(msg, "loading", [el("p", {}, [el("span", { className: "spinner", attrs: { "aria-hidden": "true" } }),
                                              document.createTextNode("Running model…")])]);

    const provenance = {};
    if (state.env) {
      for (const k in state.env) provenance[k] = state.env[k].status;
    }
    const chanEl = $("rep-channel");
    const respEl = $("rep-responder");
    const context = {
      location_label: state.loc ? state.loc.label : "Unknown location",
      latitude: state.loc ? round(state.loc.lat, 4) : 0,
      longitude: state.loc ? round(state.loc.lon, 4) : 0,
      occurred_at: state.date + "T" + state.time + ":00",
      reporting_channel: chanEl ? chanEl.value : "caller",
      assigned_responder_id: respEl && respEl.value ? parseInt(respEl.value, 10) : null,
      telemetry_provenance: provenance
    };
    const apiCall = window.WorkspaceOps
      ? window.WorkspaceOps.submitAssessment(buildPayload(), context)
      : api("/predict", { method: "POST", body: buildPayload() }).then(data => {
          return { persisted: false, prediction: data, incident: null };
        });

    apiCall.then(outcome => {
      const pred = copyObj(outcome.prediction);
      if (!pred.risk_analysis && outcome.incident && outcome.incident.risk_analysis) {
        pred.risk_analysis = outcome.incident.risk_analysis;
      }
      state.result = validatePrediction(pred);
      state.savedIncident = outcome.incident || null;
      renderResult();
      clearMessage(msg);
      go("result");
    }).catch(err => {
      setMessage(msg, "error", [err && err.message ? err.message : describeError(err, "assessment request")]);
    }).then(() => {
      state.running = false;
      btn.disabled = false;
      btn.textContent = "Run assessment";
    });
  }

  function validatePrediction(d) {
    const bad = why => makeApiError("invalid", why);
    const level = d.predicted_severity_level;
    if (!Number.isInteger(level) || level < 1 || level > 4) throw bad("predicted_severity_level");
    ["impact_tier", "estimated_clearance_time", "dispatch_priority", "recommended_action"].forEach(k => {
      if (typeof d[k] !== "string" || !d[k]) throw bad(k);
    });
    const dist = d.confidence_distribution_percent;
    if (!dist || typeof dist !== "object") throw bad("confidence_distribution_percent");
    const probs = [];
    for (const k in dist) {
      const m = /^Severity_(\d+)$/.exec(k);
      if (!m || !isNum(dist[k]) || dist[k] < 0 || dist[k] > 100) throw bad("confidence key " + k);
      probs.push({ level: parseInt(m[1], 10), pct: dist[k] });
    }
    if (probs.length === 0) throw bad("empty distribution");
    probs.sort((a, b) => a.level - b.level);
    return { level: level, tier: d.impact_tier, clearance: d.estimated_clearance_time,
             priority: d.dispatch_priority, action: d.recommended_action, probs: probs,
             risk: d.risk_analysis || null };
  }

  /* ------------------------------------------------------------------ */
  /* Step 6 — result                                                     */
  /* ------------------------------------------------------------------ */

  function renderResult() {
    const r = state.result;
    $("result-hero").dataset.level = String(r.level);
    $("res-level").textContent = r.level;
    $("res-level-sr").textContent = r.level;
    $("res-tier").textContent = r.tier;

    const list = $("res-probs");
    clearChildren(list);
    const top = Math.max.apply(null, r.probs.map(p => p.pct));
    r.probs.forEach(p => {
      const bar = el("div", { className: "bar", attrs: { "aria-hidden": "true" } }, [el("span")]);
      bar.firstChild.style.width = p.pct + "%";
      const li = el("li", {}, [el("span", { text: "Level " + p.level }), bar, el("span", { className: "pct", text: round(p.pct, 1) + " %" })]);
      if (p.pct === top) li.dataset.top = "true";
      list.appendChild(li);
    });

    const sop = $("res-sop");
    clearChildren(sop);
    [["Clearance window", r.clearance], ["Dispatch priority", r.priority], ["Recommended action", r.action]].forEach(pair => {
      sop.appendChild(el("div", {}, [el("dt", { text: pair[0] }), el("dd", { text: pair[1] })]));
    });

    const riskSec = $("res-risk-section");
    const riskList = $("res-risk-factors");
    const riskShift = $("res-risk-shift");
    if (riskSec && riskList && riskShift) {
      clearChildren(riskList);
      if (r.risk) {
        const shift = r.risk.severe_risk_shift_percent;
        const sign = shift >= 0 ? "+" : "";
        riskShift.textContent = r.risk.severe_probability_percent + "% Level 3–4 risk (" + sign + shift + "% vs. " + r.risk.baseline_severe_probability_percent + "% baseline).";
        const factors = r.risk.active_factors || [];
        if (factors.length) {
          factors.forEach(f => {
            riskList.appendChild(el("li", {}, [
              el("div", { text: f.factor + " — " + f.detail }),
              el("div", { className: "timeline-meta", text: "Importance: " + f.model_importance_percent + "%" })
            ]));
          });
        } else {
          riskList.appendChild(el("li", {}, [
            el("div", { text: "No elevated weather or road risk flags active." })
          ]));
        }
        show(riskSec, true);
      } else {
        show(riskSec, false);
      }
    }

    const n = substitutedCount();
    const note = $("res-inputs-note");
    if (n > 0) {
      note.textContent = n + " of 7 weather values were missing and defaulted; estimate is less specific.";
      show(note, true);
    } else { show(note, false); }

    const savedBanner = $("res-saved-banner");
    const viewSavedBtn = $("view-saved-btn");
    if (savedBanner && viewSavedBtn) {
      clearChildren(savedBanner);
      if (state.savedIncident) {
        savedBanner.dataset.kind = "ok";
        savedBanner.appendChild(el("p", {
          text: "Saved as " + state.savedIncident.reference_code + " (" + state.savedIncident.status + ")."
        }));
        show(savedBanner, true);
        show(viewSavedBtn, true);
      } else {
        savedBanner.dataset.kind = "partial";
        savedBanner.appendChild(el("p", {
          text: "Preview only — switch to Dispatcher to save to the Command Queue."
        }));
        show(savedBanner, true);
        show(viewSavedBtn, false);
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* Wiring                                                              */
  /* ------------------------------------------------------------------ */

  function setDateTimeDefaults() {
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = pad2(now.getMonth() + 1);
    const dd = pad2(now.getDate());
    const dateStr = yyyy + "-" + mm + "-" + dd;
    const hh = pad2(now.getHours());
    const min = pad2(now.getMinutes());
    const timeStr = hh + ":" + min;

    const dateInput = $("date");
    const timeInput = $("time");
    if (dateInput) {
      dateInput.value = dateStr;
      state.date = dateStr;
    }
    if (timeInput) {
      timeInput.value = timeStr;
      state.time = timeStr;
    }
  }

  function newIncident() {
    state = freshState();
    $("incident-form").reset();
    $("place").value = "";
    show($("chosen"), false);
    show($("place-results"), false);
    show($("place-status"), false);
    ["place", "date", "time"].forEach(id => setError($(id), $(id + "-error"), ""));
    clearMessage($("retrieve-msg"));
    const adv = $("advanced");
    if (adv) adv.open = false;
    setDateTimeDefaults();
    go("incident");
  }

  function init() {
    $("incident-form").addEventListener("submit", onGetConditions);
    $("search-btn").addEventListener("click", searchPlaces);
    $("place").addEventListener("keydown", e => {
      if (e.key === "Enter") { e.preventDefault(); searchPlaces(); }
    });
    $("geo-btn").addEventListener("click", useDeviceLocation);
    $("apply-coords").addEventListener("click", applyCoordinates);
    $("edit-incident").addEventListener("click", () => go("incident"));
    $("panel-review").addEventListener("change", onRoadChange);
    $("run-btn").addEventListener("click", onRun);
    $("new-btn").addEventListener("click", newIncident);
    $("back-review-btn").addEventListener("click", () => go("review"));
    const viewSavedBtn = $("view-saved-btn");
    if (viewSavedBtn) {
      viewSavedBtn.addEventListener("click", () => {
        if (state.savedIncident && window.WorkspaceOps) {
          window.WorkspaceOps.openIncidentDetail(state.savedIncident.id);
        }
      });
    }
    ["date", "time"].forEach(id => {
      $(id).addEventListener("input", () => setError($(id), $(id + "-error"), ""));
    });

    setDateTimeDefaults();

    // Wake a sleeping host early; failure is silent and changes nothing.
    fetch(API_BASE + "/health").catch(() => {});
  }

  init();
})();
