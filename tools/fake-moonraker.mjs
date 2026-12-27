// Nep-Moonraker om app + relay + ke-bridge te testen zonder echte printer.
// Bootst de Ender 3 V3 KE na: ventilator als `output_pin fan0` (met fan0_min),
// bestanden op printer én USB-stick, metadata met thumbnails.
// Start:  node tools/fake-moonraker.mjs   (http+websocket :7125, snapshot :8090)
//   GCODES=<map>   echte gcode-bestanden "printen": bestandspositie en nozzle kloppen dan
//   DUUR=<sec>     hoe lang een nep-print duurt (standaard 120)
import { WebSocketServer } from "ws";
import http from "node:http";
import { readFileSync, readdirSync, statSync, openSync, readSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const png = readFileSync(join(here, "..", "web", "icons", "icon-192.png"));
const FAN_MIN = 140;

const st = {
  webhooks: { state: "ready", state_message: "Printer is ready" },
  print_stats: { state: "standby", filename: "", print_duration: 0, total_duration: 0, message: "", info: { total_layer: null, current_layer: null } },
  virtual_sdcard: { progress: 0, is_active: false, file_position: 0, layer: 0, layer_count: 0 },
  display_status: { progress: 0, message: null },
  extruder: { temperature: 22, target: 0, power: 0, pressure_advance: 0.036 },
  heater_bed: { temperature: 21, target: 0, power: 0 },
  "output_pin fan0": { value: 0 },
  "gcode_macro PRINTER_PARAM": { fan0_min: FAN_MIN },
  toolhead: { position: [0, 0, 0, 0], homed_axes: "", max_velocity: 500, max_accel: 5000, max_accel_to_decel: 5000, square_corner_velocity: 5 },
  gcode_move: { speed_factor: 1, extrude_factor: 1, homing_origin: [0, 0, 0, 0] },
  motion_report: { live_position: [0, 0, 0, 0] },
  bed_mesh: { profile_name: "default", probed_matrix: [[0.4975, 0.305, 0.0625, -0.1825, -0.4125], [0.415, 0.2725, 0.0775, -0.1225, -0.3425], [0.2425, 0.13, -0.01, -0.1725, -0.35], [0.025, -0.045, -0.1825, -0.28, -0.425], [-0.24, -0.275, -0.3875, -0.5075, -0.6175]] },
  exclude_object: { objects: [], excluded_objects: [], current_object: null },
  "filament_switch_sensor filament_sensor": { enabled: true, filament_detected: true },
  "temperature_sensor mcu_temp": { temperature: 41.3 },
  configfile: { save_config_pending: false },
};
const now = Date.now() / 1000;
const files = [
  { path: "CE3V3KE_Benchy.gcode", modified: now - 3600, size: 3_400_000 },
  { path: "CE3V3KE_30 mm cube.gcode", modified: now - 86400 * 3, size: 96_295 },
  { path: "CE3V3KE_- SUPERMOTO FRONT Wheel P2 .gcode", modified: now - 86400 * 40, size: 14_322_261 },
  { path: "USB/1-Boat.gcode", modified: now - 86400 * 14, size: 2_691_227 },
  { path: "USB/licht doos.gcode", modified: now - 86400 * 400, size: 12_587_919 },
  { path: ".thumbs/CE3V3KE_Benchy-300x300.png", modified: now - 3600, size: 5000 },
];
const DIR = process.env.GCODES, SECS = Number(process.env.DUUR || 120);
if (DIR) for (const n of readdirSync(DIR)) {
  if (!n.endsWith(".gcode")) continue;
  const s = statSync(join(DIR, n));
  files.push({ path: n, modified: s.mtimeMs / 1000, size: s.size });
}
const db = {};
const finish = (status) => notify("notify_history_changed", [{ action: "finished", job: { job_id: String(Date.now()), filename: st.print_stats.filename, status,
  print_duration: st.print_stats.print_duration, total_duration: st.print_stats.total_duration, filament_used: 4200, start_time: Date.now() / 1000 - 60, end_time: Date.now() / 1000 } }]);
let job = null;
function openJob(p) {
  job = null;
  const f = DIR && files.find((x) => x.path === p);
  if (f && !p.startsWith("USB/")) try { job = { fd: openSync(join(DIR, p)), size: statSync(join(DIR, p)).size }; } catch {}
}
function follow() {              // nozzlepositie uit de gcode rond de huidige byte
  if (!job) return;
  const at = Math.round(st.virtual_sdcard.progress * job.size);
  st.virtual_sdcard.file_position = at;
  const b = Buffer.alloc(6000), n = readSync(job.fd, b, 0, 6000, Math.max(0, at - 6000));
  const t = b.toString("latin1", 0, n), last = (re) => { const m = [...t.matchAll(re)]; return m.length ? Number(m[m.length - 1][1]) : null; };
  const pos = st.motion_report.live_position;
  [/X(-?[\d.]+)/g, /Y(-?[\d.]+)/g, /G[01][^\n;]* Z(-?[\d.]+)/g].forEach((re, i) => { const v = last(re); if (v != null) pos[i] = v; });
  st.toolhead.position = [...pos];
}
const meta = (p) => ({
  filename: p, estimated_time: 3600 + p.length * 97, filament_total: 4200 + p.length * 40,
  filament_weight_total: 12.5 + p.length / 3, layer_height: 0.2, object_height: 48, slicer: "Creality Print",
  thumbnails: p.includes("cube") ? [] : [
    { width: 32, height: 32, size: 900, relative_path: ".thumbs/" + p.split("/").pop().replace(/\.gcode$/, "") + "-32x32.png" },
    { width: 300, height: 300, size: 5000, relative_path: ".thumbs/" + p.split("/").pop().replace(/\.gcode$/, "") + "-300x300.png" },
  ],
});

const server = http.createServer((req, res) => {
  if (req.url.startsWith("/server/files/gcodes/")) {
    console.log("bestand:", decodeURIComponent(req.url));
    res.writeHead(200, { "Content-Type": "image/png" });
    return res.end(png);
  }
  res.writeHead(404); res.end();
});
const wss = new WebSocketServer({ server, path: "/websocket" });
const sockets = new Set();
const send = (ws, o) => ws.readyState === 1 && ws.send(JSON.stringify(o));
const notify = (method, params) => { for (const ws of sockets) send(ws, { jsonrpc: "2.0", method, params }); };

wss.on("connection", (ws) => {
  sockets.add(ws);
  console.log("client verbonden");
  ws.on("close", () => sockets.delete(ws));
  ws.on("message", (raw) => {
    const m = JSON.parse(raw);
    const ok = (result) => send(ws, { jsonrpc: "2.0", id: m.id, result });
    const p = m.params || {};
    console.log("←", m.method, JSON.stringify(p).slice(0, 80));
    switch (m.method) {
      case "server.temperature_store": return ok({
        extruder: { temperatures: Array.from({ length: 1200 }, (_, i) => 22 + 190 / (1 + Math.exp((900 - i) / 25)) + Math.sin(i / 9)) },
        heater_bed: { temperatures: Array.from({ length: 1200 }, (_, i) => 21 + 36 / (1 + Math.exp((820 - i) / 45))) } });
      case "server.history.totals": return ok({ job_totals: { total_jobs: 23, total_time: 176495, total_print_time: 141668, total_filament_used: 236948, longest_print: 19844 } });
      case "server.history.list": return ok({ count: 3, jobs: [
        { job_id: "3", filename: "V3-A-onder_PLA_1h37m.gcode", status: "completed", start_time: now - 7200, print_duration: 5858, exists: true, metadata: {} },
        { job_id: "2", filename: "CE3V3KE_Benchy.gcode", status: "cancelled", start_time: now - 90000, print_duration: 610, exists: true, metadata: {} },
        { job_id: "1", filename: "weg.gcode", status: "error", start_time: now - 400000, print_duration: 4, exists: false, metadata: {} }] });
      case "server.database.get_item": {
        const v = (db[p.namespace] || {})[p.key];
        return v === undefined ? send(ws, { jsonrpc: "2.0", id: m.id, error: { code: 404, message: `Key '${p.key}' in namespace '${p.namespace}' not found` } }) : ok({ ...p, value: v });
      }
      case "server.database.post_item": (db[p.namespace] ||= {})[p.key] = p.value; return ok(p);
      case "machine.proc_stats": return ok({ system_cpu_usage: { cpu: 21 }, system_memory: { total: 201744, available: 104812 }, system_uptime: 11413 });
      case "server.files.get_directory": return ok({ disk_usage: { free: 2.7e9, total: 6.3e9 } });
      case "printer.objects.list": return ok({ objects: [...Object.keys(st), "gcode_macro G29", "gcode_macro PRINT_END", "gcode_macro _HOME_X", "gcode_macro M106", "gcode_macro PAUSE"] });
      case "printer.restart": case "printer.firmware_restart": return ok("ok");
      case "server.info": return ok({ klippy_state: "ready", klippy_connected: true });
      case "server.connection.identify": return ok({ connection_id: 1 });
      case "printer.objects.subscribe": return ok({ eventtime: 1, status: st });
      case "server.files.list": return ok(files);
      case "server.files.metadata": return ok(meta(p.filename));
      case "printer.print.start":
        Object.assign(st.print_stats, { state: "printing", filename: p.filename, print_duration: 0, info: { total_layer: 120, current_layer: 1 } });
        openJob(p.filename);
        st.toolhead.homed_axes = "xyz";
        st.exclude_object = { current_object: "blokje_id_0_copy_0", excluded_objects: [], objects: [
          { name: "blokje_id_0_copy_0", polygon: [[40, 40], [90, 40], [90, 90], [40, 90]] },
          { name: "houder_id_1_copy_0", polygon: [[120, 60], [180, 60], [150, 130]] }] };
        st.virtual_sdcard.progress = Number(process.env.VANAF || 0); st.extruder.target = 210; st.heater_bed.target = 60;
        return ok("ok");
      case "printer.print.pause": st.print_stats.state = "paused"; return ok("ok");
      case "printer.print.resume": st.print_stats.state = "printing"; return ok("ok");
      case "printer.print.cancel": st.print_stats.state = "cancelled"; finish("cancelled"); st.extruder.target = 0; st.heater_bed.target = 0; return ok("ok");
      case "printer.emergency_stop": if (st.print_stats.state === "printing") finish("klippy_shutdown"); st.webhooks.state = "shutdown"; notify("notify_klippy_shutdown", []); return ok("ok");
      case "printer.gcode.script": {
        setTimeout(() => {
          for (const line of String(p.script).split("\n")) {
            const t = line.match(/SET_HEATER_TEMPERATURE HEATER=(\w+) TARGET=(\d+)/);
            if (t) st[t[1]].target = Number(t[2]);
            const f = line.match(/^M106 S(\d+)/);
            if (f) { const s = Number(f[1]); st["output_pin fan0"].value = s < 1 ? 0 : (FAN_MIN + (255 - FAN_MIN) / 255 * s) / 255; }
            if (/^M107/.test(line)) st["output_pin fan0"].value = 0;
            const s = line.match(/^M220 S(\d+)/); if (s) st.gcode_move.speed_factor = Number(s[1]) / 100;
            if (/^G28/.test(line)) { st.toolhead.homed_axes = "xyz"; st.toolhead.position = [0, 0, 0, 0]; }
            const num = (re) => { const m = line.match(re); return m && Number(m[1]); };
            const set = (o, k, v) => { if (v != null) o[k] = v; };
            const fl = num(/^M221 S(\d+)/); if (fl != null) st.gcode_move.extrude_factor = fl / 100;
            const za = num(/Z_ADJUST=(-?[\d.]+)/); if (za != null) st.gcode_move.homing_origin = [0, 0, st.gcode_move.homing_origin[2] + za, 0];
            set(st.extruder, "pressure_advance", num(/^SET_PRESSURE_ADVANCE ADVANCE=([\d.]+)/));
            if (/^SET_VELOCITY_LIMIT/.test(line)) {
              set(st.toolhead, "max_velocity", num(/ VELOCITY=([\d.]+)/)); set(st.toolhead, "max_accel", num(/ ACCEL=([\d.]+)/));
              set(st.toolhead, "max_accel_to_decel", num(/ACCEL_TO_DECEL=([\d.]+)/)); set(st.toolhead, "square_corner_velocity", num(/SQUARE_CORNER_VELOCITY=([\d.]+)/));
            }
            const ex = line.match(/^EXCLUDE_OBJECT NAME=(\S+)/); if (ex) st.exclude_object = { ...st.exclude_object, excluded_objects: [...st.exclude_object.excluded_objects, ex[1]] };
            const fe = num(/^SET_FILAMENT_SENSOR .*ENABLE=(\d)/); if (fe != null) st["filament_switch_sensor filament_sensor"].enabled = !!fe;
            if (/^PID_CALIBRATE/.test(line)) st.configfile.save_config_pending = true;
            if (/^SAVE_CONFIG/.test(line)) st.configfile.save_config_pending = false;
            const g = line.match(/^G1 ([XYZ])(-?[\d.]+)/); if (g) st.toolhead.position["XYZ".indexOf(g[1])] += Number(g[2]);
          }
          notify("notify_gcode_response", ["// ok: " + String(p.script).split("\n")[0]]);
          ok("ok");
        }, 150); // echte printer reageert ook niet direct
        return;
      }
      default:
        return send(ws, { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Onbekend in nep-Moonraker: " + m.method } });
    }
  });
});

setInterval(() => {
  const approach = (h) => { h.temperature += (Math.max(h.target, 21) - h.temperature) * 0.04; h.power = h.target ? 0.6 : 0; };
  approach(st.extruder); approach(st.heater_bed);
  if (st.print_stats.state === "printing") {
    st.print_stats.print_duration += 0.25; st.print_stats.total_duration += 0.25;
    st.virtual_sdcard.progress = Math.min(1, st.virtual_sdcard.progress + 0.25 / SECS);
    follow();
    st.print_stats.info.current_layer = Math.ceil(st.virtual_sdcard.progress * 120) || 1;
    if (st.virtual_sdcard.progress >= 1) { st.print_stats.state = "complete"; finish("completed"); }
  }
  notify("notify_status_update", [{ extruder: st.extruder, heater_bed: st.heater_bed, print_stats: st.print_stats, virtual_sdcard: st.virtual_sdcard, toolhead: st.toolhead, "output_pin fan0": st["output_pin fan0"], gcode_move: st.gcode_move, motion_report: st.motion_report,
    exclude_object: st.exclude_object, configfile: st.configfile, "filament_switch_sensor filament_sensor": st["filament_switch_sensor filament_sensor"] }, Date.now() / 1000]);
  notify("notify_proc_stat_update", [{ cpu: 1 }]);
}, 250);

const PORT = Number(process.env.PORT || 7125);
server.listen(PORT, () => console.log(`nep-Moonraker op :${PORT} (http + /websocket)`));
if (PORT === 7125) 
  http.createServer((req, res) => { res.writeHead(200, { "Content-Type": "image/png" }); res.end(png); })
  .listen(8090, () => console.log("snapshot op :8090"));
