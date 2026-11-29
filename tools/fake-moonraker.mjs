// Nep-Moonraker om de app + relay + ke-bridge te testen zonder echte printer.
// Start:  node tools/fake-moonraker.mjs     (websocket :7125, snapshot :8080)
import { WebSocketServer } from "ws";
import http from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const snapshot = readFileSync(join(here, "..", "web", "icons", "icon-512.png"));

const st = {
  webhooks: { state: "ready", state_message: "Printer is ready" },
  print_stats: { state: "standby", filename: "", print_duration: 0, total_duration: 0, message: "", info: { total_layer: null, current_layer: null } },
  virtual_sdcard: { progress: 0, is_active: false },
  display_status: { progress: 0, message: null },
  extruder: { temperature: 22, target: 0, power: 0 },
  heater_bed: { temperature: 21, target: 0, power: 0 },
  fan: { speed: 0 },
  toolhead: { position: [0, 0, 0, 0], homed_axes: "" },
  gcode_move: { speed_factor: 1 },
};
const files = [
  { path: "Benchy.gcode", modified: Date.now() / 1000 - 3600, size: 3_400_000 },
  { path: "Kalibratiekubus.gcode", modified: Date.now() / 1000 - 86400, size: 800_000 },
];

const wss = new WebSocketServer({ port: 7125, path: "/websocket" });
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
      case "server.info": return ok({ klippy_state: "ready", klippy_connected: true });
      case "server.connection.identify": return ok({ connection_id: 1 });
      case "printer.objects.subscribe": return ok({ eventtime: 1, status: st });
      case "server.files.list": return ok(files);
      case "printer.print.start":
        Object.assign(st.print_stats, { state: "printing", filename: p.filename, print_duration: 0, info: { total_layer: 120, current_layer: 1 } });
        st.virtual_sdcard.progress = 0; st.extruder.target = 210; st.heater_bed.target = 60;
        return ok("ok");
      case "printer.print.pause": st.print_stats.state = "paused"; return ok("ok");
      case "printer.print.resume": st.print_stats.state = "printing"; return ok("ok");
      case "printer.print.cancel": st.print_stats.state = "cancelled"; st.extruder.target = 0; st.heater_bed.target = 0; return ok("ok");
      case "printer.emergency_stop": st.webhooks.state = "shutdown"; notify("notify_klippy_shutdown", []); return ok("ok");
      case "printer.gcode.script": {
        for (const line of String(p.script).split("\n")) {
          const t = line.match(/SET_HEATER_TEMPERATURE HEATER=(\w+) TARGET=(\d+)/);
          if (t) st[t[1]].target = Number(t[2]);
          const f = line.match(/^M106 S(\d+)/); if (f) st.fan.speed = Number(f[1]) / 255;
          const s = line.match(/^M220 S(\d+)/); if (s) st.gcode_move.speed_factor = Number(s[1]) / 100;
          if (/^G28/.test(line)) { st.toolhead.homed_axes = "xyz"; st.toolhead.position = [0, 0, 0, 0]; }
          const g = line.match(/^G1 ([XYZ])(-?[\d.]+)/); if (g) st.toolhead.position["XYZ".indexOf(g[1])] += Number(g[2]);
        }
        notify("notify_gcode_response", ["// ok: " + String(p.script).split("\n")[0]]);
        return ok("ok");
      }
      default:
        return send(ws, { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Onbekend in nep-Moonraker: " + m.method } });
    }
  });
});

setInterval(() => {
  const approach = (h) => { h.temperature += (Math.max(h.target, 21) - h.temperature) * 0.15; h.power = h.target ? 0.6 : 0; };
  approach(st.extruder); approach(st.heater_bed);
  if (st.print_stats.state === "printing") {
    st.print_stats.print_duration += 1; st.print_stats.total_duration += 1;
    st.virtual_sdcard.progress = Math.min(1, st.virtual_sdcard.progress + 0.004);
    st.print_stats.info.current_layer = Math.ceil(st.virtual_sdcard.progress * 120) || 1;
    if (st.virtual_sdcard.progress >= 1) st.print_stats.state = "complete";
  }
  notify("notify_status_update", [{ extruder: st.extruder, heater_bed: st.heater_bed, print_stats: st.print_stats, virtual_sdcard: st.virtual_sdcard, toolhead: st.toolhead, fan: st.fan, gcode_move: st.gcode_move }, Date.now() / 1000]);
  notify("notify_proc_stat_update", [{ cpu: 1 }]);
}, 1000);

http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "image/png" });
  res.end(snapshot);
}).listen(8090, () => console.log("nep-Moonraker op ws://0.0.0.0:7125/websocket, snapshot op :8090"));
