#!/usr/bin/env python3
"""ke_screen: eigen startscherm op het display van de Ender 3 V3 KE.

Het schermgeheugen heeft twee pagina's en Creality's display-server gebruikt
alleen de eerste. Dit programma tekent op de tweede en schakelt om. Het scherm
van Creality blijft dus onaangeroerd en staat er na "Creality-menu" precies zoals
het was. Komt Creality zelf met een melding, dan schakelt dit programma terug.

  - Verschijnt na het opstarten, en 45 seconden nadat je Creality's scherm verlaat.
  - Of meteen: houd het Creality-logo linksboven even vast.

Gebruik:  ke_screen.py            starten
          ke_screen.py --herstel  scherm van Creality terugzetten
"""

import array
import fcntl
import json
import logging
import logging.handlers
import math
import mmap
import os
import select
import signal
import socket
import struct
import sys
import threading
import time

import numpy as np
from PIL import Image, ImageDraw, ImageFont

import ke_model
import ke_theme
from ke_bridge import WebSocket

W, H = 272, 480                       # staand, zoals je ernaar kijkt
FB_W, FB_H = 480, 272                 # liggend, zoals het in het geheugen staat
PAGE = FB_W * FB_H * 4
FBIOGET_VSCREENINFO, FBIOPAN_DISPLAY, FBIOBLANK = 0x4600, 0x4606, 0x4611
EVIOCGRAB = 0x80044590                # _IOW("E", 0x90, int) op MIPS (op ARM/x86: 0x40044590)
BACKLIGHT = "/sys/class/backlight/backlight_pwm0/brightness"
CAL = (8398, -55, -965528, -153, 4911, -1284688)   # wordt vervangen door /etc/pointercal
FONT = "/etc/sysConfig/defData/SourceHanSansCN-Normal.otf"
FONT_ALT = "/usr/lib/python3.8/site-packages/matplotlib/mpl-data/fonts/ttf/DejaVuSans.ttf"
LOG = "/usr/data/printer_data/logs/ke-screen.log"

DIM_AFTER = 240                       # seconden zonder aanraking
SLEEP_AFTER = 600
SENSOR = "filament_switch_sensor filament_sensor"

log = logging.getLogger("ke-screen")
FAN, FAN_PARAM = "output_pin fan0", "gcode_macro PRINTER_PARAM"
SUBSCRIBE = {
    "webhooks": ["state"], "print_stats": ["state", "filename", "print_duration"],
    "virtual_sdcard": ["progress", "file_position"],
    "extruder": ["temperature", "target", "pressure_advance"], "heater_bed": ["temperature", "target"],
    "gcode_move": ["speed_factor", "extrude_factor", "homing_origin"],
    "toolhead": ["position", "homed_axes", "max_velocity", "max_accel", "square_corner_velocity"],
    "bed_mesh": ["probed_matrix"], "configfile": ["save_config_pending"], SENSOR: None,
    "temperature_sensor mcu_temp": ["temperature"],
    FAN: ["value"], FAN_PARAM: ["fan0_min"],
}


# ---------------------------------------------------------------------------
#  Beeld en aanraking
# ---------------------------------------------------------------------------
class Display:
    def __init__(self):
        self.fd = os.open("/dev/fb0", os.O_RDWR)
        self.mem = mmap.mmap(self.fd, PAGE * 2, mmap.MAP_SHARED, mmap.PROT_READ | mmap.PROT_WRITE)

    def pan(self, page):
        info = array.array("I", bytes(160))
        fcntl.ioctl(self.fd, FBIOGET_VSCREENINFO, info)
        info[4], info[5] = 0, page * FB_H
        fcntl.ioctl(self.fd, FBIOPAN_DISPLAY, info)

    def power(self, on):
        fcntl.ioctl(self.fd, FBIOBLANK, 0 if on else 4)

    def show(self, img):
        """Tekent op de tweede pagina."""
        data = img.transpose(Image.ROTATE_90).convert("RGBA").tobytes("raw", "BGRA")
        self.mem[PAGE:PAGE * 2] = data

    def stock_asleep(self):
        """Creality maakt zijn pagina helemaal zwart als het scherm slaapt."""
        a = np.frombuffer(self.mem[:PAGE], np.uint8).reshape(-1, 4)[::13, :3]
        return not a.any()

    def stock(self):
        """Wat staat er op Creality's pagina: "zwart", "home" of "anders" (menu of melding)?"""
        a = np.frombuffer(self.mem[:PAGE], np.uint8).reshape(FB_H, FB_W, 4)[:, :, :3]
        if not a[::7, ::5].any():
            return "zwart"
        icon = a[FB_H - 54:, 430:478]                     # huisje onderin is alleen op Home blauw
        blue = int(((icon[:, :, 0] > 180) & (icon[:, :, 2] < 110)).sum())
        axis = a[FB_H - 32:FB_H - 8]                      # getallen langs de grafiek
        labels = all(axis[:, v - 6:v + 6].max() > 110 for v in range(158, 375, 24))
        return "home" if blue > 200 and labels else "anders"


def read_int(path, default):
    try:
        with open(path) as f:
            return int(f.read())
    except (OSError, ValueError):
        return default


def set_backlight(v):
    try:
        with open(BACKLIGHT, "w") as f:
            f.write(str(v))
    except OSError as e:
        log.warning("Achtergrondlicht: %s", e)


class Touch(threading.Thread):
    """Leest het touchscreen. Zolang ons scherm in beeld is, krijgt Creality
    de aanrakingen niet (EVIOCGRAB)."""

    def __init__(self):
        super().__init__(daemon=True)
        self.fd = os.open("/dev/input/event0", os.O_RDWR | os.O_NONBLOCK)
        self.cal = CAL
        try:
            with open("/etc/pointercal") as f:
                self.cal = tuple(int(v) for v in f.read().split()[:6])
        except (OSError, ValueError):
            pass
        self.rx = self.ry = 0
        self.down = False
        self.last = time.monotonic()
        self.events = []              # ("down"/"up", u, v, tijd)
        self.grabbed = False
        self.ignore_until = 0
        self.wake = threading.Event()

    def pos(self):
        a, b, c, d, e, f = self.cal
        x = (a * self.rx + b * self.ry + c) / 65536.0
        y = (d * self.rx + e * self.ry + f) / 65536.0
        return FB_H - 1 - y, x        # -> staand (u, v)

    def run(self):
        size = struct.calcsize("llHHi")
        while True:
            select.select([self.fd], [], [])
            try:
                data = os.read(self.fd, size * 64)
            except BlockingIOError:
                continue
            except OSError as e:
                log.error("Touchscreen: %s", e)
                time.sleep(1)
                continue
            for i in range(0, len(data) - size + 1, size):
                _, _, typ, code, val = struct.unpack_from("llHHi", data, i)
                if typ == 3 and code == 0:
                    self.rx = val
                elif typ == 3 and code == 1:
                    self.ry = val
                elif typ == 1 and code == 330:
                    self.down = bool(val)
                    now = time.monotonic()
                    if now > self.ignore_until:
                        self.last = now
                    self.events.append(("down" if val else "up", now))
                elif typ == 0:
                    self.wake.set()

    def grab(self, on):
        if on != self.grabbed:
            try:
                fcntl.ioctl(self.fd, EVIOCGRAB, 1 if on else 0)
                self.grabbed = on
            except OSError as e:
                log.warning("Touchscreen %s: %s", "claimen" if on else "vrijgeven", e)
        return self.grabbed == on

    def tap(self, u, v):
        """Een tik nabootsen, om het scherm van Creality wakker te maken."""
        a, b, c, d, e, f = self.cal
        x, y = v * 65536 - c, (FB_H - 1 - u) * 65536 - f
        det = a * e - b * d
        rx, ry = round((x * e - b * y) / det), round((a * y - d * x) / det)
        self.ignore_until = time.monotonic() + 0.8

        def ev(typ, code, val):
            os.write(self.fd, struct.pack("llHHi", 0, 0, typ, code, val))
        ev(3, 0, rx), ev(3, 1, ry), ev(1, 330, 1), ev(0, 0, 0)
        for i in range(12):
            time.sleep(0.02)
            ev(3, 0, rx + (i % 2) * 24), ev(3, 1, ry + (i % 2) * 24), ev(0, 0, 0)
        ev(1, 330, 0), ev(0, 0, 0)


# ---------------------------------------------------------------------------
#  Klipper (via Moonraker)
# ---------------------------------------------------------------------------
class Printer(threading.Thread):
    def __init__(self, url="ws://127.0.0.1:7125/websocket"):
        super().__init__(daemon=True)
        self.url = url
        self.s = {}
        self.ws = None
        self.wait = {}                 # id -> (bij goed, bij fout)
        self.n = 10
        self.estimate = {}
        self.meta = {}
        self.files = None              # None = nog niet geladen
        self.last_job = None
        self.info = {}
        self.colour = None
        self.busy = ""                 # langlopende opdracht, bv. "Bed meten"

    def call(self, method, params=None, on_error=None, on_ok=None):
        ws = self.ws
        if ws is None:
            if on_error:
                on_error("Geen verbinding met Klipper")
            return False
        self.n += 1
        self.wait[self.n] = (on_ok, on_error)
        try:
            ws.send_text(json.dumps({"jsonrpc": "2.0", "method": method, "params": params or {}, "id": self.n}))
            return True
        except Exception as e:
            log.warning("Moonraker: %s", e)
            return False

    def gcode(self, script, label="", on_error=None):
        """Met een label blijft op het scherm staan waar de printer mee bezig is."""
        if label and self.busy:
            if on_error:
                on_error("busy")
            return False
        log.info("Vanaf het scherm: %s", script.replace("\n", " | "))

        def done(_=None):
            if label:
                self.busy = ""

        def failed(msg):
            done()
            if on_error:
                on_error(msg)
        if label:
            self.busy = label
        ok = self.call("printer.gcode.script", {"script": script}, failed, done)
        if not ok:
            done()
        return ok

    def merge(self, new):
        for k, v in (new or {}).items():
            self.s.setdefault(k, {}).update(v or {})

    # -- gegevens die maar af en toe nodig zijn --
    def load_files(self):
        def ok(res):
            keep = [f for f in res if f["path"].lower().endswith(".gcode") and not any(d.startswith(".") for d in f["path"].split("/"))]
            self.files = sorted(keep, key=lambda f: -(f.get("modified") or 0))
        self.call("server.files.list", {"root": "gcodes"}, on_ok=ok)

    def load_meta(self, path):
        def ok(res):
            if len(self.meta) > 40:
                self.meta.clear()
            self.meta[path] = res
            self.estimate[path] = res.get("estimated_time")
        if path not in self.meta:
            self.call("server.files.metadata", {"filename": path}, on_ok=ok)

    def load_history(self):
        def ok(res):
            self.last_job = next((j["filename"] for j in res.get("jobs", []) if j.get("exists")), None)
        self.call("server.history.list", {"limit": 10, "order": "desc"}, on_ok=ok)

    def load_colour(self):
        self.call("server.database.get_item", {"namespace": "ke_app", "key": "kleur"}, on_ok=lambda r: setattr(self, "colour", r.get("value")))

    def load_info(self):
        i = self.info
        try:
            s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            try:
                s.connect(("192.0.2.1", 9))        # verstuurt niets, kiest alleen het juiste adres
                i["ip"] = s.getsockname()[0]
            finally:
                s.close()
        except OSError:
            i["ip"] = ""
        with open("/proc/meminfo") as f:
            i["mem"] = "%d MB" % (int(next(x for x in f if x.startswith("MemAvailable")).split()[1]) // 1024)
        with open("/proc/uptime") as f:
            i["up"] = duration(float(f.read().split()[0]))
        st = os.statvfs("/usr/data")
        i["disk"] = nl(st.f_bavail * st.f_frsize / 1e9, 1) + " GB"

        def ok(res):
            t = res.get("job_totals", {})
            i["jobs"], i["hours"] = str(int(t.get("total_jobs", 0))), "%d uur" % round(t.get("total_print_time", 0) / 3600)
        self.call("server.history.totals", on_ok=ok)

    def subscribe(self):
        self.call("printer.objects.subscribe", {"objects": SUBSCRIBE}, on_ok=lambda r: self.merge(r.get("status")))

    def run(self):
        while True:
            ws = None
            try:
                ws = self.ws = WebSocket(self.url)
                self.call("server.connection.identify", {"client_name": "ke-screen", "version": "2", "type": "display",
                                                         "url": "https://github.com/BeerGames5/ke-app"})
                self.subscribe()
                self.load_history()
                self.load_colour()
                while True:
                    op, data = ws.recv()
                    if op != 1:
                        continue
                    m = json.loads(data.decode("utf-8"))
                    method = m.get("method")
                    if method == "notify_status_update":
                        self.merge(m["params"][0])
                    elif method == "notify_klippy_ready":
                        self.subscribe()
                    elif method == "notify_filelist_changed" and self.files is not None:
                        self.load_files()
                    elif method in ("notify_klippy_shutdown", "notify_klippy_disconnected"):
                        self.busy = ""
                        if self.get("print_stats", "state", "") in ("printing", "paused"):
                            self.merge({"print_stats": {"state": "error"}})
                    elif m.get("id") in self.wait:
                        good, bad = self.wait.pop(m["id"])
                        if "error" in m:
                            if bad:
                                bad((m["error"] or {}).get("message", "Fout"))
                        elif good:
                            good(m.get("result"))
            except Exception as e:
                log.warning("Moonraker: %s", e)
            finally:
                self.ws = None
                self.busy = ""
                self.wait.clear()
                if ws:
                    ws.close()
            time.sleep(3)

    def get(self, obj, key, default=0):
        v = self.s.get(obj, {}).get(key)
        return default if v is None else v

    def fan(self):
        v = self.get(FAN, "value") * 255
        lo = self.get(FAN_PARAM, "fan0_min")
        return 0 if v <= 0 else max(0, min(100, int(round((v - lo) / (255.0 - lo) * 100)))) if lo < 255 else 100


# ---------------------------------------------------------------------------
#  Live model: lagen worden van onder naar boven getekend, dus wat later komt
#  ligt altijd vooraan. Alleen het nieuwe stuk hoeft er steeds bij.
# ---------------------------------------------------------------------------
class ModelPainter:
    YAW, PITCH = 0.62, 0.56

    def __init__(self, path, w, h, col, bg):
        self.w, self.h = w, h
        self.bg = bg
        self.kinds = np.array([col[k] for k in ("outer", "inner", "skin", "fill", "aid", "aid", "aid")], np.float32)
        self.ghost, self.hot = np.array(col["ghost"], np.uint8), np.array((255, 255, 255), np.uint8)
        head, self.lz, self.lp, self.off, self.vs, self.kind, pts = ke_model.load(path)
        self.size = head["size"]
        n = len(self.kind)
        cnt = np.diff(self.vs).astype(np.intp)
        poly_layer = np.repeat(np.arange(len(self.lz)), np.diff(self.lp).astype(np.intp))
        z = np.repeat(self.lz[poly_layer], cnt)
        c, s = np.cos(self.YAW), np.sin(self.YAW)
        x, y = pts[:, 0].astype(np.float32) * 0.01, pts[:, 1].astype(np.float32) * 0.01
        su = x * c + y * s
        sv = -((-x * s + y * c) * np.sin(self.PITCH) + z * np.cos(self.PITCH))
        k = min((w - 12) / max(1e-3, su.max() - su.min()), (h - 12) / max(1e-3, sv.max() - sv.min()), 6)
        self.u = ((su - (su.max() + su.min()) / 2) * k + w / 2).astype(np.float32)
        self.v = ((sv - (sv.max() + sv.min()) / 2) * k + h / 2).astype(np.float32)
        # Lijnstukjes: i -> i+1, behalve op de grens tussen twee lijnen.
        ok = np.ones(len(pts), bool)
        ok[self.vs[1:].astype(np.intp) - 1] = False
        self.seg = np.nonzero(ok)[0]
        self.seg_end = np.cumsum(cnt - 1)         # per lijn: aantal stukjes tot en met
        self.seg_kind = np.repeat(self.kind, cnt - 1)
        dx, dy = np.diff(x, append=0)[self.seg], np.diff(y, append=0)[self.seg]
        ln = np.sqrt(dx * dx + dy * dy) + 1e-6
        self.dark = np.array(col["shade"], np.float32)
        self.shade = (0.45 + 0.55 * np.abs(dx * 0.86 - dy * 0.5) / ln).astype(np.float32)
        self.canvas = bg.copy()
        self.ghost_at = 0
        self.done = 0
        self.n = len(self.seg)

    def raster(self, dst, idx, col):
        i = self.seg[idx]
        u0, v0, u1, v1 = self.u[i], self.v[i], self.u[i + 1], self.v[i + 1]
        steps = np.maximum(1, np.ceil(np.maximum(np.abs(u1 - u0), np.abs(v1 - v0)))).astype(np.intp)
        which = np.repeat(np.arange(len(i)), steps)
        first = np.repeat(np.cumsum(steps) - steps, steps)
        t = (np.arange(len(which)) - first + 0.5) / steps[which]
        px = np.clip((u0[which] + (u1 - u0)[which] * t).astype(np.intp), 0, self.w - 1)
        py = np.clip((v0[which] + (v1 - v0)[which] * t).astype(np.intp), 0, self.h - 2)
        c = col[which] if getattr(col, "ndim", 1) == 2 else col
        dst[py + 1, px] = c
        dst[py, px] = c

    def target(self, file_pos):
        p = int(np.searchsorted(self.off, file_pos, side="right"))
        if p >= len(self.off):
            return self.n, len(self.lz) - 1
        start = int(self.seg_end[p - 1]) if p else 0
        lo = int(self.off[p - 1]) if p else max(0, int(self.off[0]) - 200)
        f = max(0.0, min(1.0, (file_pos - lo) / max(1.0, float(self.off[p]) - lo)))
        layer = int(np.searchsorted(self.lp, p, side="right")) - 1
        return start + int((int(self.seg_end[p]) - start) * f), layer

    def advance(self, seg_target, budget=0.12):
        """Tekent bij tot seg_target, in stukjes. Geeft True als er nog meer is."""
        end = time.monotonic() + budget
        if seg_target < self.done:                 # nieuwe start van hetzelfde bestand
            self.done = self.ghost_at = 0
            self.canvas[:] = self.bg
        while self.ghost_at < self.n:              # eerst de vage contour van het geheel
            r = np.arange(self.ghost_at, min(self.n, self.ghost_at + 4000))
            r = r[self.seg_kind[r] == ke_model.OUTER]
            if len(r):
                self.raster(self.canvas, r, self.ghost)
            self.ghost_at += 4000
            if time.monotonic() > end:
                return True
        while self.done < seg_target:
            r = np.arange(self.done, min(seg_target, self.done + 3000))
            self.raster(self.canvas, r, (self.dark + (self.kinds[self.seg_kind[r]] - self.dark) * self.shade[r, None]).astype(np.uint8))
            self.done = int(r[-1]) + 1
            if time.monotonic() > end:
                return self.done < seg_target
        return False

    def frame(self, hot=True):
        out = self.canvas.copy()
        if hot and self.done:
            self.raster(out, np.arange(max(0, self.done - 50), self.done), self.hot)
        # Alleen het model zelf, zodat de meter eromheen zichtbaar blijft.
        drawn = (out != self.bg).any(2)
        return Image.fromarray(out), Image.fromarray(drawn.astype(np.uint8) * 255)


# ---------------------------------------------------------------------------
#  Tekenhulpjes: gladde hoeken en lijn-iconen (PIL 7 kan dat zelf niet)
# ---------------------------------------------------------------------------
SS = 4                                # op 4x tekenen en verkleinen = gladde randen

# Lijnen op een raster van 24x24; ("o", x, y, r) is een cirkel, ("f", ...) een gevuld vlak.
ICONS = {
    "heat": [[(6, 3), (8, 7), (5, 11), (7, 15)], [(12, 3), (14, 7), (11, 11), (13, 15)], [(18, 3), (20, 7), (17, 11), (19, 15)], [(3, 20), (21, 20)]],
    "move": [[(12, 3), (12, 21)], [(3, 12), (21, 12)], [(9, 6), (12, 3), (15, 6)], [(9, 18), (12, 21), (15, 18)], [(6, 9), (3, 12), (6, 15)], [(18, 9), (21, 12), (18, 15)]],
    "spool": [("o", 12, 12, 9), ("o", 12, 12, 3), [(21, 12), (21, 21)]],
    "tune": [[(5, 4), (5, 8)], ("o", 5, 11, 2.4), [(5, 14), (5, 20)], [(12, 4), (12, 12)], ("o", 12, 15, 2.4), [(12, 18), (12, 20)], [(19, 4), (19, 5)], ("o", 19, 8, 2.4), [(19, 11), (19, 20)]],
    "target": [("o", 12, 12, 7), [(12, 2), (12, 8)], [(12, 16), (12, 22)], [(2, 12), (8, 12)], [(16, 12), (22, 12)]],
    "nozzle": [[(7, 3), (17, 3), (17, 10), (13, 16), (11, 16), (7, 10), (7, 3)], [(12, 19), (12, 22)]],
    "bed": [[(2, 19), (22, 19)], [(6, 4), (8, 8), (5, 11), (7, 15)], [(12, 4), (14, 8), (11, 11), (13, 15)], [(18, 4), (20, 8), (17, 11), (19, 15)]],
    "fan": [("o", 12, 12, 2), [(12, 9), (10, 5), (13, 2), (17, 4), (15, 9)], [(15, 12), (19, 10), (22, 13), (20, 17), (15, 15)], [(12, 15), (14, 19), (11, 22), (7, 20), (9, 15)], [(9, 12), (5, 14), (2, 11), (4, 7), (9, 9)]],
    "wave": [[(2, 12), (5, 12), (8, 4), (12, 20), (16, 7), (18, 12), (22, 12)]],
    "swap": [[(3, 8), (20, 8), (16, 4)], [(21, 16), (4, 16), (8, 20)]],
    "grid": [("f", (3, 3), (10, 3), (10, 10), (3, 10)), ("f", (14, 3), (21, 3), (21, 10), (14, 10)), ("f", (3, 14), (10, 14), (10, 21), (3, 21)), ("f", (14, 14), (21, 14), (21, 21), (14, 21))],
    "right": [[(9, 4), (17, 12), (9, 20)]],
    "folder": [[(3, 19), (3, 5), (9, 5), (11, 8), (21, 8), (21, 19), (3, 19)]],
    "back": [[(15, 4), (7, 12), (15, 20)]],
    "up": [[(4, 15), (12, 7), (20, 15)]],
    "down": [[(4, 9), (12, 17), (20, 9)]],
    "home": [[(3, 12), (12, 4), (21, 12)], [(6, 10), (6, 20), (18, 20), (18, 10)]],
    "pause": [("f", (6, 4), (10, 4), (10, 20), (6, 20)), ("f", (14, 4), (18, 4), (18, 20), (14, 20))],
    "play": [("f", (7, 4), (20, 12), (7, 20))],
    "stop": [("f", (6, 6), (18, 6), (18, 18), (6, 18))],
    "minus": [[(5, 12), (19, 12)]],
    "plus": [[(5, 12), (19, 12)], [(12, 5), (12, 19)]],
}
_masks = {}


def round_mask(w, h, r):
    key = (w, h, r)
    if key not in _masks:
        if len(_masks) > 90:
            _masks.clear()
        m = Image.new("L", (w * SS, h * SS), 0)
        g, R, X, Y = ImageDraw.Draw(m), r * SS, w * SS - 1, h * SS - 1
        g.rectangle((R, 0, X - R, Y), fill=255)
        g.rectangle((0, R, X, Y - R), fill=255)
        for x, y in ((0, 0), (X - 2 * R, 0), (0, Y - 2 * R), (X - 2 * R, Y - 2 * R)):
            g.ellipse((x, y, x + 2 * R, y + 2 * R), fill=255)
        _masks[key] = m.resize((w, h), Image.BOX)
    return _masks[key]


def icon_mask(name, size, width=2.0):
    key = (name, size, width)
    if key not in _masks:
        k = size * SS / 24.0
        m = Image.new("L", (size * SS, size * SS), 0)
        g, lw = ImageDraw.Draw(m), max(1, int(round(width * k)))
        for part in ICONS[name]:
            if part[0] == "o":
                _, x, y, r = part
                g.ellipse([(x - r) * k - lw / 2, (y - r) * k - lw / 2, (x + r) * k + lw / 2, (y + r) * k + lw / 2], fill=255)
                g.ellipse([(x - r) * k + lw / 2, (y - r) * k + lw / 2, (x + r) * k - lw / 2, (y + r) * k - lw / 2], fill=0)
            elif part[0] == "f":
                g.polygon([(x * k, y * k) for x, y in part[1:]], fill=255)
            else:
                pts = [(x * k, y * k) for x, y in part]
                g.line(pts, fill=255, width=lw)
                for x, y in pts:
                    g.ellipse((x - lw / 2, y - lw / 2, x + lw / 2, y + lw / 2), fill=255)
        _masks[key] = m.resize((size, size), Image.BOX)
    return _masks[key]


def nl(v, d=2):
    return ("%.*f" % (d, abs(v))).replace(".", ",")


def duration(sec):
    m = int(max(0, sec) // 60)
    return "%du %02dm" % (m // 60, m % 60) if m >= 60 else "%d min" % m


def nice(path):
    name = os.path.basename(path or "")
    name = name[:-6] if name.lower().endswith(".gcode") else name
    return name[8:].strip(" -") if name.upper().startswith("CE3V3KE_") else name.strip()


def plain_error(msg):
    msg = str(msg)
    low = msg.lower()
    for part, text in (("home", "Eerst homen"), ("extrude below", "Nozzle is te koud"), ("extrude only", "Te veel filament in \u00e9\u00e9n keer"),
                       ("out of range", "Zo ver kan hij niet"), ("shutdown", "Klipper is gestopt"), ("busy", "Printer is nog bezig")):
        if part in low:
            return text
    return msg[:60]


# ---------------------------------------------------------------------------
#  Schermen
# ---------------------------------------------------------------------------
TILES = [("files", "Bestanden", "folder"), ("heat", "Verwarmen", "heat"), ("move", "Bewegen", "move"),
         ("filament", "Filament", "spool"), ("tune", "Bijstellen", "tune"), ("calib", "Kalibreren", "target")]
MODES = [("Stil", 60), ("Normaal", 100), ("Sport", 125), ("Turbo", 150)]      # printsnelheid in procenten
VIEW_LIVE, VIEW_HOME = (46, 78, 180, 140), (62, 88, 148, 104)                  # x, y, breedte, hoogte van het model
PRESETS = [("PLA", 200, 60), ("PETG", 240, 80), ("TPU", 230, 60)]
CALS = [
    # sleutel, naam, uitleg op de lijst, vraag, gcode
    ("mesh", "Bed meten", "25 punten, 3 min", "De printer homet en meet het bed op 25 punten. Het bed moet leeg zijn.", "G29"),
    ("pidn", "Nozzle", "op 220 \u00b0C, 5 min", "De nozzle wordt een paar keer heet, tot 220 \u00b0C. Raak hem niet aan.", "PID_CALIBRATE HEATER=extruder TARGET=220"),
    ("pidb", "Bedtemperatuur", "op 60 \u00b0C, 10 min", "Het bed wordt een paar keer warm, tot 60 \u00b0C.", "PID_CALIBRATE HEATER=heater_bed TARGET=60"),
    ("shx", "Trillingen X", "schudt hard", "De printer homet en schudt een paar minuten hard. Het bed moet leeg zijn.", "INPUTSHAPER_X"),
    ("shy", "Trillingen Y", "schudt hard", "De printer homet en schudt een paar minuten hard. Het bed moet leeg zijn.", "INPUTSHAPER_Y"),
]
PER_PAGE = 5


class UI:
    def __init__(self, display, touch, printer, models, gcodes="/usr/data/printer_data/gcodes"):
        self.d, self.t, self.p, self.models, self.gcodes = display, touch, printer, models, gcodes
        self.fonts, self.words = {}, {}
        self.page = "home"
        self.shown = False
        self.sleeping = False
        self.opened = 0
        self.asleep = False
        self.light = read_int(BACKLIGHT, 225)
        self.dimmed = False
        self.painter = None
        self.painter_file = None
        self.painter_msg = ""
        self.next_try = 0
        self.buttons = []              # (x0, y0, x1, y1, naam)
        self.pressed = None
        self.press_at = None           # (u, v, tijd) van de huidige aanraking
        self.holds = {}
        self.last_state = None
        self.mine_until = 0            # pauze of stop kwam van dit scherm
        self.dismissed = None          # klare print die is weggetikt
        self.step = 10
        self.tune_page = 0
        self.file_page = 0
        self.file = None
        self.ask = None                # vraag die bevestigd moet worden
        self.toast_msg = None
        self.stock_was = "zwart"
        self.stock_other = 0
        self.first = True
        self.more = False
        self.set_theme(ke_theme.DEFAULT)

    def set_theme(self, hexa):
        self.hex = hexa
        self.c = ke_theme.theme(hexa)
        # Antraciet met licht achter het model; wat ruis tegen zichtbare banen.
        yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
        d = np.clip(np.hypot((xx - W / 2) / 230.0, (yy - 146) / 330.0), 0, 1)[:, :, None]
        stops = [np.array(v, np.float32) for v in ((52, 56, 64), (24, 26, 30), (14, 15, 18))]
        bg = np.where(d < 0.6, stops[0] + (stops[1] - stops[0]) * (d / 0.6), stops[1] + (stops[2] - stops[1]) * ((d - 0.6) / 0.4))
        self.bg = np.clip(bg + np.random.RandomState(1).rand(H, W, 1).astype(np.float32) * 1.6 - 0.3, 0, 255).astype(np.uint8)
        self.bg_img = Image.fromarray(self.bg)
        self.slabs, self.thumbs, self.gauge_base = {}, {}, None
        self.painter = self.painter_file = None

    def font(self, size):
        if size not in self.fonts:
            try:
                self.fonts[size] = ImageFont.truetype(FONT, size)
            except OSError:
                self.fonts[size] = ImageFont.truetype(FONT_ALT, size)
        return self.fonts[size]

    # -- toestand -------------------------------------------------------------
    def state(self):
        return self.p.get("print_stats", "state", "standby")

    def printing(self):
        return self.state() in ("printing", "paused")

    def base_page(self):
        """Startscherm, of het live model als er een print loopt of net klaar is."""
        done = self.state() == "complete" and self.dismissed != self.p.get("print_stats", "filename", "")
        return "live" if self.printing() or done else "home"

    def toast(self, text, sec=3.5):
        self.toast_msg = (text, time.monotonic() + sec)

    # -- tonen en verbergen ---------------------------------------------------
    def show(self, page=None):
        self.page = page or self.base_page()
        self.light = max(self.light, read_int(BACKLIGHT, 225)) if self.dimmed else read_int(BACKLIGHT, 225)
        self.asleep = self.d.stock_asleep()
        self.draw()
        self.d.power(True)
        self.d.pan(1)
        # Pas claimen als de vinger los is: anders ziet Creality het loslaten
        # nooit en negeert het straks de eerste tik.
        self.release()
        if not self.t.grab(True):
            # Zonder claim zou Creality's scherm elke tik ook krijgen: dan niet openen.
            self.d.pan(0)
            self.t.last = time.monotonic() + 600
            return False
        self.t.events.clear()
        self.shown, self.opened, self.stock_other = True, time.monotonic(), 0
        self.stock_was = self.d.stock()
        log.info("Scherm geopend: %s", self.page)
        return True

    def release(self):
        end = time.monotonic() + 5
        while self.t.down and time.monotonic() < end:
            time.sleep(0.02)
        time.sleep(0.08)               # Creality de tijd geven om het te lezen

    def hide(self):
        self.release()
        self.wake_up()
        self.undim()
        asleep = self.d.stock_asleep()
        self.d.pan(0)
        self.t.grab(False)
        self.shown = False
        self.t.events.clear()
        self.t.last = time.monotonic()
        if asleep:
            self.t.tap(136, 200)       # eerste tik maakt Creality alleen wakker
            time.sleep(0.3)
            self.t.events.clear()
        log.info("Scherm gesloten")

    def dim(self):
        if not self.dimmed:
            self.dimmed = True
            set_backlight(min(self.light, 60))

    def undim(self):
        if self.dimmed:
            self.dimmed = False
            set_backlight(self.light)

    def sleep(self):
        if not self.sleeping:
            self.sleeping = True
            self.d.power(False)
            log.info("Scherm uit")

    def wake_up(self):
        if self.sleeping:
            self.sleeping = False
            self.d.power(True)
            if self.shown:
                self.d.pan(1)

    # -- waarden --------------------------------------------------------------
    def held(self, key, actual):
        h = self.holds.get(key)
        if h and time.monotonic() < h[1] and abs(h[0] - actual) > 1e-4:
            return h[0]
        self.holds.pop(key, None)
        return actual

    def rows(self):
        g = self.p.get
        z = (g("gcode_move", "homing_origin", None) or [0, 0, 0, 0])[2]
        deg = lambda v: "%d \u00b0C" % v if v else "uit"
        pct = lambda v: "%d%%" % v
        return [
            ("z", "Nozzle-hoogte", self.held("z", round(z, 3)), 0.01, -1, 1, lambda v: ("+" if v > 0.001 else "\u2212" if v < -0.001 else "") + nl(v) + " mm"),
            ("speed", "Printsnelheid", self.held("speed", round(g("gcode_move", "speed_factor", 1) * 100)), 5, 50, 200, pct),
            ("flow", "Filamenttoevoer", self.held("flow", round(g("gcode_move", "extrude_factor", 1) * 100)), 1, 75, 125, pct),
            ("fan", "Ventilator", self.held("fan", self.p.fan()), 5, 0, 100, lambda v: "%d%%" % v if v else "uit"),
            ("hot", "Nozzle", self.held("hot", round(g("extruder", "target"))), 5, 0, 300, deg),
            ("bed", "Bed", self.held("bed", round(g("heater_bed", "target"))), 5, 0, 110, deg),
            ("vel", "Maximale snelheid", self.held("vel", round(g("toolhead", "max_velocity", 500))), 25, 50, 500, lambda v: "%d mm/s" % v),
            ("acc", "Versnelling", self.held("acc", round(g("toolhead", "max_accel", 5000))), 500, 500, 8000, lambda v: "%d mm/s\u00b2" % v),
            ("scv", "Snelheid in bochten", self.held("scv", round(g("toolhead", "square_corner_velocity", 5))), 1, 1, 20, lambda v: "%d mm/s" % v),
            ("pa", "Pressure advance", self.held("pa", round(g("extruder", "pressure_advance", 0), 4)), 0.002, 0, 0.2, lambda v: nl(v, 3)),
        ]

    def adjust(self, key, sign):
        for k, _, val, step, lo, hi, _ in self.rows():
            if k != key:
                continue
            if key == "z" and "z" not in str(self.p.get("toolhead", "homed_axes", "")):
                return self.toast("Kan pas als hij gehomed is")
            if key == "hot" and sign > 0 and val == 0:
                step = 200                 # in één keer naar een bruikbare temperatuur
            if key == "bed" and sign > 0 and val == 0:
                step = 50
            new = round(max(lo, min(hi, val + sign * step)), 3)
            if abs(new - val) < 1e-6:
                return
            script = {
                "z": "SET_GCODE_OFFSET Z_ADJUST=%.3f MOVE=1" % (new - val),
                "speed": "M220 S%d" % new, "flow": "M221 S%d" % new,
                "fan": "M106 S%d" % round(new * 2.55) if new else "M107",
                "hot": "SET_HEATER_TEMPERATURE HEATER=extruder TARGET=%d" % new,
                "bed": "SET_HEATER_TEMPERATURE HEATER=heater_bed TARGET=%d" % new,
                "vel": "SET_VELOCITY_LIMIT VELOCITY=%d" % new, "acc": "SET_VELOCITY_LIMIT ACCEL=%d" % new,
                "scv": "SET_VELOCITY_LIMIT SQUARE_CORNER_VELOCITY=%d" % new, "pa": "SET_PRESSURE_ADVANCE ADVANCE=%.3f" % new,
            }[key]
            if self.p.gcode(script):
                self.holds[key] = (new, time.monotonic() + 5)

    def set_temps(self, hot, bed):
        if self.p.gcode("SET_HEATER_TEMPERATURE HEATER=extruder TARGET=%d\nSET_HEATER_TEMPERATURE HEATER=heater_bed TARGET=%d" % (hot, bed)):
            self.holds["hot"], self.holds["bed"] = (hot, time.monotonic() + 5), (bed, time.monotonic() + 5)

    # -- bouwstenen -----------------------------------------------------------
    def glyphs(self, s, size, bold):
        """Tekst als masker: groot getekend, iets smaller gemaakt en verkleind. Zo kan
        het met \u00e9\u00e9n lettertype op de printer toch vet en strak."""
        key = (s, size, bold)
        if key not in self.words:
            if len(self.words) > 260:
                self.words.clear()
            f, k = self.font(size * 3), int(round(size * 3 * 0.028)) if bold else 0
            w, h = self.g.textsize(s, font=f, stroke_width=k)
            m = Image.new("L", (max(1, w), h + 6), 0)
            ImageDraw.Draw(m).text((0, 0), s, font=f, fill=255, stroke_width=k, stroke_fill=255)
            top, cap = f.getoffset("H")[1] + k, f.getmask("H").size[1]
            m = m.resize((max(1, int(round(w * 0.95 / 3))), (h + 6) // 3), Image.LANCZOS)
            self.words[key] = (m, (top + cap / 2.0) / 3)
        return self.words[key]

    def width(self, s, size, bold=True):
        return self.glyphs(s, size, bold)[0].size[0] if s else 0

    def label(self, x, cy, s, size, col=None, anchor="l", bold=True):
        """Tekst waarvan het midden van de hoofdletters op cy ligt."""
        if not s:
            return 0
        m, mid = self.glyphs(s, size, bold)
        w = m.size[0]
        x = x - (w if anchor == "r" else w // 2 if anchor == "c" else 0)
        self.img.paste(col or self.c["ink"], (int(x), int(round(cy - mid))), m)
        return w

    def fit(self, s, size, width, bold=True):
        if self.width(s, size, bold) <= width:
            return s
        while len(s) > 3 and self.width(s + "\u2026", size, bold) > width:
            s = s[:-1].rstrip()
        return s + "\u2026"

    def wrap(self, s, size, width, bold=False):
        lines, cur = [], ""
        for word in s.split():
            t = (cur + " " + word).strip()
            if cur and self.width(t, size, bold) > width:
                lines.append(cur)
                cur = word
            else:
                cur = t
        return lines + [cur]

    def rr(self, box, r, col):
        x0, y0, x1, y1 = [int(v) for v in box]
        self.img.paste(col, (x0, y0), round_mask(x1 - x0, y1 - y0, min(r, (x1 - x0) // 2, (y1 - y0) // 2)))

    def slab(self, box, r, kind):
        """Vlak met diepte: licht van boven, een glansrand en een schaduw eronder."""
        x0, y0, x1, y1 = [int(v) for v in box]
        w, h = x1 - x0, y1 - y0
        key = (w, h, r, kind)
        if key not in self.slabs:
            if len(self.slabs) > 70:
                self.slabs.clear()
            top, bot, shine = self.c["slab"][kind]
            t = np.linspace(0, 1, h)[:, None, None]
            a = np.repeat(np.array(top, float) * (1 - t) + np.array(bot, float) * t, w, 1)
            full = np.asarray(round_mask(w, h, r), float) / 255
            down = np.vstack([np.zeros((1, w)), full[:-1]])
            edge = np.clip(full - down, 0, 1)[:, :, None]              # bovenste rand van de vorm
            a += (np.array(shine, float) - a) * edge * (1 if kind != "well" else 0.0)
            self.slabs[key] = Image.fromarray(np.clip(a, 0, 255).astype(np.uint8))
        m = round_mask(w, h, r)
        if kind != "well":
            self.img.paste((8, 9, 11), (x0, y0 + 2), m)
        self.img.paste(self.slabs[key], (x0, y0), m)

    def icon(self, name, cx, cy, size, col=None, width=2.0):
        self.img.paste(col or self.c["ink"], (int(cx - size / 2), int(cy - size / 2)), icon_mask(name, size, width))

    def hit(self, box, name):
        self.buttons.append(tuple(box) + (name,))
        return self.pressed == name

    def button(self, box, name, label=None, icon=None, kind="key", size=17, off=False, r=13, below=False):
        """kind: "key" gewoon, "go" in accentkleur, "pan" rustig vlak. below: icoon boven de tekst."""
        c = self.c
        down = not off and self.hit(box, name)
        self.slab(box, r, "off" if off else "godown" if down and kind == "go" else "down" if down else kind)
        ink = c["mute"] if off else c["go_ink"] if kind == "go" else c["ink"]
        cx, cy = (box[0] + box[2]) // 2, (box[1] + box[3]) // 2
        if icon and label and below:
            self.icon(icon, cx, cy - 11, 25, ink, 1.9)
            self.label(cx, cy + 17, label, size, ink, "c")
        elif icon and label:
            w = self.width(label, size)
            self.icon(icon, cx - w // 2 - 5, cy, 19, ink)
            self.label(cx + 10, cy, label, size, ink, "c")
        elif icon:
            self.icon(icon, cx, cy, 24, ink)
        elif label:
            self.label(cx, cy, label, size, ink, "c")

    def header(self, title, back="home"):
        self.button((8, 7, 48, 43), "go:" + back, None, "back", r=12)
        self.label(60, 25, title, 21)

    def modes(self, y, h, size=14):
        """Printstand: vier vaste snelheden."""
        c = self.c
        self.slab((10, y, 262, y + h), 13, "well")
        now = round(self.held("speed", round(self.p.get("gcode_move", "speed_factor", 1) * 100)))
        for i, (name, pct) in enumerate(MODES):
            box = (13 + i * 62, y + 3, 13 + i * 62 + 60, y + h - 3)
            down = self.hit((10 + i * 63, y, 10 + (i + 1) * 63, y + h), "mode:%d" % pct)
            if now == pct or down:
                self.slab(box, 10, "down" if down else "on")
            self.label((box[0] + box[2]) // 2, y + h // 2, name, size, c["ink"] if now == pct else c["dim"], "c")

    # -- de meter --------------------------------------------------------------
    def gauge(self, cx, cy, r, frac, w=7):
        """Boog van 260 graden met streepjes; het gevulde deel loopt van donker naar licht."""
        key, size = (cx, cy, r, w), 2 * r + 2 * w
        if self.gauge_base is None or self.gauge_base[0] != key:
            def arc(a0, a1):
                k = 3
                m = Image.new("L", (size * k, size * k), 0)
                g, mid = ImageDraw.Draw(m), size * k / 2.0
                g.arc((mid - (r + w / 2.0) * k, mid - (r + w / 2.0) * k, mid + (r + w / 2.0) * k, mid + (r + w / 2.0) * k), a0, a1, fill=255, width=w * k)
                for a in (a0, a1):
                    x, y, q = mid + r * k * math.cos(math.radians(a)), mid + r * k * math.sin(math.radians(a)), w * k / 2.0
                    g.ellipse((x - q, y - q, x + q, y + q), fill=255)
                return m.resize((size, size), Image.BOX)
            yy, xx = np.mgrid[0:size, 0:size] - size / 2.0
            ang = (np.degrees(np.arctan2(yy, xx)) - 140) % 360
            a, b = [np.array(self.c[k], float) for k in ("arc0", "arc1")]
            t = np.clip(ang / 260.0, 0, 1)[:, :, None]
            self.gauge_base = (key, arc, Image.fromarray((a * (1 - t) + b * t).astype(np.uint8)), arc(140, 400))
            self.gauge_on = (None, None)
        _, arc, colours, track = self.gauge_base
        at = (cx - size // 2, cy - size // 2)
        self.img.paste(self.c["track"], at, track)
        step = int(round(frac * 260))
        if step > 0:
            if self.gauge_on[0] != step:
                self.gauge_on = (step, arc(140, 140 + step))
            self.img.paste(colours, at, self.gauge_on[1])
        for i in range(41):
            a, big = math.radians(140 + 260 * i / 40.0), i % 5 == 0
            r0, r1 = r - w - 4, r - w - (12 if big else 8)
            lit = step > 0 and i / 40.0 <= frac
            self.g.line((cx + r0 * math.cos(a), cy + r0 * math.sin(a), cx + r1 * math.cos(a), cy + r1 * math.sin(a)),
                        fill=self.c["arc1"] if lit else self.c["tick"], width=2 if big else 1)

    # -- tekenen --------------------------------------------------------------
    def draw(self):
        self.img = self.bg_img.copy()
        self.g = ImageDraw.Draw(self.img)
        self.buttons = []
        getattr(self, "draw_" + self.page)()
        if self.toast_msg:
            if time.monotonic() > self.toast_msg[1]:
                self.toast_msg = None
            else:
                lines = self.wrap(self.toast_msg[0], 16, W - 56, True)[:3]
                h = 22 + 21 * len(lines)
                self.rr((10, 52, W - 10, 52 + h), 13, self.c["ink"])
                for i, s in enumerate(lines):
                    self.label(W // 2, 73 + i * 21, s, 16, (20, 21, 24), "c")
        self.d.show(self.img)

    def pill(self, box, name, icon, text, lit):
        down = self.hit(box, name)
        self.slab(box, 13, "down" if down else "pan")
        w = self.width(text, 19)
        x = (box[0] + box[2] - w - 21) // 2
        self.icon(icon, x + 8, (box[1] + box[3]) // 2, 18, self.c["accent"] if lit else self.c["dim"])
        self.label(x + 21, (box[1] + box[3]) // 2, text, 19)

    def pills(self, y, h, fan=True):
        g = self.p.get
        items = [("go:heat", "nozzle", "%d\u00b0" % round(g("extruder", "temperature")), g("extruder", "target")),
                 ("go:heat", "bed", "%d\u00b0" % round(g("heater_bed", "temperature")), g("heater_bed", "target"))]
        pct = self.held("fan", self.p.fan())
        items.append(("go:tune", "fan", "%d%%" % pct if pct else "uit", pct))
        for i, (name, icon, text, lit) in enumerate(items):
            x = 10 + i * 86
            self.pill((x, y, x + 80, y + h), name, icon, text, lit)

    def paste_model(self, hot, view):
        im, mask = self.painter.frame(hot)
        self.img.paste(im, view[:2], mask)

    def draw_home(self):
        c, p = self.c, self.p
        hot = p.get("extruder", "target") or p.get("heater_bed", "target")
        self.label(12, 21, time.strftime("%H:%M"), 23)
        if self.printing():
            state = "Print loopt"
        else:
            state = "Klipper start op" if p.ws is None else p.busy or ("Verwarmt" if hot else "Klaar om te printen")
        w = self.label(W - 12, 21, state, 15, c["dim"], "r")
        self.rr((W - 12 - w - 13, 17, W - 12 - w - 6, 24), 3, (255, 190, 80) if p.ws is None or p.busy or hot else (77, 224, 139))

        if self.printing():
            frac = p.get("virtual_sdcard", "progress")
            self.gauge(136, 142, 92, frac)
            self.label(136, 128, "%d%%" % int(frac * 100), 44, c["ink"], "c")
            self.button((76, 160, 196, 200), "go:live", "Naar de print", kind="go", size=15, r=12)
        else:
            self.gauge(136, 142, 92, 0)
            if p.last_job:
                self.hit((40, 44, 232, 210), "last")
                if self.painter:
                    self.more = self.painter.advance(self.painter.n)
                    self.paste_model(False, VIEW_HOME)
                elif self.painter_msg:
                    self.label(136, 132, self.painter_msg, 14, c["dim"], "c", False)
                self.label(136, 206, self.fit(nice(p.last_job), 15, 170), 15, c["ink"], "c")
            else:
                self.label(136, 128, "Nog niets", 22, c["ink"], "c")
                self.label(136, 154, "geprint", 22, c["ink"], "c")

        self.pills(226, 46)
        for i, (page, name, icon) in enumerate(TILES):
            x, y = 10 + (i % 3) * 86, 281 + (i // 3) * 73
            self.button((x, y, x + 80, y + 66), "go:" + page, name, icon, "go" if i == 0 else "key", 13, below=True)
        self.button((10, 430, 133, 470), "go:system", "Systeem", kind="pan", size=15)
        self.button((139, 430, 262, 470), "stock", "Creality-menu", kind="pan", size=15)

    def draw_live(self):
        c, p, state = self.c, self.p, self.state()
        busy = state in ("printing", "paused")
        name = p.get("print_stats", "filename", "")
        frac = 1.0 if state == "complete" else max(0.0, min(1.0, p.get("virtual_sdcard", "progress")))
        self.gauge(136, 146, 107, frac)
        layer = ""
        if self.painter:
            pos = self.painter.size if state == "complete" else p.get("virtual_sdcard", "file_position")
            seg, li = self.painter.target(pos)
            self.more = self.painter.advance(seg)
            self.paste_model(busy, VIEW_LIVE)
            layer = "%d / %d" % (li + 1, len(self.painter.lz))
        elif self.painter_msg:
            self.label(136, 146, self.painter_msg, 14, c["dim"], "c", False)
        lw = self.label(W - 12, 19, layer, 15, c["dim"], "r")
        self.hit((0, 0, 190, 38), "go:home")
        self.icon("grid", 20, 19, 18, c["dim"])
        self.label(36, 19, self.fit(nice(name) or "Print", 16, W - 60 - lw), 16)

        label = {"paused": "Gepauzeerd", "complete": "Klaar", "cancelled": "Gestopt", "error": "Fout"}.get(state)
        dur, est = p.get("print_stats", "print_duration"), p.estimate.get(name)
        left = None
        if busy and frac > 0.01 and dur > 0:
            own = dur / frac - dur
            left = own * frac + max(0, est - dur) * (1 - frac) if est else own
        elif busy and est:
            left = est - dur
        w = self.label(12, 253, "%d" % int(frac * 100), 50)
        self.label(16 + w, 263, "%", 21, c["dim"])
        if label:
            self.label(W - 12, 243, label, 19, c["accent"], "r")
            self.label(W - 12, 266, ("in " if state == "complete" else "nog ") + duration(dur if state == "complete" else left or 0), 15, c["dim"], "r", False)
        elif left is not None:
            self.label(W - 12, 243, "nog " + duration(left), 19, c["ink"], "r")
            self.label(W - 12, 266, "klaar om " + time.strftime("%H:%M", time.localtime(time.time() + left)), 15, c["dim"], "r", False)

        self.pills(288, 50)
        if busy:
            self.modes(347, 46)
            if state == "paused":
                self.button((10, 403, 126, 468), "resume", "Hervat", "play", "go", 18)
            else:
                self.button((10, 403, 126, 468), "pause", "Pauze", "pause", "go", 18)
            self.button((134, 403, 194, 468), "cancel", None, "stop")
            self.button((202, 403, 262, 468), "go:tune", None, "tune")
        else:
            self.button((10, 347, 133, 393), "again", "Nog een keer", size=15)
            self.button((139, 347, 262, 393), "stock", "Creality-menu", size=15)
            self.button((10, 403, 262, 468), "dismiss", "Klaar", kind="go", size=20)

    def draw_heat(self):
        c = self.c
        self.header("Verwarmen", self.base_page())
        rows = {r[0]: r for r in self.rows()}
        for i, (key, obj, icon) in enumerate((("hot", "extruder", "nozzle"), ("bed", "heater_bed", "bed"))):
            y = 54 + i * 128
            _, name, val, _, _, hi, fmt = rows[key]
            now = self.p.get(obj, "temperature")
            self.slab((10, y, 262, y + 120), 16, "pan")
            self.icon(icon, 30, y + 21, 20, c["accent"] if val else c["dim"])
            self.label(46, y + 21, name, 16)
            self.label(250, y + 21, "nu %d\u00b0" % round(now), 15, c["dim"], "r")
            on = int(round(32 * min(1, now / hi)))
            for k in range(32):
                x = 22 + k * 7.2
                t = k / 31.0
                col = tuple(int(a * (1 - t) + b * t) for a, b in zip(c["arc0"], c["arc1"])) if k < on else c["track"]
                self.g.rectangle((x, y + 38, x + 4, y + 46), fill=col)
            self.button((20, y + 57, 78, y + 110), key + "-", None, "minus")
            self.button((194, y + 57, 252, y + 110), key + "+", None, "plus")
            self.label(136, y + 84, fmt(val), 28, c["ink"] if val else c["dim"], "c")
        for i, (name, hot, bed) in enumerate(PRESETS):
            x = 10 + i * 86
            box = (x, 314, x + 80, 384)
            self.button(box, "pre:%d:%d" % (hot, bed))
            self.label(x + 40, 338, name, 19, c["ink"], "c")
            self.label(x + 40, 361, "%d / %d" % (hot, bed), 14, c["dim"], "c")
        self.button((10, 398, 262, 462), "pre:0:0", "Alles uit", size=19)

    def draw_move(self):
        c = self.c
        self.header("Bewegen")
        self.slab((10, 54, 262, 98), 13, "well")
        for i, s in enumerate((0.1, 1, 10, 50)):
            x = 13 + i * 62
            down = self.hit((10 + i * 63, 54, 10 + (i + 1) * 63, 98), "step:%s" % s)
            if s == self.step or down:
                self.slab((x, 57, x + 60, 95), 10, "on")
            self.label(x + 30, 76, str(s).replace(".", ","), 17, c["ink"] if s == self.step else c["dim"], "c")
        for name, x, y, icon in (("Y+", 74, 112, "up"), ("X-", 10, 176, "back"), ("X+", 138, 176, "right"), ("Y-", 74, 240, "down")):
            self.button((x, y, x + 58, y + 58), "jog:" + name, None, icon, r=16)
        self.button((74, 176, 132, 234), "homexy", None, "home", "go", r=16)
        for name, y, icon in (("Z+", 112, "up"), ("Z-", 240, "down")):
            self.button((206, y, 262, y + 58), "jog:" + name, None, icon, r=16)
        self.button((206, 176, 262, 234), "homez", None, "home", r=16)
        self.label(41, 126, "X en Y", 14, c["dim"], "c")
        self.label(184, 126, "Z", 14, c["dim"], "c")
        pos = self.p.get("toolhead", "position", None) or [0, 0, 0]
        homed = str(self.p.get("toolhead", "homed_axes", ""))
        self.slab((10, 312, 262, 376), 16, "pan")
        for i, ax in enumerate("XYZ"):
            x = 52 + i * 84
            self.label(x, 329, ax, 14, c["dim"], "c")
            self.label(x, 353, nl(pos[i], 1) if ax.lower() in homed else "\u2013", 21, c["ink"], "c")
        self.button((10, 390, 133, 462), "homeall", "Alles homen", size=16)
        self.button((139, 390, 262, 462), "motoff", "Motoren los", size=16)

    def draw_filament(self):
        c, p = self.c, self.p
        self.header("Filament", self.base_page())
        temp, seen, state = p.get("extruder", "temperature"), p.get(SENSOR, "filament_detected", None), self.state()
        self.slab((10, 54, 262, 106), 16, "pan")
        self.icon("spool", 36, 80, 28, c["accent"] if seen else c["dim"])
        self.label(60, 71, "Filament zit erin" if seen else "Geen filament" if seen is False else "Sensor onbekend", 16)
        self.label(60, 91, "nozzle %d\u00b0" % round(temp), 14, c["dim"], "l", False)
        if state == "printing":
            self.button((10, 116, 262, 226), "swap", "Filament wisselen", "swap", "go", 18, below=True)
        else:
            self.button((10, 116, 133, 176), "load", "Laden", kind="go", size=18)
            self.button((139, 116, 262, 176), "unload", "Lossen", size=18)
            self.button((10, 184, 133, 226), "ext:-10", "10 mm terug", size=15)
            self.button((139, 184, 262, 226), "ext:10", "10 mm door", size=15)
        on = self.held("fil", 1 if p.get(SENSOR, "enabled", True) else 0)
        self.slab((10, 236, 262, 286), 16, "down" if self.hit((10, 236, 262, 286), "sensor") else "pan")
        self.label(22, 261, "Pauze als het op is", 16)
        self.slab((200, 247, 250, 275), 14, "go" if on else "well")
        self.rr((225 if on else 203, 250, 247 if on else 225, 272), 11, c["ink"] if on else c["dim"])
        self.slab((10, 296, 262, 466), 16, "pan")
        self.label(22, 316, "Kleur van je filament", 16)
        self.label(22, 337, "Kleurt dit scherm en je app mee", 14, c["dim"], "l", False)
        for i, hexa in enumerate(ke_theme.SWATCHES):
            x, y = 16 + (i % 5) * 48, 353 + (i // 5) * 54
            self.hit((x, y, x + 48, y + 52), "kleur:" + hexa)
            if hexa == self.hex:
                self.rr((x + 1, y + 1, x + 47, y + 47), 23, c["ink"])
                self.rr((x + 4, y + 4, x + 44, y + 44), 20, (30, 32, 37))
            self.rr((x + 7, y + 7, x + 41, y + 41), 17, tuple(int(hexa[k:k + 2], 16) for k in (1, 3, 5)))

    def draw_tune(self):
        c = self.c
        self.header("Bijstellen", self.base_page())
        homed = "z" in str(self.p.get("toolhead", "homed_axes", ""))
        self.button((178, 7, 264, 43), "tunepage", "Meer" if not self.tune_page else "Vorige", size=15, r=12)
        for i, (key, name, val, _, _, _, fmt) in enumerate(self.rows()[self.tune_page * 5:self.tune_page * 5 + 5]):
            y = 53 + i * 85
            off = key == "z" and not homed
            self.slab((10, y, 262, y + 79), 16, "pan")
            self.button((17, y + 9, 73, y + 70), key + "-", None, "minus", off=off)
            self.button((199, y + 9, 255, y + 70), key + "+", None, "plus", off=off)
            self.label(136, y + 24, name, 14, c["dim"], "c", False)
            s = fmt(val)
            self.label(136, y + 51, s, 23 if self.width(s, 23) < 116 else 18, c["dim"] if off else c["ink"], "c")

    def draw_calib(self):
        c, p = self.c, self.p
        self.header("Kalibreren")
        for i, (key, name, sub, _, _) in enumerate(CALS):
            y = 54 + i * 68
            off = bool(p.busy) or self.printing()
            box = (10, y, 262, y + 61)
            self.slab(box, 15, "off" if off else "down" if self.hit(box, "cal:" + key) else "key")
            self.icon("bed" if key in ("mesh", "pidb") else "nozzle" if key == "pidn" else "wave", 36, y + 30, 24, c["mute"] if off else c["accent"])
            self.label(62, y + 21, name, 17, c["dim"] if off else c["ink"])
            self.label(62, y + 43, sub, 14, c["dim"], "l", False)
            if p.busy == name:
                self.label(250, y + 30, "Bezig", 15, c["accent"], "r")
        if p.get("configfile", "save_config_pending", False):
            self.button((10, 402, 262, 464), "cal:save", "Nieuwe waarden opslaan", kind="go", size=17, off=bool(p.busy))
        else:
            self.button((10, 402, 262, 464), "go:mesh", "Bekijk bedvlakheid", kind="pan", size=17)

    def draw_mesh(self):
        c = self.c
        self.header("Bedvlakheid", "calib")
        m = self.p.get("bed_mesh", "probed_matrix", None) or []
        if not m or not m[0]:
            self.label(W // 2, 190, "Nog geen meting", 20, c["ink"], "c")
        else:
            flat = [v for row in m for v in row]
            lo, hi = min(flat), max(flat)
            cw, ch = 252 // len(m[0]), min(54, 270 // len(m))
            low, high = np.array((40, 43, 49), float), np.array(c["arc1"], float)
            for r, row in enumerate(reversed(m)):
                for k, v in enumerate(row):
                    t = (v - lo) / max(0.05, hi - lo)
                    x, y = 11 + k * cw, 54 + r * ch
                    self.rr((x, y, x + cw - 3, y + ch - 3), 9, tuple(int(q) for q in low + (high - low) * t))
                    self.label(x + cw // 2 - 1, y + ch // 2 - 1, ("+" if v > 0 else "\u2212") + nl(v), 14, c["go_ink"] if t > 0.55 else c["ink"], "c")
            self.label(12, 345, "%s mm verschil" % nl(hi - lo), 21)
            self.label(12, 370, "Fel is hoog, donker is laag.", 14, c["dim"], "l", False)
            self.label(12, 388, "De printer corrigeert dit zelf.", 14, c["dim"], "l", False)
        self.button((10, 408, 262, 464), "cal:mesh", "Opnieuw meten", size=18, off=bool(self.p.busy) or self.printing())

    def draw_system(self):
        c, p = self.c, self.p
        self.header("Systeem")
        info = p.info
        rows = [("Adres", info.get("ip") or "geen wifi"), ("Moederbord", "%d\u00b0" % round(p.get("temperature_sensor mcu_temp", "temperature"))),
                ("Geheugen vrij", info.get("mem", "")), ("Opslag vrij", info.get("disk", "")), ("Staat aan", info.get("up", "")),
                ("Aantal prints", info.get("jobs", "")), ("Geprint", info.get("hours", ""))]
        self.slab((10, 54, 262, 294), 16, "pan")
        for i, (k, v) in enumerate(rows):
            y = 74 + i * 33
            self.label(22, y, k, 15, c["dim"], "l", False)
            self.label(250, y, str(v), 17, c["ink"], "r")
        off = self.printing()
        self.button((10, 304, 262, 352), "cal:klipper", "Klipper herstarten", off=off)
        self.button((10, 360, 262, 408), "cal:board", "Moederbord herstarten", off=off)
        self.button((10, 416, 262, 464), "stock", "Creality-menu")

    def draw_files(self):
        c = self.c
        self.header("Bestanden")
        files = self.p.files
        if files is None:
            return self.label(W // 2, 210, "Laden\u2026", 17, c["dim"], "c")
        pages = max(1, (len(files) + PER_PAGE - 1) // PER_PAGE)
        self.file_page = max(0, min(pages - 1, self.file_page))
        if not files:
            self.label(W // 2, 200, "Nog geen bestanden", 20, c["ink"], "c")
            self.label(W // 2, 226, "Stuur er een vanuit je slicer", 15, c["dim"], "c", False)
        for i, f in enumerate(files[self.file_page * PER_PAGE:(self.file_page + 1) * PER_PAGE]):
            y, name = 53 + i * 71, "file:%d" % (self.file_page * PER_PAGE + i)
            box = (10, y, 262, y + 65)
            self.slab(box, 15, "down" if self.hit(box, name) else "pan")
            th = self.thumb(f["path"], 54)
            if th:
                self.img.paste(th, (17, y + 6), th)
            else:
                self.icon("folder", 44, y + 32, 26, c["dim"])
            lines = self.break_name(nice(f["path"]), 15, 172)
            for k, s in enumerate(lines):
                self.label(80, y + (15 if len(lines) > 1 else 22) + k * 18, s, 15)
            when = time.strftime("%d-%m", time.localtime(f.get("modified", 0)))
            self.label(80, y + (51 if len(lines) > 1 else 43), when + ("   USB-stick" if f["path"].upper().startswith("USB/") else ""), 13, c["dim"], "l", False)
        self.button((10, 412, 88, 466), "files-", None, "up", off=self.file_page == 0)
        self.label(W // 2, 439, "%d van %d" % (self.file_page + 1, pages), 16, c["dim"], "c")
        self.button((184, 412, 262, 466), "files+", None, "down", off=self.file_page >= pages - 1)

    def break_name(self, s, size, width):
        """Bestandsnamen hebben zelden spaties: afbreken waar het past."""
        if self.width(s, size) <= width:
            return [s]
        n = len(s)
        while n > 1 and self.width(s[:n], size) > width:
            n -= 1
        cut = max((s.rfind(ch, 0, n) for ch in " _-"), default=-1)
        n = cut + 1 if cut > n // 2 else n
        return [s[:n].strip(), self.fit(s[n:].strip(" _"), size, width)]

    def thumb(self, path, size):
        """Voorvertoning uit de slicer, omgekleurd naar je filament."""
        key = (path, size)
        if key not in self.thumbs:
            if len(self.thumbs) > 24:
                self.thumbs.clear()
            im = None
            d, n = os.path.split(path)
            for px in ((300, 96) if size > 96 else (96, 300)):
                try:
                    im = Image.open(os.path.join(self.gcodes, d, ".thumbs", "%s-%dx%d.png" % (n[:-6], px, px))).convert("RGBA").resize((size, size), Image.LANCZOS)
                    a = np.asarray(im, np.float32)
                    lum = a[:, :, :3].max(2)
                    lum = (lum / max(1.0, lum[a[:, :, 3] > 128].max() if (a[:, :, 3] > 128).any() else 255))[:, :, None]
                    lo, hi = np.array(self.c["shade"], np.float32), np.array(self.c["outer"], np.float32)
                    im = Image.fromarray(np.dstack([lo + (hi - lo) * lum, a[:, :, 3]]).astype(np.uint8), "RGBA")
                    break
                except (OSError, ValueError):
                    im = None
            self.thumbs[key] = im
        return self.thumbs[key]

    def draw_file(self):
        c, f = self.c, self.file
        self.header("Printen", "files")
        th = self.thumb(f["path"], 180)
        if th:
            self.img.paste(th, (46, 46), th)
        else:
            self.icon("folder", W // 2, 138, 72, c["dim"], 1.2)
        for i, s in enumerate(self.break_name(nice(f["path"]), 18, W - 24)):
            self.label(12, 243 + i * 23, s, 18)
        m = self.p.meta.get(f["path"]) or {}
        rows = [("Printtijd", duration(m["estimated_time"]) if m.get("estimated_time") else ""),
                ("Filament", "%d g" % round(m["filament_weight_total"]) if m.get("filament_weight_total") else ""),
                ("Laaghoogte", nl(m["layer_height"]) + " mm" if m.get("layer_height") else ""), ("Soort", m.get("filament_type") or "")]
        rows = [r for r in rows if r[1]]
        if rows:
            self.slab((10, 284, 262, 284 + 54 * ((len(rows) + 1) // 2)), 16, "pan")
        for i, (k, v) in enumerate(rows):
            x, y = 22 + (i % 2) * 122, 284 + (i // 2) * 54
            self.label(x, y + 16, k, 13, c["dim"], "l", False)
            self.label(x, y + 37, self.fit(v, 18, 112), 18)
        self.button((10, 402, 262, 466), "print", "Print starten", "play", "go", 20, off=self.printing())

    def draw_confirm(self):
        title, text, ok, _, _ = self.ask
        y = 116
        for s in self.wrap(title, 25, W - 32, True):
            self.label(16, y, s, 25)
            y += 32
        y += 6
        for s in self.wrap(text, 17, W - 32):
            self.label(16, y, s, 17, self.c["dim"], "l", False)
            y += 24
        self.button((10, 332, 262, 394), "yes", ok, kind="go", size=20)
        self.button((10, 404, 262, 466), "no", "Annuleren", size=18)

    # -- aanraking ------------------------------------------------------------
    def touches(self):
        while self.t.events:
            kind, at = self.t.events.pop(0)
            if kind == "down":
                time.sleep(0.015)              # de coördinaten komen net na de aanraking
                u, v = self.t.pos()
                self.press_at = (u, v, at)
                if self.shown:
                    if self.dimmed or self.sleeping:   # eerste tik maakt alleen het licht aan
                        if self.sleeping:
                            self.page = self.base_page()
                            self.draw()
                        self.wake_up()
                        self.undim()
                        self.press_at = None
                        continue
                    self.pressed = next((b[4] for b in self.buttons if b[0] <= u <= b[2] and b[1] <= v <= b[3]), None)
                    if self.pressed:
                        self.draw()
            else:
                name, self.pressed, self.press_at = self.pressed, None, None
                if self.shown and name:
                    self.click(name)
        if not self.shown and self.press_at and self.t.down and not self.d.stock_asleep():
            u, v, at = self.press_at
            if u < 115 and v < 38 and time.monotonic() - at > 0.8:
                self.press_at = None
                self.show()

    def confirm(self, title, text, ok, action):
        self.ask = (title, text, ok, action, self.page)
        self.page = "confirm"

    def click(self, name):
        self.handle(name)
        if self.shown:
            self.draw()

    def handle(self, name):
        p = self.p
        kind, _, arg = name.partition(":")
        if name == "stock":
            return self.hide()
        if kind == "go":
            self.page = self.base_page() if arg == "live" else arg
            if arg == "files":
                p.load_files()
            elif arg == "system":
                p.load_info()
        elif name in ("yes", "no"):
            action, self.page = self.ask[3], self.ask[4]
            self.ask = None
            if name == "yes":
                action()
        elif name == "last":
            self.open_file({"path": p.last_job})
        elif kind == "file":
            if int(arg) < len(p.files or []):
                self.open_file(p.files[int(arg)])
        elif name in ("files-", "files+"):
            self.file_page += 1 if name[-1] == "+" else -1
        elif name == "print":
            self.start_print(self.file["path"])
        elif name == "again":
            path = p.get("print_stats", "filename", "")
            self.confirm("Nog een keer printen?", "Haal eerst de vorige print van het bed.", "Print starten", lambda: self.start_print(path))
        elif name == "dismiss":
            self.dismissed = p.get("print_stats", "filename", "")
            self.page = "home"
        elif name in ("pause", "resume"):
            self.mine_until = time.monotonic() + 30
            p.call("printer.print." + name, None, self.failed)
            self.toast("Pauzeert na deze regel" if name == "pause" else "Gaat verder")
        elif name == "cancel":
            self.confirm("Print stoppen?", "De print wordt afgebroken. Dat kun je niet terugdraaien.", "Print stoppen", self.cancel)
        elif kind == "pre":
            self.set_temps(*[int(v) for v in arg.split(":")])
        elif kind == "mode":
            if p.gcode("M220 S%s" % arg):
                self.holds["speed"] = (int(arg), time.monotonic() + 5)
        elif name == "swap":
            self.confirm("Filament wisselen?", "De print pauzeert en het filament komt eruit. Steek daarna het nieuwe erin, kies Laden en dan Hervat.", "Wisselen", self.swap)
        elif kind == "step":
            self.step = float(arg) if "." in arg else int(arg)
        elif kind == "jog":
            if self.printing():
                return self.toast("Kan niet tijdens een print")
            d = self.step if arg[1] == "+" else -self.step
            p.gcode("G91\nG1 %s%.2f F%d\nG90" % (arg[0], d, 600 if arg[0] == "Z" else 6000), on_error=self.failed)
        elif name in ("homexy", "homez", "homeall", "motoff"):
            if self.printing():
                return self.toast("Kan niet tijdens een print")
            p.gcode({"homexy": "G28 X Y", "homez": "G28 Z", "homeall": "G28", "motoff": "M84"}[name], "" if name == "motoff" else "Homet", self.failed)
        elif name == "load":
            self.confirm("Filament laden?", "De nozzle wordt 220 \u00b0C en trekt daarna 150 mm naar binnen. Steek het filament alvast in de extruder.", "Laden",
                         lambda: p.gcode("LOAD_MATERIAL", "Filament laden", self.failed))
        elif name == "unload":
            self.confirm("Filament lossen?", "De nozzle wordt 220 \u00b0C en duwt het filament daarna naar buiten.", "Lossen",
                         lambda: p.gcode("QUIT_MATERIAL", "Filament lossen", self.failed))
        elif kind == "ext":
            if p.get("extruder", "temperature") < 170:
                return self.toast("De nozzle is te koud. Verwarm eerst tot 170 \u00b0C.")
            p.gcode("M83\nG1 E%s F300" % arg, on_error=self.failed)
        elif name == "sensor":
            on = 0 if self.held("fil", 1 if p.get(SENSOR, "enabled", True) else 0) else 1
            if p.gcode("SET_FILAMENT_SENSOR SENSOR=filament_sensor ENABLE=%d" % on):
                self.holds["fil"] = (on, time.monotonic() + 5)
        elif kind == "kleur":
            self.set_theme(arg)
            p.colour = arg
            p.call("server.database.post_item", {"namespace": "ke_app", "key": "kleur", "value": arg}, self.failed)
        elif name == "tunepage":
            self.tune_page ^= 1
        elif kind == "cal":
            self.calibrate(arg)
        elif name[-1] in "+-":
            self.adjust(name[:-1], 1 if name[-1] == "+" else -1)

    def failed(self, msg):
        self.toast(plain_error(msg))

    def open_file(self, f):
        self.file, self.page = f, "file"
        self.p.load_meta(f["path"])

    def start_print(self, path):
        self.dismissed = None
        self.p.call("printer.print.start", {"filename": path}, self.failed)
        self.toast("Print wordt gestart")
        self.page = "home"             # springt naar het live model zodra de print loopt

    def swap(self):
        self.mine_until = time.monotonic() + 120
        self.p.gcode("M600", "Filament eruit", self.failed)

    def cancel(self):
        self.mine_until = time.monotonic() + 60
        self.p.call("printer.print.cancel", None, self.failed)
        self.toast("Print wordt gestopt")

    def calibrate(self, key):
        p = self.p
        if key == "save":
            return self.confirm("Waarden opslaan?", "Klipper bewaart de nieuwe waarden en start opnieuw. Dat duurt ongeveer 20 seconden.", "Opslaan",
                                lambda: p.gcode("SAVE_CONFIG", "Opslaan", self.failed))
        if key in ("klipper", "board"):
            method = "printer.restart" if key == "klipper" else "printer.firmware_restart"
            return self.confirm("Opnieuw starten?", "De verwarming gaat uit en de printer moet daarna opnieuw homen.", "Herstarten",
                                lambda: p.call(method, None, self.failed))
        for k, name, _, text, script in CALS:
            if k == key:
                self.confirm(name + "?" if k == "mesh" else name + " kalibreren?", text, "Starten", lambda: p.gcode(script, name, self.failed))

    # -- model ----------------------------------------------------------------
    def update_model(self, state):
        live = state in ("printing", "paused") or (state == "complete" and self.base_page() == "live")
        name = self.p.get("print_stats", "filename", "") if live else self.p.last_job if self.shown and self.page == "home" else self.painter_file
        name = name or ""
        if name != (self.painter_file or ""):
            self.painter, self.painter_file, self.painter_msg, self.next_try = None, name, "", 0
            if name:
                self.p.load_meta(name)
        if not name or self.painter or time.monotonic() < self.next_try or (not live and self.p.busy):
            return
        try:
            kem = self.models.get(name)
            if self.shown and not self.sleeping:    # pas laden als het nodig is (geheugen)
                x, y, w, h = VIEW_LIVE if live else VIEW_HOME
                self.painter = ModelPainter(kem, w, h, self.c, self.bg[y:y + h, x:x + w])
        except ke_model.Busy:
            self.painter_msg, self.next_try = "Model wordt gemaakt\u2026", time.monotonic() + 2
        except Exception as e:
            log.warning("Model: %s", e)
            self.painter_msg, self.next_try = "" if not live else "Geen model van dit bestand", time.monotonic() + 600

    # -- Creality in de gaten houden ------------------------------------------
    def watch_stock(self, now, state):
        """Komt Creality met een melding (update, filament op), dan die laten zien."""
        s = self.d.stock()
        if s == "zwart" and self.stock_was != "zwart" and not self.sleeping:
            time.sleep(0.3)            # Creality zet het beeld uit als het zelf gaat slapen
            self.d.power(True)
            self.d.pan(1)
        if state in ("printing", "paused", "complete") or now < self.mine_until or self.p.busy:
            self.stock_was, self.stock_other = "anders" if s == "anders" else s, 0
        elif s != "anders":
            self.stock_was, self.stock_other = s, 0
        elif self.stock_was != "anders":
            self.stock_other += 1
            if self.stock_other >= 3:
                log.info("Creality toont een melding")
                self.hide()

    # -- hoofdlus -------------------------------------------------------------
    def tick(self, now):
        state = self.state()
        if state != self.last_state:
            before, self.last_state = self.last_state, state
            if self.shown:
                # Bij een pauze of fout heeft Creality soms een melding: die moet je zien.
                if before == "printing" and state in ("paused", "error", "cancelled") and now > self.mine_until:
                    self.hide()
                elif self.page in ("home", "live", "file", "files"):
                    self.page = self.base_page()
                    if state in ("printing", "complete"):
                        self.wake_up()
            if state in ("complete", "cancelled", "error"):
                self.p.load_history()
        if self.p.colour and self.p.colour != self.hex:
            self.set_theme(self.p.colour)
        self.touches()
        idle = now - max(self.t.last, self.opened if self.shown else 0)
        if not self.shown:
            stock = self.d.stock() if now > self.next_check else None
            if stock is not None:
                self.next_check = now + 1
                self.home_seen = self.home_seen + 1 if stock == "home" else 0
                if state == "printing" and idle > 30 or stock == "home" and (self.first and self.home_seen >= 3 or idle > 45) and not self.t.down:
                    self.first = False
                    self.show()
                elif stock == "zwart" and (idle > 100 or self.first and now > 150):   # now = tijd sinds de printer aanging
                    first, self.first = self.first, False
                    if self.show() and state != "printing" and not first:
                        self.sleep()
        self.update_model(state)
        if not self.shown:
            return
        if now > self.next_check:
            self.next_check = now + 1
            self.watch_stock(now, state)
            if not self.shown:
                return
        if now > self.next_poll:
            self.next_poll = now + 20
            self.p.load_colour()
        if idle > DIM_AFTER:
            self.dim()
        if idle > SLEEP_AFTER and state != "printing" and not self.p.busy:
            self.sleep()
        if idle > 60 and self.page not in (self.base_page(), "confirm") and not self.p.busy:
            self.page = self.base_page()
        if self.sleeping:
            return
        if now > self.next_draw or (self.more and self.page in ("live", "home")):
            look = self.looks() if self.page == "home" else None
            if look is None or look != self.looked:      # startscherm alleen tekenen als er iets verandert
                self.draw()
            self.looked = look
            self.next_draw = now + (1.0 if self.page in ("live", "home") else 0.5)

    def looks(self):
        p = self.p
        if self.more or self.toast_msg:
            return None
        return (time.strftime("%H:%M"), p.ws is None, p.busy, p.last_job, self.printing(), int(p.get("virtual_sdcard", "progress") * 100) if self.printing() else 0, p.fan(), self.painter, self.painter_msg, self.hex,
                [(round(p.get(o, "temperature")), p.get(o, "target")) for o in ("extruder", "heater_bed")])

    looked = None
    next_draw = next_check = next_poll = home_seen = 0

    def run(self):
        while True:
            fast = self.more and self.shown and not self.sleeping and self.page in ("live", "home")
            self.t.wake.wait(0.03 if fast else 0.1 if (self.shown and not self.sleeping) or self.t.down else 0.4)
            self.t.wake.clear()
            self.tick(time.monotonic())


def restore():
    d = Display()
    d.pan(0)


def main():
    if "--herstel" in sys.argv:
        return restore()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s",
                        handlers=[logging.handlers.RotatingFileHandler(LOG, maxBytes=128 * 1024, backupCount=1)])
    os.nice(10)
    url = sys.argv[sys.argv.index("--moonraker") + 1] if "--moonraker" in sys.argv else "ws://127.0.0.1:7125/websocket"
    cache = sys.argv[sys.argv.index("--modellen") + 1] if "--modellen" in sys.argv else "/usr/data/ke-bridge/modellen"
    d, t, p = Display(), Touch(), Printer(url)
    ui = UI(d, t, p, ke_model.Store(cache=cache))

    def stop(*_):
        raise SystemExit
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    t.start()
    p.start()
    log.info("ke-screen gestart")
    try:
        ui.run()
    except SystemExit:
        pass
    except Exception:
        log.exception("ke-screen gestopt door een fout")
        raise
    finally:
        ui.undim()
        d.pan(0)
        t.grab(False)


if __name__ == "__main__":
    main()
