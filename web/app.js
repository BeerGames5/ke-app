"use strict";

// =====================================================================
//  KE Printer - webapp die via ke-relay met Moonraker op de printer praat
// =====================================================================

const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} },
};

const SUBSCRIBE = {
  webhooks: ["state", "state_message"],
  print_stats: ["state", "filename", "print_duration", "total_duration", "message", "info"],
  virtual_sdcard: ["progress", "is_active"],
  display_status: ["progress", "message"],
  extruder: ["temperature", "target", "power"],
  heater_bed: ["temperature", "target", "power"],
  fan: ["speed"],
  toolhead: ["position", "homed_axes"],
  gcode_move: ["speed_factor"],
};

const STATE_LABEL = {
  standby: "Klaar", printing: "Bezig met printen", paused: "Gepauzeerd",
  complete: "Print klaar", cancelled: "Geannuleerd", error: "Fout",
};

const app = {
  relayUrl: (store.get("ke.relay") || (window.KE_CONFIG && window.KE_CONFIG.relayUrl) || "").replace(/\/+$/, ""),
  token: store.get("ke.token"),
  ws: null,
  wsOpen: false,
  printer: false,
  moonraker: false,
  klippy: null,
  status: {},
  pending: new Map(),
  nextId: 1,
  retry: 0,
  retryTimer: null,
  camOn: false,
  camUrl: null,
  step: 10,
  failedOpens: 0,
};

// ---------------------------------------------------------------------
//  Helpers
// ---------------------------------------------------------------------
function toast(msg, isErr = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.toggle("err", isErr);
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.hidden = true; }, 2600);
}

function fmtDuration(sec) {
  if (sec == null || !isFinite(sec) || sec < 0) return "–";
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h > 0) return `${h}u ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m`;
  return `${sec}s`;
}

function fmtClock(date) {
  return date.toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" });
}

function fmtSize(bytes) {
  if (!bytes && bytes !== 0) return "";
  if (bytes > 1048576) return (bytes / 1048576).toFixed(1).replace(".", ",") + " MB";
  return Math.max(1, Math.round(bytes / 1024)) + " kB";
}

function baseName(path) {
  return String(path || "").split("/").pop().replace(/\.gcode$/i, "");
}

function deepMerge(target, src) {
  for (const [k, v] of Object.entries(src || {})) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      if (!target[k] || typeof target[k] !== "object") target[k] = {};
      deepMerge(target[k], v);
    } else {
      target[k] = v;
    }
  }
  return target;
}

// ---------------------------------------------------------------------
//  Sheets (onderschuivers) & bevestiging
// ---------------------------------------------------------------------
let openSheetEl = null;

function openSheet(el) {
  closeSheet();
  openSheetEl = el;
  $("#sheet-backdrop").hidden = false;
  el.hidden = false;
}

function closeSheet() {
  if (openSheetEl) openSheetEl.hidden = true;
  openSheetEl = null;
  $("#sheet-backdrop").hidden = true;
}

function confirmAction(title, text, okLabel = "Ja") {
  return new Promise((resolve) => {
    $("#confirm-title").textContent = title;
    $("#confirm-text").textContent = text;
    $("#confirm-ok").textContent = okLabel;
    const sheet = $("#confirm-sheet");
    openSheet(sheet);
    const done = (val) => {
      $("#confirm-ok").onclick = null;
      closeSheet();
      resolve(val);
    };
    $("#confirm-ok").onclick = () => done(true);
    confirmAction._cancel = () => resolve(false);
  });
}

// ---------------------------------------------------------------------
//  Verbinding met de relay
// ---------------------------------------------------------------------
function wsUrl() {
  return app.relayUrl.replace(/^http/i, "ws") + "/ws/client";
}

function connect() {
  clearTimeout(app.retryTimer);
  if (!app.relayUrl || !app.token) return showLogin();
  if (app.ws && (app.ws.readyState === WebSocket.OPEN || app.ws.readyState === WebSocket.CONNECTING)) return;

  setConn("wait", "Verbinden…");
  let ws;
  try {
    ws = new WebSocket(wsUrl(), ["ke-v1", "tok." + app.token]);
  } catch (e) {
    setConn("bad", "Ongeldig relay-adres");
    return;
  }
  ws.binaryType = "blob";
  app.ws = ws;

  ws.onopen = () => {
    app.wsOpen = true;
    app.retry = 0;
    app.failedOpens = 0;
    if (app.camOn) sendRaw({ t: "cam", on: true });
  };

  ws.onmessage = (ev) => {
    if (typeof ev.data !== "string") return showFrame(ev.data);
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    handleRelayMessage(m);
  };

  ws.onclose = () => {
    const wasOpen = app.wsOpen;
    app.wsOpen = false;
    app.ws = null;
    failPending("Verbinding verbroken");
    if (!wasOpen) app.failedOpens++;
    updateConn();
    scheduleReconnect();
    // Na een paar mislukte pogingen: controleren of het token nog geldig is.
    if (app.failedOpens >= 2) checkToken();
  };
}

function scheduleReconnect() {
  if (!app.token) return;
  clearTimeout(app.retryTimer);
  const delay = Math.min(15000, 800 * 2 ** app.retry++);
  app.retryTimer = setTimeout(connect, delay);
}

async function checkToken() {
  try {
    const res = await fetch(app.relayUrl + "/api/check", { headers: { Authorization: "Bearer " + app.token } });
    if (res.status === 401) {
      toast("Je sessie is verlopen, log opnieuw in.", true);
      logout();
    }
  } catch { /* geen internet; gewoon opnieuw proberen */ }
}

function sendRaw(obj) {
  if (app.ws && app.ws.readyState === WebSocket.OPEN) {
    app.ws.send(JSON.stringify(obj));
    return true;
  }
  return false;
}

function rpc(method, params, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const id = app.nextId++;
    const msg = { jsonrpc: "2.0", method, id };
    if (params !== undefined) msg.params = params;
    if (!sendRaw({ t: "rpc", m: msg })) return reject(new Error("Niet verbonden"));
    const timer = setTimeout(() => {
      app.pending.delete(id);
      reject(new Error("Geen antwoord van de printer"));
    }, timeoutMs);
    app.pending.set(id, { resolve, reject, timer });
  });
}

function failPending(reason) {
  for (const [id, p] of app.pending) {
    clearTimeout(p.timer);
    p.reject(new Error(reason));
    app.pending.delete(id);
  }
}

function handleRelayMessage(m) {
  switch (m.t) {
    case "hello":
      app.printer = !!m.printer;
      app.moonraker = !!m.moonraker;
      updateConn();
      if (app.printer && app.moonraker) onMoonrakerReady();
      break;
    case "printer":
      app.printer = !!m.online;
      if (!app.printer) app.moonraker = false;
      updateConn();
      break;
    case "moonraker":
      app.moonraker = !!m.up;
      updateConn();
      if (app.moonraker) onMoonrakerReady();
      break;
    case "rpc":
      handleRpc(m.m || {});
      break;
  }
}

function handleRpc(msg) {
  if (msg.id != null && app.pending.has(msg.id)) {
    const p = app.pending.get(msg.id);
    app.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new Error(msg.error.message || "Fout"));
    else p.resolve(msg.result);
    return;
  }
  switch (msg.method) {
    case "notify_status_update":
      deepMerge(app.status, (msg.params || [])[0]);
      render();
      break;
    case "notify_gcode_response":
      for (const line of msg.params || []) logConsole(line, String(line).startsWith("!!") ? "err" : "");
      break;
    case "notify_klippy_ready":
      app.klippy = "ready";
      subscribe();
      updateConn();
      break;
    case "notify_klippy_shutdown":
    case "notify_klippy_disconnected":
      app.klippy = msg.method === "notify_klippy_shutdown" ? "shutdown" : "disconnected";
      updateConn();
      break;
    case "notify_filelist_changed":
      if (!$('[data-tab="files"]').hidden) loadFiles();
      break;
  }
}

async function onMoonrakerReady() {
  try {
    const info = await rpc("server.info");
    app.klippy = info.klippy_state;
    updateConn();
    if (info.klippy_state === "ready") await subscribe();
  } catch (e) {
    console.warn(e);
  }
}

async function subscribe() {
  try {
    const res = await rpc("printer.objects.subscribe", { objects: SUBSCRIBE });
    app.status = {};
    deepMerge(app.status, res.status);
    render();
  } catch (e) {
    console.warn("subscribe", e);
  }
}

// ---------------------------------------------------------------------
//  Status / verbinding weergeven
// ---------------------------------------------------------------------
function setConn(kind, text) {
  const pill = $("#conn-pill");
  pill.classList.toggle("ok", kind === "ok");
  pill.classList.toggle("bad", kind === "bad");
  $("#conn-text").textContent = text;
}

function updateConn() {
  const banner = $("#banner");
  let bannerText = "";
  if (!app.wsOpen) {
    setConn("bad", "Geen verbinding met relay");
    bannerText = "Geen verbinding met de relay. Opnieuw proberen…";
  } else if (!app.printer) {
    setConn("bad", "Printer offline");
    bannerText = "De printer is niet verbonden met de relay. Staat hij aan en heeft hij wifi?";
  } else if (!app.moonraker) {
    setConn("wait", "Moonraker start…");
    bannerText = "De printer is online, maar Moonraker reageert (nog) niet.";
  } else if (app.klippy && app.klippy !== "ready") {
    setConn("wait", "Klipper: " + app.klippy);
    bannerText = "Klipper is niet klaar (" + app.klippy + "). Een herstart via de printer kan helpen.";
  } else {
    setConn("ok", "Online");
  }
  banner.textContent = bannerText;
  banner.hidden = !bannerText;
}

function render() {
  const s = app.status;
  const ps = s.print_stats || {};
  const state = ps.state || "standby";

  // --- printopdracht
  const progress = Math.max(0, Math.min(1,
    (s.virtual_sdcard && s.virtual_sdcard.progress) || (s.display_status && s.display_status.progress) || 0));
  const active = state === "printing" || state === "paused";
  const pct = active || state === "complete" ? Math.round(progress * 100) : null;
  $("#job-pct").textContent = pct == null ? "–" : pct;
  $("#ring-fg").style.strokeDashoffset = String(326.7 * (1 - (pct == null ? 0 : progress)));

  const st = $("#job-state");
  st.textContent = STATE_LABEL[state] || state;
  st.className = "state " + state;
  $("#job-file").textContent = ps.filename ? baseName(ps.filename) : "Geen print";

  const dur = ps.print_duration;
  $("#job-elapsed").textContent = active || state === "complete" ? fmtDuration(dur) : "–";
  if (active && progress > 0.01 && dur > 0) {
    const left = dur / progress - dur;
    $("#job-left").textContent = fmtDuration(left);
    $("#job-eta").textContent = fmtClock(new Date(Date.now() + left * 1000));
  } else {
    $("#job-left").textContent = "–";
    $("#job-eta").textContent = "–";
  }
  const info = ps.info || {};
  $("#job-layer").textContent = info.total_layer ? `${info.current_layer || 0} / ${info.total_layer}` : "–";

  $("#btn-pause").hidden = state !== "printing";
  $("#btn-resume").hidden = state !== "paused";
  $("#btn-cancel").hidden = !active;
  $("#job-actions").hidden = !active;

  // --- temperaturen
  renderTemp("#temp-extruder", s.extruder, 300);
  renderTemp("#temp-bed", s.heater_bed, 110);

  // --- positie / ventilator / snelheid
  const pos = (s.toolhead && s.toolhead.position) || [];
  const homed = (s.toolhead && s.toolhead.homed_axes) || "";
  const f = (v) => (v == null ? "–" : v.toFixed(1).replace(".", ","));
  $("#pos-line").textContent = `X ${f(pos[0])} · Y ${f(pos[1])} · Z ${f(pos[2])}` + (homed ? `   (gehomed: ${homed.toUpperCase()})` : "   (niet gehomed)");

  if (s.fan && document.activeElement !== $("#fan-range")) {
    const fan = Math.round((s.fan.speed || 0) * 100);
    $("#fan-range").value = fan;
    $("#fan-val").textContent = fan + "%";
  }
  if (s.gcode_move && document.activeElement !== $("#speed-range")) {
    const sp = Math.round((s.gcode_move.speed_factor || 1) * 100);
    $("#speed-range").value = sp;
    $("#speed-val").textContent = sp + "%";
  }
}

function renderTemp(sel, h, max) {
  const el = $(sel);
  if (!h) return;
  const now = h.temperature;
  const target = h.target || 0;
  $(".temp-now b", el).textContent = now == null ? "–" : Math.round(now);
  $(".temp-target b", el).textContent = target ? Math.round(target) + "°" : "uit";
  $(".temp-bar i", el).style.width = Math.min(100, ((now || 0) / max) * 100) + "%";
  el.classList.toggle("heating", target > 0);
}

// ---------------------------------------------------------------------
//  Camera
// ---------------------------------------------------------------------
function setCamera(on) {
  app.camOn = on;
  sendRaw({ t: "cam", on });
  $("#cam-toggle").textContent = on ? "Camera uit" : "Camera aan";
  $("#cam-placeholder").querySelector("span").textContent = on ? "Wachten op beeld…" : "Camera staat uit";
  if (!on) {
    const img = $("#cam-img");
    img.removeAttribute("src");
    if (app.camUrl) URL.revokeObjectURL(app.camUrl);
    app.camUrl = null;
    $("#cam-placeholder").hidden = false;
  }
}

function showFrame(blob) {
  if (!app.camOn) return;
  const url = URL.createObjectURL(blob);
  const img = $("#cam-img");
  img.onload = () => {
    if (app.camUrl && app.camUrl !== url) URL.revokeObjectURL(app.camUrl);
    app.camUrl = url;
  };
  img.src = url;
  $("#cam-placeholder").hidden = true;
  $("#cam-info").textContent = "Live · " + fmtClock(new Date());
}

// ---------------------------------------------------------------------
//  Acties
// ---------------------------------------------------------------------
async function gcode(script, quiet = false) {
  logConsole(script, "cmd");
  try {
    await rpc("printer.gcode.script", { script }, 120000);
    if (!quiet) toast("Uitgevoerd");
  } catch (e) {
    logConsole("!! " + e.message, "err");
    toast(e.message, true);
  }
}

async function call(method, params, okMsg) {
  try {
    await rpc(method, params);
    if (okMsg) toast(okMsg);
  } catch (e) {
    toast(e.message, true);
  }
}

function setTemp(heater, value) {
  const v = Math.max(0, Math.min(heater === "extruder" ? 300 : 110, Math.round(Number(value) || 0)));
  return gcode(`SET_HEATER_TEMPERATURE HEATER=${heater} TARGET=${v}`, true).then(() => toast(`${heater === "extruder" ? "Nozzle" : "Bed"} → ${v ? v + "°" : "uit"}`));
}

let tempSheetHeater = null;
function openTempSheet(heater) {
  tempSheetHeater = heater;
  const h = app.status[heater] || {};
  $("#temp-sheet-title").textContent = heater === "extruder" ? "Nozzle-temperatuur" : "Bed-temperatuur";
  $("#temp-sheet-value").value = Math.round(h.target || 0);
  const presets = heater === "extruder" ? [0, 190, 200, 215, 240] : [0, 50, 60, 70, 80];
  const chips = $("#temp-sheet-chips");
  chips.textContent = "";
  for (const p of presets) {
    const b = document.createElement("button");
    b.className = "chip";
    b.textContent = p ? p + "°" : "Uit";
    b.onclick = () => { $("#temp-sheet-value").value = p; };
    chips.appendChild(b);
  }
  openSheet($("#temp-sheet"));
}

function jog(dir) {
  const axis = dir[0];
  const sign = dir[1] === "-" ? -1 : 1;
  const dist = (sign * app.step).toFixed(2);
  const feed = axis === "Z" ? 600 : 6000;
  gcode(`G91\nG1 ${axis}${dist} F${feed}\nG90`, true);
}

// ---------------------------------------------------------------------
//  Bestanden
// ---------------------------------------------------------------------
async function loadFiles() {
  const list = $("#files-list");
  try {
    const files = await rpc("server.files.list", { root: "gcodes" });
    files.sort((a, b) => (b.modified || 0) - (a.modified || 0));
    list.textContent = "";
    for (const f of files) {
      const path = f.path || f.filename;
      if (!/\.gcode$/i.test(path)) continue;
      const li = document.createElement("li");
      const main = document.createElement("div");
      main.className = "f-main";
      const name = document.createElement("div");
      name.className = "f-name";
      name.textContent = baseName(path);
      const meta = document.createElement("div");
      meta.className = "f-meta";
      const when = f.modified ? new Date(f.modified * 1000).toLocaleString("nl-NL", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "";
      meta.textContent = [when, fmtSize(f.size)].filter(Boolean).join(" · ");
      main.append(name, meta);
      const btn = document.createElement("button");
      btn.className = "btn small primary";
      btn.textContent = "Print";
      btn.onclick = async () => {
        const st = (app.status.print_stats || {}).state;
        if (st === "printing" || st === "paused") return toast("Er loopt al een print", true);
        if (await confirmAction("Print starten?", baseName(path), "Start print")) {
          call("printer.print.start", { filename: path }, "Print gestart");
          showTab("home");
        }
      };
      li.append(main, btn);
      list.appendChild(li);
    }
    $("#files-empty").hidden = list.children.length > 0;
  } catch (e) {
    toast("Bestanden laden mislukt: " + e.message, true);
  }
}

// ---------------------------------------------------------------------
//  Console
// ---------------------------------------------------------------------
function logConsole(text, cls) {
  const log = $("#console-log");
  const line = document.createElement("div");
  if (cls) line.className = cls;
  line.textContent = (cls === "cmd" ? "› " : "") + text;
  log.appendChild(line);
  while (log.children.length > 300) log.firstChild.remove();
  log.scrollTop = log.scrollHeight;
}

// ---------------------------------------------------------------------
//  Schermen
// ---------------------------------------------------------------------
function showTab(name) {
  for (const t of $$(".tab")) t.hidden = t.dataset.tab !== name;
  for (const b of $$(".tabbar button")) b.classList.toggle("on", b.dataset.go === name);
  if (name === "files") loadFiles();
  window.scrollTo(0, 0);
}

function showLogin(err) {
  $("#app").hidden = true;
  $("#login").hidden = false;
  $("#login-relay").value = app.relayUrl;
  // Relay-veld alleen tonen als er nog geen adres is ingesteld.
  $("#relay-field").hidden = !!app.relayUrl && !err;
  $("#login-error").textContent = err || "";
}

function showApp() {
  $("#login").hidden = true;
  $("#app").hidden = false;
  updateConn();
  connect();
}

function logout() {
  app.token = null;
  store.set("ke.token", null);
  if (app.ws) try { app.ws.close(); } catch {}
  closeSheet();
  showLogin();
}

async function login(ev) {
  ev.preventDefault();
  const relay = ($("#login-relay").value || app.relayUrl).trim().replace(/\/+$/, "");
  const password = $("#login-password").value;
  if (!relay) {
    $("#relay-field").hidden = false;
    $("#login-error").textContent = "Vul het relay-adres in.";
    return;
  }
  $("#login-btn").disabled = true;
  $("#login-error").textContent = "";
  try {
    const res = await fetch(relay + "/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Inloggen mislukt (" + res.status + ")");
    app.relayUrl = relay;
    app.token = data.token;
    store.set("ke.relay", relay);
    store.set("ke.token", data.token);
    $("#login-password").value = "";
    showApp();
  } catch (e) {
    const msg = e instanceof TypeError ? "Kan de relay niet bereiken. Klopt het adres?" : e.message;
    $("#relay-field").hidden = false;
    $("#login-error").textContent = msg;
  } finally {
    $("#login-btn").disabled = false;
  }
}

// ---------------------------------------------------------------------
//  Events koppelen
// ---------------------------------------------------------------------
function bind() {
  $("#login-form").addEventListener("submit", login);

  for (const b of $$(".tabbar button")) b.onclick = () => showTab(b.dataset.go);

  $("#sheet-backdrop").onclick = () => { closeSheet(); confirmAction._cancel && confirmAction._cancel(); };
  for (const b of $$("[data-close]")) b.onclick = () => { closeSheet(); confirmAction._cancel && confirmAction._cancel(); };

  // Printopdracht
  $("#btn-pause").onclick = () => call("printer.print.pause", undefined, "Gepauzeerd");
  $("#btn-resume").onclick = () => call("printer.print.resume", undefined, "Hervat");
  $("#btn-cancel").onclick = async () => {
    if (await confirmAction("Print stoppen?", "De huidige print wordt geannuleerd. Dit kun je niet ongedaan maken.", "Stoppen")) {
      call("printer.print.cancel", undefined, "Print gestopt");
    }
  };

  // Camera
  $("#cam-toggle").onclick = () => setCamera(!app.camOn);

  // Temperaturen
  for (const el of $$(".temp")) el.onclick = () => openTempSheet(el.dataset.heater);
  for (const b of $$("[data-delta]")) {
    b.onclick = () => {
      const inp = $("#temp-sheet-value");
      inp.value = Math.max(0, (Number(inp.value) || 0) + Number(b.dataset.delta));
    };
  }
  $("#temp-sheet-ok").onclick = () => {
    const v = $("#temp-sheet-value").value;
    closeSheet();
    setTemp(tempSheetHeater, v);
  };
  for (const c of $$("[data-preheat]")) {
    c.onclick = () => {
      const [n, b] = c.dataset.preheat.split(",").map(Number);
      gcode(`SET_HEATER_TEMPERATURE HEATER=extruder TARGET=${n}\nSET_HEATER_TEMPERATURE HEATER=heater_bed TARGET=${b}`, true)
        .then(() => toast(n ? `Voorverwarmen: ${c.textContent} (${n}° / ${b}°)` : "Verwarming uit"));
    };
  }

  // Bewegen
  for (const b of $$("#step-seg button")) {
    b.onclick = () => {
      app.step = Number(b.dataset.step);
      for (const x of $$("#step-seg button")) x.classList.toggle("on", x === b);
    };
  }
  for (const b of $$("[data-jog]")) b.onclick = () => jog(b.dataset.jog);
  for (const b of $$("[data-gcode]")) b.onclick = () => gcode(b.dataset.gcode);
  for (const b of $$("[data-extrude]")) {
    b.onclick = () => {
      const t = (app.status.extruder || {}).temperature || 0;
      if (t < 170) return toast("Nozzle is nog te koud (" + Math.round(t) + "°)", true);
      gcode(`M83\nG1 E${b.dataset.extrude} F300`);
    };
  }
  $("#fan-range").oninput = (e) => { $("#fan-val").textContent = e.target.value + "%"; };
  $("#fan-range").onchange = (e) => gcode(`M106 S${Math.round(e.target.value * 2.55)}`, true);
  $("#speed-range").oninput = (e) => { $("#speed-val").textContent = e.target.value + "%"; };
  $("#speed-range").onchange = (e) => gcode(`M220 S${e.target.value}`, true);
  $("#btn-estop").onclick = async () => {
    if (await confirmAction("Noodstop?", "Klipper stopt direct alles. Daarna moet de firmware opnieuw gestart worden.", "Noodstop")) {
      call("printer.emergency_stop", undefined, "Noodstop gegeven");
    }
  };

  // Bestanden
  $("#files-refresh").onclick = loadFiles;

  // Console
  $("#console-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const cmd = $("#console-cmd").value.trim();
    if (!cmd) return;
    $("#console-cmd").value = "";
    gcode(cmd, true);
  });

  // Instellingen
  $("#settings-btn").onclick = () => {
    $("#settings-relay").value = app.relayUrl;
    $("#settings-info").textContent = app.printer ? "Printer is verbonden met de relay." : "Printer is nu niet verbonden.";
    openSheet($("#settings-sheet"));
  };
  $("#settings-save").onclick = () => {
    const v = $("#settings-relay").value.trim().replace(/\/+$/, "");
    if (v && v !== app.relayUrl) {
      app.relayUrl = v;
      store.set("ke.relay", v);
      if (app.ws) try { app.ws.close(); } catch {}
      // Ander relay-adres = ander token nodig.
      logout();
      return;
    }
    closeSheet();
  };
  $("#logout-btn").onclick = logout;

  // Camera uit als de app op de achtergrond gaat (scheelt data & quota)
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      if (app.camOn) sendRaw({ t: "cam", on: false });
    } else {
      if (app.camOn) sendRaw({ t: "cam", on: true });
      if (app.token && !app.ws) { app.retry = 0; connect(); }
    }
  });
  window.addEventListener("online", () => { if (app.token && !app.ws) { app.retry = 0; connect(); } });
}

// ---------------------------------------------------------------------
//  Start
// ---------------------------------------------------------------------
bind();
if (app.token && app.relayUrl) showApp();
else showLogin();

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
