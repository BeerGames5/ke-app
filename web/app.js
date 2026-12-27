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

const FAN = "output_pin fan0";             // printkopventilator op de KE
const PARAMS = "gcode_macro PRINTER_PARAM"; // bevat fan0_min

const SUBSCRIBE = {
  webhooks: ["state", "state_message"],
  print_stats: ["state", "filename", "print_duration", "total_duration", "message", "info"],
  virtual_sdcard: ["progress", "is_active", "file_position", "layer", "layer_count"],
  display_status: ["progress"],
  extruder: ["temperature", "target", "power", "pressure_advance"],
  heater_bed: ["temperature", "target", "power"],
  [FAN]: ["value"],
  [PARAMS]: ["fan0_min"],
  toolhead: ["position", "homed_axes", "max_velocity", "max_accel", "max_accel_to_decel", "square_corner_velocity"],
  gcode_move: ["speed_factor", "extrude_factor", "homing_origin"],
  motion_report: ["live_position"],
  bed_mesh: ["probed_matrix", "profile_name"],
  exclude_object: null,
  "filament_switch_sensor filament_sensor": null,
  "temperature_sensor mcu_temp": ["temperature"],
  configfile: ["save_config_pending"],
};

const STATE_LABEL = {
  standby: "Klaar om te printen", printing: "Bezig met printen", paused: "Gepauzeerd",
  complete: "Print is klaar", cancelled: "Print gestopt", error: "Print mislukt",
};
const TITLES = { home: "Printer", control: "Bedienen", tune: "Afstellen", files: "Bestanden", console: "Console" };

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
  fileReqs: new Map(),
  nextId: 1,
  retry: 0,
  retryTimer: null,
  failedOpens: 0,
  camOn: false,
  camUrl: null,
  step: 10,
  files: [],
  filesLoaded: false,
  src: "printer",
  jobFile: null,
};

// ---------------------------------------------------------------------
//  Kleine hulpjes
// ---------------------------------------------------------------------
function toast(msg, isErr = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.toggle("err", isErr);
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.hidden = true; }, isErr ? 3500 : 2000);
}

function fmtDuration(sec) {
  if (sec == null || !isFinite(sec) || sec < 0) return "–";
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h > 0) return `${h}u ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m} min`;
  return `${sec} s`;
}

const fmtClock = (d) => d.toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" });

function fmtSize(bytes) {
  if (bytes == null) return "";
  if (bytes >= 1048576) return (bytes / 1048576).toFixed(1).replace(".", ",") + " MB";
  return Math.max(1, Math.round(bytes / 1024)) + " kB";
}

function fmtWhen(sec) {
  if (!sec) return "";
  const d = new Date(sec * 1000);
  const days = Math.floor((startOfDay(new Date()) - startOfDay(d)) / 86400000);
  if (days <= 0) return "vandaag " + fmtClock(d);
  if (days === 1) return "gisteren";
  if (days < 7) return days + " dagen geleden";
  return d.toLocaleDateString("nl-NL", { day: "numeric", month: "short", year: days > 300 ? "numeric" : undefined });
}
function startOfDay(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; }

// Bestandsnaam leesbaar maken: map, extensie en "CE3V3KE_" weg.
function niceName(path) {
  return String(path || "").split("/").pop().replace(/\.gcode$/i, "").replace(/^CE3V3KE_\s*-?\s*/i, "").replace(/_+/g, " ").trim() || path;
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

// Waarde vasthouden die de gebruiker net heeft ingesteld, tot de printer
// hem bevestigt (of tot de tijd om is). Voorkomt terugspringende sliders.
const holds = {};
function hold(key, value, ms = 6000) { holds[key] = { value, until: Date.now() + ms }; }
function held(key, actual, tolerance = 0.5) {
  const h = holds[key];
  if (!h) return actual;
  if (Date.now() > h.until || (actual != null && Math.abs(actual - h.value) <= tolerance)) {
    delete holds[key];
    return actual;
  }
  return h.value;
}

// Knop laat zien dat hij bezig is tot de printer antwoordt.
async function busy(btn, promise) {
  if (btn) btn.classList.add("busy");
  try { return await promise; } finally { if (btn) btn.classList.remove("busy"); }
}

// ---------------------------------------------------------------------
//  Onderschuivers & bevestigen
// ---------------------------------------------------------------------
let openSheetEl = null;
let sheetCancel = null;

function openSheet(el, onCancel) {
  closeSheet();
  openSheetEl = el;
  sheetCancel = onCancel || null;
  $("#backdrop").hidden = false;
  el.hidden = false;
}

function closeSheet(cancelled = false) {
  if (openSheetEl) openSheetEl.hidden = true;
  openSheetEl = null;
  $("#backdrop").hidden = true;
  const c = sheetCancel;
  sheetCancel = null;
  if (cancelled && c) c();
}

function confirmAction(title, text, okLabel) {
  return new Promise((resolve) => {
    $("#confirm-title").textContent = title;
    $("#confirm-text").textContent = text;
    $("#confirm-ok").textContent = okLabel;
    openSheet($("#confirm-sheet"), () => resolve(false));
    $("#confirm-ok").onclick = () => { closeSheet(); resolve(true); };
  });
}

// ---------------------------------------------------------------------
//  Verbinding met de relay
// ---------------------------------------------------------------------
function connect() {
  clearTimeout(app.retryTimer);
  if (!app.relayUrl || !app.token) return showLogin();
  if (app.ws && app.ws.readyState <= WebSocket.OPEN) return;

  setConn("wait", "Verbinden…");
  let ws;
  try {
    ws = new WebSocket(app.relayUrl.replace(/^http/i, "ws") + "/ws/client", ["ke-v1", "tok." + app.token]);
  } catch {
    setConn("bad", "Ongeldig relay-adres");
    return;
  }
  ws.binaryType = "arraybuffer";
  app.ws = ws;

  ws.onopen = () => {
    app.wsOpen = true;
    app.retry = 0;
    app.failedOpens = 0;
    if (app.camOn) sendRaw({ t: "cam", on: true });
  };
  ws.onmessage = (ev) => {
    if (typeof ev.data !== "string") return onBinary(new Uint8Array(ev.data));
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    onRelayMessage(m);
  };
  ws.onclose = () => {
    const wasOpen = app.wsOpen;
    app.wsOpen = false;
    app.ws = null;
    failPending("Verbinding verbroken");
    if (!wasOpen) app.failedOpens++;
    updateConn();
    scheduleReconnect();
    if (app.failedOpens >= 2) checkToken();
  };
}

function scheduleReconnect() {
  if (!app.token) return;
  clearTimeout(app.retryTimer);
  app.retryTimer = setTimeout(connect, Math.min(15000, 600 * 2 ** app.retry++));
}

async function checkToken() {
  try {
    const res = await fetch(app.relayUrl + "/api/check", { headers: { Authorization: "Bearer " + app.token } });
    if (res.status === 401) {
      toast("Je bent uitgelogd. Log opnieuw in.", true);
      logout();
    }
  } catch { /* geen internet: gewoon opnieuw proberen */ }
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
    if (!sendRaw({ t: "rpc", m: msg })) return reject(new Error("Geen verbinding met de printer"));
    const timer = setTimeout(() => {
      app.pending.delete(id);
      reject(new Error("De printer reageert niet"));
    }, timeoutMs);
    app.pending.set(id, { resolve, reject, timer });
  });
}

// Klein bestand (thumbnail) ophalen via ke-bridge.
function fetchFile(path) {
  return new Promise((resolve, reject) => {
    const id = app.nextId++;
    if (!sendRaw({ t: "file", id, path })) return reject(new Error("Geen verbinding"));
    const timer = setTimeout(() => { app.fileReqs.delete(id); reject(new Error("Time-out")); }, 20000);
    app.fileReqs.set(id, { resolve, reject, timer, path });
  });
}

function failPending(reason) {
  for (const map of [app.pending, app.fileReqs]) {
    for (const [id, p] of map) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
      map.delete(id);
    }
  }
}

function onBinary(buf) {
  if (buf[0] === 1) return showFrame(new Blob([buf.subarray(1)], { type: "image/jpeg" }));
  if (buf[0] === 2 && buf.length >= 3) {
    const hlen = (buf[1] << 8) | buf[2];
    let head;
    try { head = JSON.parse(new TextDecoder().decode(buf.subarray(3, 3 + hlen))); } catch { return; }
    const req = app.fileReqs.get(head.id);
    if (!req) return;
    app.fileReqs.delete(head.id);
    clearTimeout(req.timer);
    if (head.error) req.reject(new Error(head.error));
    else {
      const blob = new Blob([buf.subarray(3 + hlen)], { type: /\.png$/i.test(req.path) ? "image/png" : "image/jpeg" });
      blob.head = head;
      req.resolve(blob);
    }
  }
}

function onRelayMessage(m) {
  switch (m.t) {
    case "push":
      if (window.onPushMessage) onPushMessage(m);
      break;
    case "hello":
      if (window.pushSync) pushSync();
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
      onRpc(m.m || {});
      break;
  }
}

function onRpc(msg) {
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
      scheduleRender();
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
      app.filesLoaded = false;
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
    if (window.onSubscribed) onSubscribed();
  } catch (e) {
    console.warn("subscribe", e);
  }
}

// ---------------------------------------------------------------------
//  Weergave
// ---------------------------------------------------------------------
function setConn(kind, text) {
  const el = $("#conn");
  el.classList.toggle("ok", kind === "ok");
  el.classList.toggle("bad", kind === "bad");
  $("#conn-text").textContent = text;
}

function updateConn() {
  let msg = "";
  if (!app.wsOpen) {
    setConn("bad", "Geen verbinding");
    msg = "Geen verbinding met de relay. De app probeert het opnieuw.";
  } else if (!app.printer) {
    setConn("bad", "Printer offline");
    msg = "De printer is niet verbonden. Staat hij aan en heeft hij wifi?";
  } else if (!app.moonraker) {
    setConn("wait", "Moonraker start op…");
    msg = "De printer is online, maar Moonraker reageert nog niet.";
  } else if (app.klippy && app.klippy !== "ready") {
    setConn("wait", "Klipper: " + app.klippy);
    msg = "Klipper is niet klaar (" + app.klippy + "). Herstart de printer als dit zo blijft.";
  } else {
    setConn("ok", "Online");
  }
  const b = $("#banner");
  b.textContent = msg;
  b.hidden = !msg;
}

let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; render(); });
}

function render() {
  const s = app.status;
  const ps = s.print_stats || {};
  const state = ps.state || "standby";
  const active = state === "printing" || state === "paused";

  // --- printopdracht
  const progress = Math.max(0, Math.min(1, (s.virtual_sdcard && s.virtual_sdcard.progress) || (s.display_status && s.display_status.progress) || 0));
  const showPct = active || state === "complete";
  const shown = state === "complete" ? 1 : progress;
  const job = $("#job");
  job.classList.toggle("active", active);
  job.classList.toggle("done", state === "complete");
  $("#job-pct").textContent = Math.floor(shown * 100);
  $("#job-bar").style.width = (shown * 100).toFixed(2) + "%";
  $("#model-fill").style.clipPath = `inset(${((1 - (showPct ? shown : 1)) * 100).toFixed(1)}% 0 0 0)`;
  $("#job-state").textContent = STATE_LABEL[state] || state;
  const file = ps.filename && (active || state === "complete") ? ps.filename : app.lastJob;
  job.classList.toggle("empty", !file);
  $("#job-file").textContent = file ? niceName(file) : "Ender 3 V3 KE";
  $("#btn-again").hidden = !file;

  const dur = ps.print_duration;
  let when = STATE_LABEL[state], sub = "";
  if (state === "complete") sub = "in " + fmtDuration(dur);
  else if (active) {
    // Begin vooral op de schatting van de slicer, later op het echte tempo.
    const est = app.jobMeta && app.jobMeta.estimated_time;
    const own = progress > 0.01 && dur > 0 ? dur / progress - dur : null;
    const left = own == null ? (est ? Math.max(0, est - (dur || 0)) : null) : est ? own * progress + Math.max(0, est - dur) * (1 - progress) : own;
    if (left == null) when = "Begint", sub = "";
    else if (state === "paused") sub = "nog " + fmtDuration(left);
    else { when = "nog " + fmtDuration(left); sub = "klaar om " + fmtClock(new Date(Date.now() + left * 1000)); }
  }
  $("#job-left").textContent = when;
  $("#job-eta").textContent = sub;
  $("#btn-pause").hidden = state !== "printing";
  $("#btn-resume").hidden = state !== "paused";

  if ((file || null) !== app.jobFile) {
    app.jobFile = file || null;
    setModelImage(app.jobFile);
    app.jobMeta = null;
    if (app.jobFile) { const f = app.jobFile; getMeta(f).then((m) => { if (app.jobFile === f) app.jobMeta = m; }); }
  }
  if (window.renderExtras) renderExtras(state, active, shown);

  // --- temperaturen
  renderHeater("#h-extruder", "extruder");
  renderHeater("#h-bed", "heater_bed");

  // --- positie
  const pos = (s.toolhead && s.toolhead.position) || [];
  const homed = (s.toolhead && s.toolhead.homed_axes) || "";
  const f = (v) => (v == null ? "–" : v.toFixed(1).replace(".", ","));
  const bs = $$("#pos-line b");
  bs[0].textContent = f(pos[0]); bs[1].textContent = f(pos[1]); bs[2].textContent = f(pos[2]);
  const he = $("#homed");
  he.textContent = homed === "xyz" ? "gehomed" : homed ? "gehomed: " + homed.toUpperCase() : "niet gehomed";

  // --- ventilator & snelheid (niet overschrijven terwijl je schuift)
  if (Date.now() - sliderTouched > 1200) {
    if (s[FAN]) {
      const pct = held("fan", fanPercent(), 3);
      $("#fan-range").value = pct;
      $("#fan-val").textContent = pct + "%";
    }
    if (s.gcode_move) {
      const sp = held("speed", Math.round((s.gcode_move.speed_factor || 1) * 100), 1);
      $("#speed-range").value = sp;
      $("#speed-val").textContent = sp + "%";
    }
  }

  paintRanges();

  const t = (s.extruder || {}).temperature || 0;
  $("#extrude-hint").textContent = t >= 170 ? `Nozzle is ${Math.round(t)} °C, klaar om te extruderen.` : `De nozzle moet minstens 170 °C zijn (nu ${Math.round(t)} °C).`;
}

// Het gevulde deel van een schuif.
function paintRanges() {
  for (const el of $$('input[type="range"]')) el.style.setProperty("--p", ((el.value - el.min) / Math.max(1, el.max - el.min)) * 100 + "%");
}

// De KE stuurt de ventilator met een minimum (fan0_min). Omrekenen naar
// het percentage dat je met M106 instelt, zodat de slider klopt.
function fanPercent() {
  const v = (app.status[FAN] || {}).value || 0;
  if (v <= 0) return 0;
  const min = (app.status[PARAMS] || {}).fan0_min ?? 0;
  const raw = v * 255;
  const tmp = min >= 255 ? 255 : ((raw - min) * 255) / (255 - min);
  return Math.max(0, Math.min(100, Math.round((tmp / 255) * 100)));
}

function renderHeater(sel, key) {
  const h = app.status[key];
  if (!h) return;
  const el = $(sel);
  const target = held("t:" + key, Math.round(h.target || 0), 0.5);
  $(".h-now b", el).textContent = h.temperature == null ? "–" : Math.round(h.temperature);
  $(".h-target", el).textContent = target ? `van ${target}°` : "uit";
  el.classList.toggle("on", target > 0);
}

// ---------------------------------------------------------------------
//  Voorvertoningen (thumbnails) van gcode-bestanden
// ---------------------------------------------------------------------
const metaCache = new Map();
const thumbUrls = new Map();
let thumbCachePromise = null;
function thumbCache() {
  if (!thumbCachePromise) thumbCachePromise = ("caches" in window ? caches.open("ke-thumbs") : Promise.reject()).catch(() => null);
  return thumbCachePromise;
}

const queue = [];
let running = 0;
function enqueue(job) {
  return new Promise((resolve, reject) => {
    queue.push({ job, resolve, reject });
    pump();
  });
}
function pump() {
  while (running < 3 && queue.length) {
    const { job, resolve, reject } = queue.shift();
    running++;
    job().then(resolve, reject).finally(() => { running--; pump(); });
  }
}

async function getMeta(path) {
  if (metaCache.has(path)) return metaCache.get(path);
  const p = rpc("server.files.metadata", { filename: path }).catch(() => null);
  metaCache.set(path, p);
  const res = await p;
  if (!res) metaCache.delete(path);
  return res;
}

// Geeft een blob-URL van de voorvertoning terug (of null).
async function thumbFor(path, modified) {
  const key = path + "|" + (modified || "");
  if (thumbUrls.has(key)) return thumbUrls.get(key);
  const promise = (async () => {
    const cache = await thumbCache();
    const req = new Request(location.origin + "/__thumb/" + encodeURIComponent(key));
    if (cache) {
      const hit = await cache.match(req);
      if (hit) return URL.createObjectURL(await hit.blob());
    }
    const meta = await enqueue(() => getMeta(path));
    const thumbs = (meta && meta.thumbnails) || [];
    if (!thumbs.length) return null;
    const pick = thumbs.filter((t) => t.width >= 96).sort((a, b) => a.width - b.width)[0] || thumbs.sort((a, b) => b.width - a.width)[0];
    const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : "";
    const blob = await enqueue(() => fetchFile(dir + pick.relative_path));
    if (cache) cache.put(req, new Response(blob)).catch(() => {});
    return URL.createObjectURL(blob);
  })().catch(() => null);
  thumbUrls.set(key, promise);
  const url = await promise;
  if (!url) thumbUrls.delete(key);
  return url;
}

async function setModelImage(path) {
  const img = $("#model-img");
  const ghost = $("#model-ghost");
  img.removeAttribute("src");
  ghost.removeAttribute("src");
  if (!path) return;
  const f = app.files.find((x) => x.path === path);
  const url = await thumbFor(path, f && f.modified);
  if (url && app.jobFile === path) {
    img.src = url;
    ghost.src = url;
  }
}

// ---------------------------------------------------------------------
//  Camera
// ---------------------------------------------------------------------
function setCamera(on) {
  app.camOn = on;
  sendRaw({ t: "cam", on });
  const t = $("#cam-toggle");
  t.setAttribute("aria-checked", String(on));
  $("#cam-view").hidden = !on;
  $("#cam-msg").hidden = false;
  $("#cam-msg").textContent = "Wachten op beeld…";
  clearTimeout(setCamera._t);
  if (on) {
    setCamera._t = setTimeout(() => {
      if (!app.camUrl) $("#cam-msg").textContent = "Geen beeld. Is er een USB-camera op de printer aangesloten?";
    }, 6000);
  } else {
    $("#cam-img").removeAttribute("src");
    if (app.camUrl) URL.revokeObjectURL(app.camUrl);
    app.camUrl = null;
  }
}

function showFrame(blob) {
  if (!app.camOn) return;
  const url = URL.createObjectURL(blob);
  const img = $("#cam-img");
  const prev = app.camUrl;
  img.onload = () => { if (prev && prev !== url) URL.revokeObjectURL(prev); };
  img.src = url;
  app.camUrl = url;
  $("#cam-msg").hidden = true;
}

// ---------------------------------------------------------------------
//  Acties
// ---------------------------------------------------------------------
async function gcode(script, btn, timeoutMs = 120000) {
  logConsole(script, "cmd");
  try {
    await busy(btn, rpc("printer.gcode.script", { script }, timeoutMs));
    return true;
  } catch (e) {
    logConsole("!! " + e.message, "err");
    toast(e.message, true);
    return false;
  }
}

async function call(method, params, okMsg, btn) {
  try {
    await busy(btn, rpc(method, params));
    if (okMsg) toast(okMsg);
  } catch (e) {
    toast(e.message, true);
  }
}

function setTemp(heater, value) {
  const v = Math.max(0, Math.min(heater === "extruder" ? 300 : 110, Math.round(Number(value) || 0)));
  hold("t:" + heater, v);
  render();
  return gcode(`SET_HEATER_TEMPERATURE HEATER=${heater} TARGET=${v}`);
}

let tempHeater = null;
function openTempSheet(heater) {
  tempHeater = heater;
  const h = app.status[heater] || {};
  $("#temp-title").textContent = heater === "extruder" ? "Nozzle-temperatuur" : "Bedtemperatuur";
  $("#temp-value").value = held("t:" + heater, Math.round(h.target || 0));
  const presets = heater === "extruder" ? [0, 200, 215, 230, 240] : [0, 55, 60, 70, 80];
  const chips = $("#temp-chips");
  chips.textContent = "";
  for (const p of presets) {
    const b = document.createElement("button");
    b.className = "chip";
    b.textContent = p ? p + " °C" : "Uit";
    b.onclick = () => { $("#temp-value").value = p; };
    chips.appendChild(b);
  }
  openSheet($("#temp-sheet"));
}

async function jog(dir, btn) {
  const axis = dir[0];
  if (!String((app.status.toolhead || {}).homed_axes || "").includes(axis.toLowerCase())) return toast("Eerst homen, anders weet de printer niet waar hij is", true);
  const dist = ((dir[1] === "-" ? -1 : 1) * app.step).toFixed(2);
  const feed = axis === "Z" ? 600 : 6000;
  const ok = await gcode(`G91\nG1 ${axis}${dist} F${feed}\nG90`, btn);
  if (!ok) gcode("G90");              // na een fout slaat Klipper de G90 over
  return ok;
}

let sliderTouched = 0;

// ---------------------------------------------------------------------
//  Bestanden
// ---------------------------------------------------------------------
async function loadFiles(force = false) {
  if (app.filesLoaded && !force) return renderFiles();
  try {
    const list = await rpc("server.files.list", { root: "gcodes" }, 30000);
    app.files = list
      .map((f) => ({ path: f.path || f.filename, modified: f.modified, size: f.size }))
      .filter((f) => /\.gcode$/i.test(f.path) && !f.path.split("/").some((p) => p.startsWith(".")) && !/System Volume Information/i.test(f.path))
      .sort((a, b) => (b.modified || 0) - (a.modified || 0));
    app.filesLoaded = true;
    renderFiles();
  } catch (e) {
    $("#files-empty").textContent = "Bestanden laden lukte niet: " + e.message;
    $("#files-empty").hidden = false;
  }
}

const isUsb = (p) => /^USB\//i.test(p);

const thumbObserver = "IntersectionObserver" in window ? new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    thumbObserver.unobserve(e.target);
    loadRowThumb(e.target);
  }
}, { rootMargin: "200px" }) : null;

async function loadRowThumb(li) {
  const url = await thumbFor(li.dataset.path, li.dataset.modified);
  if (!url) return;
  const box = $(".f-thumb", li);
  const img = document.createElement("img");
  img.alt = "";
  img.src = url;
  box.appendChild(img);
}

function renderFiles() {
  const usb = app.files.filter((f) => isUsb(f.path));
  const local = app.files.filter((f) => !isUsb(f.path));
  $("#cnt-printer").textContent = local.length;
  $("#cnt-usb").textContent = usb.length;
  const q = $("#files-search").value.trim().toLowerCase();
  const shown = (app.src === "usb" ? usb : local).filter((f) => !q || niceName(f.path).toLowerCase().includes(q));

  const list = $("#files-list");
  list.textContent = "";
  for (const f of shown.slice(0, 300)) {
    const li = document.createElement("li");
    li.dataset.path = f.path;
    li.dataset.modified = f.modified || "";
    const thumb = document.createElement("div");
    thumb.className = "f-thumb";
    const main = document.createElement("div");
    main.className = "f-main";
    const name = document.createElement("div");
    name.className = "f-name";
    name.textContent = niceName(f.path);
    const meta = document.createElement("div");
    meta.className = "f-meta";
    const when = document.createElement("span");
    when.textContent = fmtWhen(f.modified);
    const size = document.createElement("span");
    size.textContent = fmtSize(f.size);
    meta.append(when, size);
    main.append(name, meta);
    li.append(thumb, main);
    li.onclick = () => openFileSheet(f);
    list.appendChild(li);
    if (thumbObserver) thumbObserver.observe(li);
  }
  list.hidden = shown.length === 0;
  const empty = $("#files-empty");
  empty.hidden = shown.length > 0;
  if (!shown.length) {
    empty.textContent = q ? `Niets gevonden voor "${q}".`
      : app.src === "usb" ? "Geen gcode op de USB-stick. Zit de stick in de printer?"
      : "Nog geen bestanden op de printer. Stuur er een vanuit je slicer.";
  }
}

async function openFileSheet(f) {
  const sheetThumb = $("#fs-thumb");
  $("img", sheetThumb)?.remove();
  $("#fs-name").textContent = niceName(f.path);
  $("#fs-where").textContent = (isUsb(f.path) ? "USB-stick" : "Printer") + ", " + fmtWhen(f.modified) + ", " + fmtSize(f.size);
  const dl = $("#fs-meta");
  dl.textContent = "";
  openSheet($("#file-sheet"));

  $("#fs-view").onclick = () => { closeSheet(); openFullView(f.path, f.modified, false); };
  $("#fs-print").onclick = async () => {
    const st = (app.status.print_stats || {}).state;
    if (st === "printing" || st === "paused") return toast("Er loopt al een print", true);
    const ok = await busy($("#fs-print"), rpc("printer.print.start", { filename: f.path }).then(() => true, (e) => { toast(e.message, true); return false; }));
    if (ok) {
      closeSheet();
      toast("Print gestart");
      showTab("home");
    }
  };

  const [meta, url] = await Promise.all([enqueue(() => getMeta(f.path)), thumbFor(f.path, f.modified)]);
  if (url && openSheetEl === $("#file-sheet")) {
    const img = document.createElement("img");
    img.alt = "";
    img.src = url;
    sheetThumb.appendChild(img);
  }
  if (meta) {
    const rows = [
      ["Printtijd", meta.estimated_time ? fmtDuration(meta.estimated_time) : null],
      ["Filament", meta.filament_weight_total ? Math.round(meta.filament_weight_total) + " g" : meta.filament_total ? (meta.filament_total / 1000).toFixed(1).replace(".", ",") + " m" : null],
      ["Laaghoogte", meta.layer_height ? String(meta.layer_height).replace(".", ",") + " mm" : null],
      ["Hoogte", meta.object_height ? Math.round(meta.object_height) + " mm" : null],
    ];
    for (const [k, v] of rows) {
      if (!v) continue;
      const div = document.createElement("div");
      const dt = document.createElement("dt");
      const dd = document.createElement("dd");
      dt.textContent = k;
      dd.textContent = v;
      div.append(dt, dd);
      dl.appendChild(div);
    }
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
  $("#title").textContent = TITLES[name];
  $("#app").dataset.view = name;
  if (name === "files") loadFiles();
  if (window.onTab) onTab(name);
  window.scrollTo(0, 0);
}

function showLogin(err) {
  $("#app").hidden = true;
  $("#login").hidden = false;
  $("#login-relay").value = app.relayUrl;
  $("#relay-field").hidden = !!app.relayUrl && !err;
  $("#login-error").textContent = err || "";
}

function showApp() {
  $("#login").hidden = true;
  $("#app").hidden = false;
  if (!$("#app").dataset.view) $("#app").dataset.view = "home";
  updateConn();
  connect();
}

async function logout() {
  if (window.pushOff) await Promise.race([pushOff().catch(() => {}), new Promise((r) => setTimeout(r, 1500))]);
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
    if (!res.ok) throw new Error(data.error || "Inloggen lukte niet (" + res.status + ")");
    app.relayUrl = relay;
    app.token = data.token;
    store.set("ke.relay", relay);
    store.set("ke.token", data.token);
    $("#login-password").value = "";
    showApp();
  } catch (e) {
    $("#relay-field").hidden = false;
    $("#login-error").textContent = e instanceof TypeError ? "De relay is niet bereikbaar. Klopt het adres?" : e.message;
  } finally {
    $("#login-btn").disabled = false;
  }
}

// ---------------------------------------------------------------------
//  Events
// ---------------------------------------------------------------------
function bind() {
  // Zorgt dat :active direct werkt op iOS (anders reageren knoppen traag).
  document.addEventListener("touchstart", () => {}, { passive: true });

  $("#login-form").addEventListener("submit", login);
  for (const b of $$(".tabbar button")) b.onclick = () => showTab(b.dataset.go);
  $("#backdrop").onclick = () => closeSheet(true);
  for (const b of $$("[data-close]")) b.onclick = () => closeSheet(true);

  // Printopdracht
  $("#btn-pause").onclick = (e) => call("printer.print.pause", undefined, "Print gepauzeerd", e.currentTarget);
  $("#btn-resume").onclick = (e) => call("printer.print.resume", undefined, "Print hervat", e.currentTarget);
  $("#btn-cancel").onclick = async () => {
    if (await confirmAction("Print stoppen?", "De print wordt afgebroken. Dit kun je niet ongedaan maken.", "Print stoppen")) {
      call("printer.print.cancel", undefined, "Print gestopt");
    }
  };
  $("#btn-choose").onclick = () => showTab("files");
  $("#btn-again").onclick = () => app.jobFile && openFileSheet({ path: app.jobFile, ...(app.jobMeta || {}) });
  document.addEventListener("input", (e) => { if (e.target.type === "range") paintRanges(); });

  // Camera
  $("#cam-toggle").onclick = () => setCamera(!app.camOn);

  // Temperaturen
  for (const el of $$(".heater")) el.onclick = () => openTempSheet(el.dataset.heater);
  for (const b of $$("[data-delta]")) {
    b.onclick = () => {
      const inp = $("#temp-value");
      inp.value = Math.max(0, (Number(inp.value) || 0) + Number(b.dataset.delta));
    };
  }
  $("#temp-ok").onclick = () => {
    const v = $("#temp-value").value;
    closeSheet();
    setTemp(tempHeater, v);
  };
  for (const c of $$("[data-preheat]")) {
    c.onclick = async () => {
      const [n, b] = c.dataset.preheat.split(",").map(Number);
      hold("t:extruder", n);
      hold("t:heater_bed", b);
      render();
      c.classList.add("sent");
      setTimeout(() => c.classList.remove("sent"), 900);
      await gcode(`SET_HEATER_TEMPERATURE HEATER=extruder TARGET=${n}\nSET_HEATER_TEMPERATURE HEATER=heater_bed TARGET=${b}`);
    };
  }

  // Bewegen
  for (const b of $$("#step-seg button")) {
    b.onclick = () => {
      app.step = Number(b.dataset.step);
      for (const x of $$("#step-seg button")) x.classList.toggle("on", x === b);
    };
  }
  for (const b of $$("[data-jog]")) b.onclick = (e) => jog(b.dataset.jog, e.currentTarget);
  for (const b of $$("[data-gcode]")) b.onclick = (e) => gcode(b.dataset.gcode, e.currentTarget);
  for (const b of $$("[data-extrude]")) {
    b.onclick = (e) => {
      const t = (app.status.extruder || {}).temperature || 0;
      if (t < 170) return toast(`De nozzle is te koud (${Math.round(t)} °C). Verwarm eerst tot minstens 170 °C.`, true);
      gcode(`M83\nG1 E${b.dataset.extrude} F300`, e.currentTarget);
    };
  }

  // Sliders: tonen wat je instelt, pas versturen als je loslaat
  const fan = $("#fan-range");
  fan.oninput = () => { sliderTouched = Date.now(); $("#fan-val").textContent = fan.value + "%"; };
  fan.onchange = () => {
    sliderTouched = Date.now();
    const pct = Number(fan.value);
    hold("fan", pct);
    gcode(pct ? `M106 S${Math.round(pct * 2.55)}` : "M107");
  };
  const speed = $("#speed-range");
  speed.oninput = () => { sliderTouched = Date.now(); $("#speed-val").textContent = speed.value + "%"; };
  speed.onchange = () => {
    sliderTouched = Date.now();
    hold("speed", Number(speed.value));
    gcode(`M220 S${speed.value}`);
  };

  $("#btn-estop").onclick = async () => {
    if (await confirmAction("Noodstop geven?", "Klipper stopt meteen alle motoren en verwarming. Daarna moet je de printer herstarten.", "Noodstop")) {
      call("printer.emergency_stop", undefined, "Noodstop gegeven");
    }
  };

  // Bestanden
  for (const b of $$("#src-seg button")) {
    b.onclick = () => {
      app.src = b.dataset.src;
      for (const x of $$("#src-seg button")) x.classList.toggle("on", x === b);
      renderFiles();
    };
  }
  $("#files-search").oninput = () => renderFiles();

  // Console
  $("#console-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const cmd = $("#console-cmd").value.trim();
    if (!cmd) return;
    $("#console-cmd").value = "";
    gcode(cmd);
  });

  // Instellingen
  $("#settings-btn").onclick = () => {
    $("#settings-relay").value = app.relayUrl;
    $("#settings-info").textContent = app.printer ? "De printer is verbonden met de relay." : "De printer is nu niet verbonden.";
    if (window.pushSync) pushSync();
    openSheet($("#settings-sheet"));
  };
  $("#settings-save").onclick = () => {
    const v = $("#settings-relay").value.trim().replace(/\/+$/, "");
    if (v && v !== app.relayUrl) {
      app.relayUrl = v;
      store.set("ke.relay", v);
      logout(); // ander relay-adres = opnieuw inloggen
      return;
    }
    closeSheet();
  };
  $("#logout-btn").onclick = () => logout();

  // Camera uit als de app naar de achtergrond gaat; opnieuw verbinden bij terugkomst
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
function start() {
  bind();
  bindExtras();
  if (app.token && app.relayUrl) showApp();
  else showLogin();
}
document.addEventListener("DOMContentLoaded", start);

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
