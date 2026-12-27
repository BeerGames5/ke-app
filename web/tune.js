"use strict";

// =====================================================================
//  Live 3D-model, temperatuurgrafiek en het tabblad Afstellen
// =====================================================================

const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
};
const nl = (v, d = 2) => Number(v).toFixed(d).replace(".", ",");
const printing = () => ["printing", "paused"].includes((app.status.print_stats || {}).state);

// ---------------------------------------------------------------------
//  Model ophalen (in stukken, via ke-bridge) en bewaren op de telefoon
// ---------------------------------------------------------------------
let modelJob = 0;

async function fetchModel(path, modified, onStatus, cancelled) {
  const cache = "caches" in window ? await caches.open("ke-models").catch(() => null) : null;
  const key = new Request(location.origin + "/__model/" + encodeURIComponent(path + "|" + (modified || "")));
  const hit = cache && modified && await cache.match(key);
  if (hit) return KeModel.parse(await hit.arrayBuffer());

  const parts = [];
  let total = 1;
  const started = Date.now();
  while (parts.length < total) {
    if (cancelled()) return null;
    try {
      const blob = await fetchFile(`@model/${parts.length}/${path}`);
      total = blob.head.parts;
      parts.push(blob);
      onStatus(`Model laden, ${Math.round((parts.length / total) * 100)}%`);
    } catch (e) {
      if (e.message !== "BEZIG") throw e.message === "Bestand niet toegestaan" ? new Error("De printer kent het 3D-model nog niet") : e;
      const sec = Math.round((Date.now() - started) / 1000);
      if (sec > 600) throw new Error("Het model maken duurt te lang");
      onStatus(`De printer maakt het 3D-model, ${sec} s`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  const whole = new Blob(parts);
  const model = await KeModel.parse(await whole.arrayBuffer());
  if (cache && modified) {
    cache.put(key, new Response(whole)).catch(() => {});
    cache.keys().then((ks) => ks.slice(0, Math.max(0, ks.length - 12)).forEach((k) => cache.delete(k)));
  }
  return model;
}

// Laatste model onthouden, zodat groot bekijken meteen werkt.
const lastModel = { key: null, promise: null, status: "", watchers: new Set() };
function getModel(path, modified, onStatus) {
  const key = path + "|" + (modified || "");
  if (lastModel.key !== key) {
    const mine = ++modelJob;
    Object.assign(lastModel, { key, status: "3D-model ophalen", watchers: new Set() });
    lastModel.promise = fetchModel(path, modified, (t) => {
      if (mine !== modelJob) return;
      lastModel.status = t;
      lastModel.watchers.forEach((f) => f(t));
    }, () => mine !== modelJob);
    lastModel.promise.catch(() => { if (lastModel.key === key) lastModel.key = null; });
  }
  lastModel.watchers.add(onStatus);
  onStatus(lastModel.status);
  return lastModel.promise;
}

function makeView(canvas) {
  try { return new ModelView(canvas); } catch (e) { console.warn(e); return null; }
}

// --- klein, in het printpaneel ---
const live = { view: null, path: null, failedAt: 0 };

async function startLive(path) {
  live.path = path;
  app.liveLayers = null;
  $("#live-view").hidden = true;
  $("#live-full").hidden = true;
  $("#job").classList.remove("has-3d");
  $("#live-tag").textContent = "";
  const load = $("#live-load");
  if (!path) { load.hidden = true; if (live.view) live.view.setModel(null); return; }
  load.hidden = false;
  try {
    const meta = await getMeta(path);
    if (live.path !== path) return;
    const model = await getModel(path, meta && meta.modified, (t) => { if (live.path === path) load.textContent = t; });
    if (!model || live.path !== path) return;
    $("#live-view").hidden = false;
    $("#live-full").hidden = false;
    $("#job").classList.add("has-3d");
    if (!live.view) {
      live.view = makeView($("#live-canvas"));
      if (!live.view) throw new Error("Deze telefoon kan geen 3D tonen");
    }
    live.view.live = false;
    live.view.setModel(model);
    load.hidden = true;
    scheduleRender();
  } catch (e) {
    if (live.path !== path) return;
    $("#live-view").hidden = $("#live-full").hidden = true;
    $("#job").classList.remove("has-3d");
    load.textContent = "Geen 3D-model: " + e.message;
    live.failedAt = Date.now();
  }
}

function feedView(view, done) {
  const s = app.status, sd = s.virtual_sdcard || {};
  if (!view || !view.model) return;
  if (done) { view.setLive(view.model.head.size, null); view.shownPos = view.filePos; return; }
  const p = (s.motion_report || {}).live_position;
  view.setLive(sd.file_position || 0, p ? [p[0], p[1], p[2]] : null);
}

// --- groot, met lagen-schuif ---
const full = { view: null, path: null, isLive: false };

async function openFullView(path, modified, isLive) {
  full.path = path;
  full.isLive = isLive;
  $("#full-view").hidden = false;
  document.body.classList.add("locked");
  $("#full-name").textContent = niceName(path);
  $("#full-info").textContent = "";
  $("#full-live").hidden = !isLive;
  $("#full-range").disabled = true;
  const load = $("#full-load");
  load.hidden = false;
  try {
    if (!full.view) {
      full.view = makeView($("#full-canvas"));
      if (!full.view) throw new Error("Deze telefoon kan geen 3D tonen");
      full.view.onChange = showFullLayer;
    }
    full.view.setModel(null);
    const model = await getModel(path, modified, (t) => { if (full.path === path) load.textContent = t; });
    if (!model || full.path !== path) return;
    full.view.live = false;
    full.view.setModel(model);
    if (isLive) feedView(full.view, !printing());
    const r = $("#full-range");
    r.max = model.layers;
    r.value = model.layers;
    r.disabled = false;
    $("#full-info").textContent = `${model.layers} lagen, ${nl(model.layerZ[model.layers - 1], 1)} mm hoog`;
    load.hidden = true;
  } catch (e) {
    if (full.path === path) load.textContent = "Geen 3D-model: " + e.message;
  }
}

function closeFullView() {
  full.path = null;
  $("#full-view").hidden = true;
  document.body.classList.remove("locked");
  if (full.view) full.view.setModel(null);
}

function showFullLayer() {
  const v = full.view, m = v.model;
  if (!m) return;
  const l = v.shownLayer ?? 0;
  $("#full-layer").textContent = `Laag ${l + 1} van ${m.layers}`;
  $("#full-z").textContent = nl(m.layerZ[l]) + " mm";
  if (v.layer == null) $("#full-range").value = l + 1;
  $("#full-live").classList.toggle("primary", v.layer == null);
}

// ---------------------------------------------------------------------
//  Temperatuurgrafiek
// ---------------------------------------------------------------------
const HIST = 600;
const temps = { extruder: [], heater_bed: [], at: 0 };

async function loadTemps() {
  try {
    const t = await rpc("server.temperature_store");
    for (const k of ["extruder", "heater_bed"]) temps[k] = ((t[k] || {}).temperatures || []).slice(-HIST);
    drawTemps();
  } catch { /* grafiek vult zich dan vanzelf */ }
}

function sampleTemps() {
  const now = Date.now();
  if (now - temps.at < 1000 || !app.status.extruder) return;
  temps.at = now;
  for (const k of ["extruder", "heater_bed"]) {
    temps[k].push((app.status[k] || {}).temperature || 0);
    if (temps[k].length > HIST) temps[k].shift();
  }
  drawTemps();
}

function drawTemps() {
  const c = $("#temp-graph");
  const w = c.clientWidth, h = c.clientHeight;
  if (!w) return;
  const dpr = Math.min(3, devicePixelRatio || 1);
  if (c.width !== Math.round(w * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
  const g = c.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const peak = Math.max(60, ...temps.extruder, ...temps.heater_bed, (app.status.extruder || {}).target || 0);
  const top = Math.ceil((peak * 1.08) / 50) * 50;
  const X = (i, n) => 34 + ((HIST - n + i) / (HIST - 1)) * (w - 36);
  const Y = (v) => h - 6 - (v / top) * (h - 14);
  const css = getComputedStyle(document.documentElement), v = (n) => css.getPropertyValue(n).trim();
  const ink = v("--hot"), line = v("--line"), dim = v("--dim"), stage = "#e9a02c";
  g.font = "13px Onest, sans-serif";
  g.textBaseline = "middle";
  for (const t of [0, top / 2, top]) {
    g.strokeStyle = line;
    g.beginPath(); g.moveTo(34, Y(t)); g.lineTo(w, Y(t)); g.stroke();
    g.fillStyle = dim;
    g.fillText(String(Math.round(t)), 0, Y(t));
  }
  for (const [k, col] of [["heater_bed", stage], ["extruder", ink]]) {
    const target = (app.status[k] || {}).target;
    if (target) {
      g.strokeStyle = col; g.globalAlpha = 0.6; g.setLineDash([2, 5]); g.lineWidth = 1.5;
      g.beginPath(); g.moveTo(34, Y(target)); g.lineTo(w, Y(target)); g.stroke();
      g.setLineDash([]); g.globalAlpha = 1;
    }
    const a = temps[k];
    if (a.length < 2) continue;
    g.strokeStyle = col; g.lineWidth = 3; g.lineJoin = "round";
    g.beginPath();
    a.forEach((v, i) => (i ? g.lineTo(X(i, a.length), Y(v)) : g.moveTo(X(i, a.length), Y(v))));
    g.stroke();
  }
}

// ---------------------------------------------------------------------
//  Stapknoppen: min / waarde / plus. Stuurt pas als je klaar bent met tikken.
// ---------------------------------------------------------------------
const STEPS = [
  { box: "#live-steps", id: "pa", label: "Pressure advance", get: (s) => (s.extruder || {}).pressure_advance, step: 0.002, min: 0, max: 0.2, dec: 3, unit: "", cmd: (v) => `SET_PRESSURE_ADVANCE ADVANCE=${v}` },
  { box: "#limit-steps", id: "vel", label: "Maximale snelheid", get: (s) => (s.toolhead || {}).max_velocity, step: 25, min: 50, max: 500, dec: 0, unit: "mm/s", cmd: (v) => `SET_VELOCITY_LIMIT VELOCITY=${v}`, def: 500 },
  { box: "#limit-steps", id: "acc", label: "Versnelling", get: (s) => (s.toolhead || {}).max_accel, step: 500, min: 500, max: 8000, dec: 0, unit: "mm/s²", cmd: (v) => `SET_VELOCITY_LIMIT ACCEL=${v}`, def: 5000 },
  { box: "#limit-steps", id: "atd", label: "Remmen (accel to decel)", get: (s) => (s.toolhead || {}).max_accel_to_decel, step: 250, min: 250, max: 8000, dec: 0, unit: "mm/s²", cmd: (v) => `SET_VELOCITY_LIMIT ACCEL_TO_DECEL=${v}`, def: 5000 },
  { box: "#limit-steps", id: "scv", label: "Snelheid in bochten", get: (s) => (s.toolhead || {}).square_corner_velocity, step: 1, min: 1, max: 20, dec: 0, unit: "mm/s", cmd: (v) => `SET_VELOCITY_LIMIT SQUARE_CORNER_VELOCITY=${v}`, def: 5 },
];

function buildSteps() {
  for (const d of STEPS) {
    d.out = el("b", { textContent: "–" });
    const btn = (sign, text) => el("button", {
      className: "btn round", textContent: text, ariaLabel: `${d.label} ${sign < 0 ? "lager" : "hoger"}`,
      onclick: () => {
        const cur = held("s:" + d.id, d.get(app.status), d.step / 4);
        if (cur == null) return toast("Nog geen verbinding met de printer", true);
        const v = Number(Math.max(d.min, Math.min(d.max, cur + sign * d.step)).toFixed(d.dec));
        hold("s:" + d.id, v, 8000);
        renderSteps();
        clearTimeout(d.timer);
        d.timer = setTimeout(() => gcode(d.cmd(v)), 450);
      },
    });
    $(d.box).append(el("div", { className: "step" }, el("span", { textContent: d.label }), btn(-1, "−"), d.out, btn(1, "+")));
  }
}

function renderSteps() {
  for (const d of STEPS) {
    const v = held("s:" + d.id, d.get(app.status), d.step / 4);
    d.out.replaceChildren(v == null ? "–" : nl(v, d.dec), el("small", { textContent: d.unit }));
  }
}

// ---------------------------------------------------------------------
//  Tabblad Afstellen tekenen
// ---------------------------------------------------------------------
function renderTune(active) {
  const s = app.status;
  const z = held("z", ((s.gcode_move || {}).homing_origin || [])[2] || 0, 0.004);
  $("#z-val").textContent = (z > 0 ? "+" : z < 0 ? "−" : "") + nl(Math.abs(z)) + " mm";
  const homed = String((s.toolhead || {}).homed_axes || "").includes("z");
  for (const b of $$("[data-z]")) b.disabled = !homed;
  $("#z-hint").textContent = homed ? "Min is dichter op het bed. Geldt tot de printer opnieuw start." : "Kan pas als de printer gehomed is, dus tijdens een print.";
  if (Date.now() - sliderTouched > 1200) {
    const f = held("flow", Math.round(((s.gcode_move || {}).extrude_factor || 1) * 100), 1);
    $("#flow-range").value = f;
    $("#flow-val").textContent = f + "%";
  }
  renderSteps();
  for (const b of $$("[data-cal],[data-restart],#btn-save-config")) b.disabled = active;
  $("#save-bar").hidden = !(s.configfile || {}).save_config_pending;

  const fs = s["filament_switch_sensor filament_sensor"];
  if (fs) {
    const on = held("fil", fs.enabled ? 1 : 0, 0) === 1;
    $("#fil-toggle").setAttribute("aria-checked", String(on));
    $("#fil-state").textContent = (fs.filament_detected ? "Filament zit erin." : "Geen filament gevonden.") + (on ? " Pauzeert als het op is." : " Pauzeert niet als het op is.");
  }
  renderMesh();
  renderObjects(active);
}

let meshKey = "";
function renderMesh() {
  const bm = app.status.bed_mesh || {};
  let m = bm.probed_matrix || [];
  const key = JSON.stringify(m);
  if (key === meshKey) return;
  // Tijdens homen wist Klipper de meting even; dan de vorige laten staan.
  if (!m.length || !m[0].length) { if (!meshKey) $("#mesh-hint").textContent = "Nog geen meting. Meet het bed om de hoogteverschillen te zien."; return; }
  meshKey = key;
  const all = m.flat(), lo = Math.min(...all), hi = Math.max(...all);
  const box = $("#mesh");
  box.style.gridTemplateColumns = `repeat(${m[0].length}, 1fr)`;
  box.replaceChildren(...[...m].reverse().flat().map((v) => {
    const t = (v - lo) / Math.max(0.05, hi - lo);
    return el("span", { textContent: (v > 0 ? "+" : v < 0 ? "−" : "") + nl(Math.abs(v)), style: `background:color-mix(in srgb, var(--hot) ${Math.round(Math.max(0, t * 2 - 1) * 100)}%, color-mix(in srgb, var(--cool) ${Math.round(Math.max(0, 1 - t * 2) * 100)}%, #f3f4f6))` });
  }));
  const r = hi - lo;
  $("#mesh-range").textContent = nl(r) + " mm verschil";
  $("#mesh-hint").textContent = "Gezien van boven, voorkant onderaan. Oranje is hoog, blauw is laag. " +
    (r < 0.3 ? "Dit bed is mooi vlak." : r < 0.8 ? "Normaal: de printer corrigeert dit zelf." : "Vrij veel, maar de printer corrigeert dit zelf. Hecht de eerste laag slecht, meet het bed dan opnieuw.");
}

let objKey = "";
function renderObjects(active) {
  const eo = app.status.exclude_object || {};
  const objs = (eo.objects || []).filter((o) => o.polygon && o.polygon.length > 2);
  $("#obj-panel").hidden = !active || objs.length < 2;
  if ($("#obj-panel").hidden) { objKey = ""; return; }
  const gone = eo.excluded_objects || [];
  const key = JSON.stringify([objs.map((o) => o.name), gone, eo.current_object]);
  if (key === objKey) return;
  objKey = key;
  const NS = "http://www.w3.org/2000/svg";
  $("#obj-map").replaceChildren(...objs.map((o) => {
    const p = document.createElementNS(NS, "polygon");
    const off = gone.includes(o.name);
    p.setAttribute("points", o.polygon.map(([x, y]) => `${x},${220 - y}`).join(" "));
    p.setAttribute("class", off ? "gone" : o.name === eo.current_object ? "now" : "");
    p.setAttribute("role", "button");
    p.setAttribute("tabindex", "0");
    const name = o.name.replace(/_id_\d+_copy_\d+$/i, "").replace(/[_-]+/g, " ");
    p.setAttribute("aria-label", name);
    const ask = async () => {
      if (off) return toast("Dit onderdeel wordt al overgeslagen");
      if (await confirmAction("Onderdeel overslaan?", `"${name}" wordt niet verder geprint. De rest gaat gewoon door. Dit kun je niet ongedaan maken.`, "Overslaan")) gcode(`EXCLUDE_OBJECT NAME=${o.name}`);
    };
    p.addEventListener("click", ask);
    p.addEventListener("keydown", (e) => { if (e.key === "Enter") ask(); });
    return p;
  }));
}

function setRows(sel, rows) {
  $(sel).replaceChildren(...rows.filter((r) => r[1]).map(([k, v]) => el("div", {}, el("dt", { textContent: k }), el("dd", { textContent: v }))));
}

const JOB_STATUS = { completed: "Gelukt", cancelled: "Gestopt", error: "Fout", klippy_shutdown: "Fout", klippy_disconnect: "Onderbroken", interrupted: "Onderbroken", in_progress: "Bezig" };

async function loadTuneData() {
  const quiet = (p) => p.catch(() => null);
  const [tot, hist, stats, dir, objs] = await Promise.all([
    quiet(rpc("server.history.totals")), quiet(rpc("server.history.list", { limit: 200, order: "desc" })),
    quiet(rpc("machine.proc_stats")), quiet(rpc("server.files.get_directory", { path: "gcodes", extended: false })),
    quiet(rpc("printer.objects.list"))]);
  if (tot && tot.job_totals) {
    const t = tot.job_totals;
    setRows("#totals", [["Prints", String(Math.round(t.total_jobs))], ["Printtijd", fmtDuration(t.total_print_time)],
      ["Filament", nl(t.total_filament_used / 1000, 0) + " m"], ["Langste print", fmtDuration(t.longest_print)]]);
  }
  if (hist) {
    costJobs = hist.jobs;
    renderCosts();
    $("#history").replaceChildren(...hist.jobs.slice(0, 12).map((j) => el("li", {
      onclick: () => (j.exists === false ? toast("Dit bestand staat niet meer op de printer", true) : openFileSheet({ path: j.filename, modified: (j.metadata || {}).modified, size: (j.metadata || {}).size })),
    }, el("div", {}, el("b", { textContent: niceName(j.filename) }), el("span", { textContent: `${fmtWhen(j.start_time)}, ${fmtDuration(j.print_duration)}, ${euro(jobCost(j).total)}` })),
    el("em", { className: j.status, textContent: JOB_STATUS[j.status] || j.status }))));
    if (!hist.jobs.length) $("#history").replaceChildren(el("li", { textContent: "Nog geen prints" }));
  }
  const mcu = (app.status["temperature_sensor mcu_temp"] || {}).temperature;
  const mem = stats && stats.system_memory, disk = dir && dir.disk_usage;
  setRows("#sysinfo", [
    ["Moederbord", mcu ? Math.round(mcu) + " °C" : null],
    ["Processor", stats && stats.system_cpu_usage ? Math.round(stats.system_cpu_usage.cpu) + "%" : null],
    ["Geheugen vrij", mem ? Math.round(mem.available / 1024) + " MB" : null],
    ["Opslag vrij", disk ? nl(disk.free / 1073741824, 1) + " GB" : null],
    ["Staat aan", stats ? fmtDuration(stats.system_uptime) : null]]);
  if (objs) {
    const names = objs.objects.filter((o) => o.startsWith("gcode_macro ")).map((o) => o.slice(12))
      .filter((n) => !n.startsWith("_") && !/^(M\d+|PRINTER_PARAM|STRUCTURE_PARAM|xyz_ready|AUTOTUNE_SHAPERS|PAUSE|RESUME|CANCEL_PRINT|FIRST_FLOOR.*|PRINT_CALIBRATION)$/i.test(n));
    $("#macros").replaceChildren(...names.map((n) => el("button", {
      className: "chip", textContent: n,
      onclick: async (e) => {
        const b = e.currentTarget;
        if (printing()) return toast("Kan niet tijdens een print", true);
        if (await confirmAction(`${n} uitvoeren?`, "De printer kan gaan bewegen of opwarmen. Zorg dat het bed leeg is.", "Uitvoeren")) gcode(n, b, LONG);
      },
    })));
  }
}

// ---------------------------------------------------------------------
//  Tegels op het beginscherm
// ---------------------------------------------------------------------
const MODES = [["Stil", 60, "Rustig en zuinig, bijvoorbeeld 's nachts"], ["Normaal", 100, "Zoals je slicer het bedoelde"], ["Sport", 125, "Een kwart sneller"], ["Turbo", 150, "Zo snel mogelijk, iets minder mooi"]];
const speedNow = () => held("speed", Math.round(((app.status.gcode_move || {}).speed_factor || 1) * 100), 1);
const zNow = () => held("z", ((app.status.gcode_move || {}).homing_origin || [])[2] || 0, 0.004);
const signed = (v) => (v > 0.001 ? "+" : v < -0.001 ? "−" : "") + nl(Math.abs(v));

function renderTiles() {
  const s = app.status, set = (id, val, sub, cls = {}) => {
    const t = $(id);
    $("span > b", t).textContent = val;
    $("em", t).textContent = sub;
    for (const [k, on] of Object.entries(cls)) t.classList.toggle(k, on);
  };
  const fan = held("fan", fanPercent(), 3), sp = speedNow(), mode = MODES.find((m) => m[1] === sp), fil = s["filament_switch_sensor filament_sensor"];
  set("#t-fan", fan ? fan + "%" : "Uit", "", { on: fan > 0 });
  set("#t-mode", sp + "%", mode ? mode[0] : "Eigen");
  set("#t-z", signed(zNow()), "mm");
  set("#t-fil", !fil ? "–" : fil.filament_detected ? "Zit erin" : "Op", "", { alert: !!fil && !fil.filament_detected });
  if (quickRender && !$("#quick-sheet").hidden) quickRender();
}

let quickRender = null;
function openQuick(title, text, build) {
  $("#quick-title").textContent = title;
  $("#quick-text").textContent = text;
  const body = $("#quick-body");
  body.replaceChildren();
  quickRender = build(body) || null;
  if (quickRender) quickRender();
  openSheet($("#quick-sheet"));
}

function setSpeed(pct) {
  hold("speed", pct);
  scheduleRender();
  return gcode(`M220 S${pct}`);
}
function nudgeZ(d, btn) {
  if (!String((app.status.toolhead || {}).homed_axes || "").includes("z")) return toast("Kan pas als de printer gehomed is, dus tijdens een print", true);
  const now = zNow();
  if (Math.abs(now + d) > 1) return toast("Verder dan 1 mm is niet veilig", true);
  hold("z", now + d);
  scheduleRender();
  gcode(`SET_GCODE_OFFSET Z_ADJUST=${d} MOVE=1`, btn).then((ok) => { if (!ok) delete holds.z; });
}

function bindTiles() {
  $("#t-fan").onclick = () => openQuick("Ventilator", "Koelt het filament dat net gelegd is.", (box) => {
    const btns = [0, 25, 50, 75, 100].map((p) => el("button", { textContent: p ? p + "%" : "Uit", onclick: () => {
      hold("fan", p);
      scheduleRender();
      gcode(p ? `M106 S${Math.round(p * 2.55)}` : "M107");
    } }));
    box.append(el("div", { className: "choices cols" }, ...btns));
    return () => { const f = held("fan", fanPercent(), 3); btns.forEach((b, i) => b.classList.toggle("on", Math.abs(f - i * 25) < 3)); };
  });
  $("#t-mode").onclick = () => openQuick("Printstand", "Past de snelheid van de hele print aan.", (box) => {
    const btns = MODES.map(([name, pct, why]) => el("button", { onclick: () => setSpeed(pct) }, el("div", {}, name, el("br"), el("small", { textContent: why })), el("span", { textContent: pct + "%" })));
    box.append(el("div", { className: "choices" }, ...btns));
    return () => btns.forEach((b, i) => b.classList.toggle("on", MODES[i][1] === speedNow()));
  });
  $("#t-z").onclick = () => openQuick("Nozzle-hoogte", "Min is dichter op het bed. Doe kleine stapjes tijdens de eerste laag.", (box) => {
    const out = el("p", { className: "big-value" });
    box.append(out, el("div", { className: "z-btns" }, ...[-0.05, -0.01, 0.01, 0.05].map((d) => el("button", { className: "btn", textContent: signed(d), onclick: (e) => nudgeZ(d, e.currentTarget) }))));
    return () => { out.textContent = signed(zNow()) + " mm"; };
  });
  $("#t-fil").onclick = () => showTab("control");
  $("#btn-swap").onclick = async (e) => {
    const b = e.currentTarget;
    if (await confirmAction("Filament wisselen?", "De print pauzeert en het filament komt eruit. Steek daarna het nieuwe erin, kies Laden en dan Hervatten.", "Wisselen")) gcode("M600", b, LONG);
  };
  $("#cost-edit").onclick = () => {
    $("#cost-kg").value = prices.kg;
    $("#cost-kwh").value = prices.kwh;
    openSheet($("#cost-sheet"));
  };
  $("#cost-save").onclick = () => {
    const kg = Number($("#cost-kg").value), kwh = Number($("#cost-kwh").value);
    if (!(kg >= 0 && kwh >= 0)) return toast("Vul twee bedragen in", true);
    prices = { kg, kwh };
    closeSheet();
    renderCosts();
    rpc("server.database.post_item", { namespace: "ke_app", key: "prijzen", value: prices }).then(() => toast("Prijzen opgeslagen"), (err) => toast(err.message, true));
  };
}

// ---------------------------------------------------------------------
//  Verbruik en kosten
// ---------------------------------------------------------------------
const WATT = 110;                       // gemiddeld tijdens het printen, een schatting
let prices = { kg: 20, kwh: 0.3 };
let costJobs = [];
const euro = (v) => "€ " + nl(v);

function jobCost(j) {
  const m = j.metadata || {}, mm = j.filament_used || 0;
  const perMm = m.filament_weight_total && m.filament_total ? m.filament_weight_total / m.filament_total : 0.00298;   // PLA 1,75 mm
  const gram = mm * perMm, kwh = ((j.print_duration || 0) / 3600) * WATT / 1000;
  return { gram, kwh, total: (gram / 1000) * prices.kg + kwh * prices.kwh };
}
function renderCosts() {
  const from = new Date(); from.setDate(1); from.setHours(0, 0, 0, 0);
  const sum = { gram: 0, kwh: 0, total: 0, n: 0 };
  for (const j of costJobs) if (j.start_time * 1000 >= from) { const c = jobCost(j); sum.gram += c.gram; sum.kwh += c.kwh; sum.total += c.total; sum.n++; }
  setRows("#costs", [["Deze maand", euro(sum.total)], ["Prints", String(sum.n)], ["Filament", Math.round(sum.gram) + " g"], ["Stroom", nl(sum.kwh, 1) + " kWh"]]);
}
async function loadCostPrefs() {
  const c = await rpc("server.database.get_item", { namespace: "ke_app", key: "prijzen" }).catch(() => null);
  if (c && c.value && c.value.kg >= 0 && c.value.kwh >= 0) { prices = c.value; renderCosts(); }
}

// ---------------------------------------------------------------------
//  Kalibraties
// ---------------------------------------------------------------------
const LONG = 850000;
let calBusy = null;      // één kalibratie tegelijk, anders stapelt Klipper ze op
const CALS = {
  mesh: ["Bed opnieuw meten?", "De printer homet en meet 25 punten. Dat duurt ongeveer 3 minuten. Het bed moet leeg zijn.", "G29", "Bed gemeten"],
  "pid-nozzle": ["Nozzle kalibreren?", "De nozzle wordt een paar keer verhit tot 220 °C. Raak hem niet aan.", "PID_CALIBRATE HEATER=extruder TARGET=220", "Nozzle gekalibreerd"],
  "pid-bed": ["Bed kalibreren?", "Het bed wordt een paar keer verhit tot 60 °C.", "PID_CALIBRATE HEATER=heater_bed TARGET=60", "Bed gekalibreerd"],
  "shaper-x": ["Trillingen X meten?", "De printer homet en schudt een paar minuten hard heen en weer. Het bed moet leeg zijn.", "INPUTSHAPER_X", "Trillingen X gemeten"],
  "shaper-y": ["Trillingen Y meten?", "De printer homet en schudt een paar minuten hard heen en weer. Het bed moet leeg zijn.", "INPUTSHAPER_Y", "Trillingen Y gemeten"],
};

// ---------------------------------------------------------------------
//  Haakjes die app.js aanroept
// ---------------------------------------------------------------------
function onSubscribed() {
  loadTemps();
  loadColour();
  loadCostPrefs();
  loadLastJob();
  if (!$('[data-tab="tune"]').hidden) loadTuneData();
}

async function loadLastJob() {
  const h = await rpc("server.history.list", { limit: 10, order: "desc" }).catch(() => null);
  const j = h && h.jobs.find((x) => x.exists !== false);
  app.lastJob = j ? j.filename : null;
  scheduleRender();
}

// De filamentkleur staat op de printer, zodat het printerscherm dezelfde gebruikt.
async function loadColour() {
  const c = await rpc("server.database.get_item", { namespace: "ke_app", key: "kleur" }).catch(() => null);
  if (c && Theme.valid(c.value) && c.value !== Theme.hex) setColour(c.value, false);
}
function setColour(hex, send = true) {
  Theme.apply(hex);
  store.set("ke.kleur", Theme.hex);
  for (const b of $$("#swatches button")) b.setAttribute("aria-pressed", String(b.dataset.hex === Theme.hex));
  $("#own-colour").value = Theme.hex;
  drawTemps();
  for (const v of [live.view, full.view]) if (v) v.touch();
  if (send) rpc("server.database.post_item", { namespace: "ke_app", key: "kleur", value: Theme.hex }).catch(() => toast("De printer kreeg de kleur niet door", true));
}

function onTab(name) {
  if (name === "tune") { renderTune(printing()); loadTuneData(); }
  if (name === "home") { drawTemps(); if (live.view) live.view.touch(); }
}

function renderExtras(state, active, progress) {
  sampleTemps();
  const following = active || state === "complete";
  const want = app.jobFile;
  if (following !== live.following) { live.following = following; if (live.view) { live.view.live = false; live.view.shownPos = null; live.view.touch(); } }
  const retry = live.path && live.failedAt && Date.now() - live.failedAt > 60000 && active;
  if (want !== live.path || retry) { live.failedAt = 0; startLive(want); }
  if (state !== live.state) { if (live.state === "printing") setTimeout(loadLastJob, 3000); live.state = state; }
  if (live.view && live.view.model && live.path === want) {
    const m = live.view.model;
    if (following) feedView(live.view, state === "complete");
    const l = following ? live.view.liveLayer : null;
    $("#live-tag").textContent = l != null ? `Laag ${l + 1} van ${m.layers}, ${nl(m.layerZ[l])} mm` : `${m.layers} lagen, ${nl(m.layerZ[m.layers - 1], 1)} mm hoog`;
  }
  renderTiles(state);
  if (full.path && full.isLive) feedView(full.view, state === "complete");
  if (!$('[data-tab="tune"]').hidden) renderTune(active);
  $("#btn-load").disabled = $("#btn-unload").disabled = state === "printing";
  $("#btn-swap").hidden = state !== "printing";
}

function bindExtras() {
  buildSteps();
  $("#swatches").append(...Theme.SWATCHES.map(([hex, name]) => {
    const b = el("button", { ariaLabel: name, title: name, onclick: () => setColour(hex) });
    b.dataset.hex = hex;
    b.style.background = hex;
    b.setAttribute("aria-pressed", String(hex === Theme.hex));
    return b;
  }));
  $("#own-colour").value = Theme.hex;
  $("#own-colour").onchange = (e) => setColour(e.target.value);
  $("#open-console").onclick = () => showTab("console");
  if (window.bindPush) bindPush();
  bindTiles();
  $("#live-full").onclick = () => live.path && openFullView(live.path, app.jobMeta && app.jobMeta.modified, !!live.following);
  $("#full-close").onclick = closeFullView;
  $("#full-reset").onclick = () => full.view && full.view.reset();
  $("#full-inside").onclick = (e) => {
    if (!full.view) return;
    const on = full.view.showInside = !full.view.showInside;
    e.currentTarget.setAttribute("aria-pressed", String(on));
    full.view.touch();
  };
  $("#full-live").onclick = () => { if (full.view) { full.view.layer = null; full.view.touch(); } };
  $("#full-range").oninput = (e) => { if (full.view && full.view.model) { full.view.layer = Number(e.target.value) - 1; full.view.touch(); } };
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && full.path) closeFullView(); });

  for (const b of $$("[data-z]")) b.onclick = () => nudgeZ(Number(b.dataset.z), b);
  const flow = $("#flow-range");
  flow.oninput = () => { sliderTouched = Date.now(); $("#flow-val").textContent = flow.value + "%"; };
  flow.onchange = () => { sliderTouched = Date.now(); hold("flow", Number(flow.value)); gcode(`M221 S${flow.value}`); };
  $("#limits-reset").onclick = () => {
    const list = STEPS.filter((d) => d.def != null);
    for (const d of list) hold("s:" + d.id, d.def, 8000);
    renderSteps();
    gcode(list.map((d) => d.cmd(d.def)).join("\n"));
  };

  for (const b of $$("[data-cal]")) {
    b.onclick = async () => {
      const [title, text, cmd, done] = CALS[b.dataset.cal];
      if (calBusy) return toast(`Nog bezig met "${calBusy}". Wacht tot dat klaar is.`, true);
      if (!await confirmAction(title, text, "Starten") || calBusy) return;
      calBusy = title.replace("?", "");
      const label = b.textContent;
      b.textContent = "Bezig";
      try { if (await gcode(cmd, b, LONG)) toast(done); } finally { calBusy = null; b.textContent = label; }
    };
  }
  $("#btn-save-config").onclick = async (e) => {
    const b = e.currentTarget;
    if (await confirmAction("Waarden opslaan?", "Klipper bewaart de nieuwe waarden en start opnieuw. Dat duurt ongeveer 20 seconden.", "Opslaan")) gcode("SAVE_CONFIG", b);
  };
  for (const b of $$("[data-restart]")) {
    b.onclick = async () => {
      if (await confirmAction(b.textContent + "?", "De verwarming gaat uit en de printer moet daarna opnieuw homen.", "Herstarten")) call(b.dataset.restart, undefined, "Wordt herstart", b);
    };
  }
  $("#fil-toggle").onclick = () => {
    const on = $("#fil-toggle").getAttribute("aria-checked") !== "true";
    hold("fil", on ? 1 : 0);
    renderTune(printing());
    gcode(`SET_FILAMENT_SENSOR SENSOR=filament_sensor ENABLE=${on ? 1 : 0}`);
  };
  const filament = (id, title, text, cmd) => {
    $(id).onclick = async (e) => {
      const b = e.currentTarget;
      if (await confirmAction(title, text, "Starten")) gcode(cmd, b, LONG);
    };
  };
  filament("#btn-load", "Filament laden?", "De nozzle verwarmt tot 220 °C en trekt daarna 150 mm filament naar binnen. Steek het filament alvast in de extruder.", "LOAD_MATERIAL");
  filament("#btn-unload", "Filament lossen?", "De nozzle verwarmt tot 220 °C en duwt het filament daarna naar buiten.", "QUIT_MATERIAL");
  window.addEventListener("resize", drawTemps);
}
