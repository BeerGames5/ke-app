#!/usr/bin/env python3
"""ke_screen: extra schermen op het display van de Ender 3 V3 KE.

Het schermgeheugen heeft twee pagina's en Creality's display-server gebruikt
alleen de eerste. Dit programma tekent op de tweede en schakelt om. Het scherm
van Creality blijft dus onaangeroerd en staat er na "Terug" precies zoals het was.

  - Tijdens een print komt na een minuut zonder aanraking het live model in beeld.
  - Houd het Creality-logo linksboven even vast om het zelf te openen.

Gebruik:  ke_screen.py            starten
          ke_screen.py --herstel  scherm van Creality terugzetten
"""

import array
import fcntl
import json
import logging
import logging.handlers
import mmap
import os
import select
import signal
import struct
import sys
import threading
import time

import numpy as np
from PIL import Image, ImageDraw, ImageFont

import ke_model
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

AUTO_AFTER = 60                       # seconden zonder aanraking
DIM_AFTER = 300
BG, PANEL, PRESS, INK, DIM = (0, 0, 0), (33, 33, 33), (62, 62, 62), (240, 242, 244), (150, 156, 162)
CYAN, YELLOW, HOT, BLUE, GREEN, RED = (65, 187, 222), (245, 197, 66), (255, 122, 69), (82, 182, 245), (95, 211, 154), (255, 92, 106)
KINDS = np.array([(245, 190, 56), (205, 140, 40), (252, 212, 107), (158, 110, 38), (107, 133, 158), (92, 112, 133), (128, 128, 128)], np.float32)

log = logging.getLogger("ke-screen")
FAN, FAN_PARAM = "output_pin fan0", "gcode_macro PRINTER_PARAM"
SUBSCRIBE = {
    "print_stats": ["state", "filename", "print_duration"],
    "virtual_sdcard": ["progress", "file_position"],
    "extruder": ["temperature", "target"], "heater_bed": ["temperature", "target"],
    "gcode_move": ["speed_factor", "extrude_factor", "homing_origin"],
    "toolhead": ["homed_axes"], FAN: ["value"], FAN_PARAM: ["fan0_min"],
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
        data = img.transpose(Image.ROTATE_90).convert("RGBA").tobytes("raw", "BGRA")
        self.mem[PAGE:PAGE * 2] = data

    def stock_asleep(self):
        """Creality maakt zijn pagina helemaal zwart als het scherm slaapt."""
        a = np.frombuffer(self.mem[:PAGE], np.uint8).reshape(-1, 4)[::13, :3]
        return not a.any()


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
        self.last = time.time()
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
                    now = time.time()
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
        self.ignore_until = time.time() + 0.8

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
        self.estimate = {}
        self.n = 10

    def send(self, method, params=None, mid=None):
        ws = self.ws
        if ws is None:
            return False
        self.n += 1
        try:
            ws.send_text(json.dumps({"jsonrpc": "2.0", "method": method, "params": params or {}, "id": mid or self.n}))
            return True
        except Exception as e:
            log.warning("Moonraker: %s", e)
            return False

    def gcode(self, script):
        log.info("Vanaf het scherm: %s", script)
        return self.send("printer.gcode.script", {"script": script})

    def merge(self, new):
        for k, v in (new or {}).items():
            self.s.setdefault(k, {}).update(v or {})

    def run(self):
        while True:
            ws = None
            try:
                ws = self.ws = WebSocket(self.url)
                self.send("server.connection.identify", {"client_name": "ke-screen", "version": "1", "type": "display",
                                                         "url": "https://github.com/BeerGames5/ke-app"})
                self.send("printer.objects.subscribe", {"objects": SUBSCRIBE}, 1)
                while True:
                    op, data = ws.recv()
                    if op != 1:
                        continue
                    m = json.loads(data.decode("utf-8"))
                    method = m.get("method")
                    if method == "notify_status_update":
                        self.merge(m["params"][0])
                    elif method == "notify_klippy_ready":
                        self.send("printer.objects.subscribe", {"objects": SUBSCRIBE}, 1)
                    elif method in ("notify_klippy_shutdown", "notify_klippy_disconnected"):
                        self.merge({"print_stats": {"state": "error"}})
                    elif m.get("id") == 1 and "result" in m:
                        self.merge(m["result"].get("status"))
                    elif m.get("id") == 2 and "result" in m:
                        self.estimate[m["result"].get("filename")] = m["result"].get("estimated_time")
            except Exception as e:
                log.warning("Moonraker: %s", e)
            finally:
                self.ws = None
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

    def __init__(self, path, w, h):
        self.w, self.h = w, h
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
        self.shade = (0.62 + 0.38 * np.abs(dx * 0.86 - dy * 0.5) / ln).astype(np.float32)
        self.canvas = np.zeros((h, w, 3), np.uint8)
        self.canvas[:] = (16, 18, 20)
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
        end = time.time() + budget
        if seg_target < self.done:                 # nieuwe start van hetzelfde bestand
            self.done = self.ghost_at = 0
            self.canvas[:] = (16, 18, 20)
        while self.ghost_at < self.n:              # eerst de vage contour van het geheel
            r = np.arange(self.ghost_at, min(self.n, self.ghost_at + 4000))
            r = r[self.seg_kind[r] == ke_model.OUTER]
            if len(r):
                self.raster(self.canvas, r, np.array((40, 48, 56), np.uint8))
            self.ghost_at += 4000
            if time.time() > end:
                return True
        while self.done < seg_target:
            r = np.arange(self.done, min(seg_target, self.done + 3000))
            self.raster(self.canvas, r, (KINDS[self.seg_kind[r]] * self.shade[r, None]).astype(np.uint8))
            self.done = int(r[-1]) + 1
            if time.time() > end:
                return self.done < seg_target
        return False

    def frame(self, hot=True):
        out = self.canvas.copy()
        if hot and self.done:
            self.raster(out, np.arange(max(0, self.done - 50), self.done), np.array(HOT, np.uint8))
        return Image.fromarray(out)


# ---------------------------------------------------------------------------
#  Schermen
# ---------------------------------------------------------------------------
def nl(v, d=2):
    return ("%.*f" % (d, abs(v))).replace(".", ",")


def duration(sec):
    m = int(max(0, sec) // 60)
    return "%du %02dm" % (m // 60, m % 60) if m >= 60 else "%d min" % m


class UI:
    def __init__(self, display, touch, printer, models):
        self.d, self.t, self.p, self.models = display, touch, printer, models
        self.fonts = {}
        self.page = "live"
        self.shown = False
        self.opened = 0
        self.asleep = False
        self.light = read_int(BACKLIGHT, 225)
        self.dimmed = False
        self.painter = None
        self.painter_file = None
        self.painter_msg = ""
        self.next_try = 0
        self.job = None
        self.buttons = []              # (x0, y0, x1, y1, naam)
        self.pressed = None
        self.press_at = None           # (u, v, tijd) van de huidige aanraking
        self.holds = {}
        self.last_state = None

    def font(self, size):
        if size not in self.fonts:
            try:
                self.fonts[size] = ImageFont.truetype(FONT, size)
            except OSError:
                self.fonts[size] = ImageFont.truetype(FONT_ALT, size)
        return self.fonts[size]

    # -- tonen en verbergen ---------------------------------------------------
    def show(self, page="live"):
        self.page = page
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
            self.t.last = time.time() + 600
            return
        self.t.events.clear()
        self.shown, self.opened = True, time.time()
        log.info("Scherm geopend")

    def release(self):
        end = time.time() + 5
        while self.t.down and time.time() < end:
            time.sleep(0.02)
        time.sleep(0.08)               # Creality de tijd geven om het te lezen

    def hide(self, wake):
        self.release()
        self.undim()
        asleep = self.d.stock_asleep()
        self.d.pan(0)
        self.t.grab(False)
        self.shown = False
        self.t.events.clear()
        self.t.last = time.time()
        if asleep:
            if wake:
                self.t.tap(136, 200)   # eerste tik maakt Creality alleen wakker
                time.sleep(0.3)
                self.t.events.clear()
            else:
                self.d.power(False)
        log.info("Scherm gesloten")

    def dim(self):
        if not self.dimmed:
            self.dimmed = True
            set_backlight(min(self.light, 60))

    def undim(self):
        if self.dimmed:
            self.dimmed = False
            set_backlight(self.light)

    # -- waarden --------------------------------------------------------------
    def held(self, key, actual):
        h = self.holds.get(key)
        if h and time.time() < h[1] and abs(h[0] - actual) > 1e-3:
            return h[0]
        self.holds.pop(key, None)
        return actual

    def rows(self):
        p = self.p
        z = p.get("gcode_move", "homing_origin", [0, 0, 0, 0])[2]
        return [
            ("z", "Nozzle-hoogte", self.held("z", round(z, 3)), 0.01, -1, 1, lambda v: ("+" if v > 0.001 else "\u2212" if v < -0.001 else "") + nl(v) + " mm"),
            ("speed", "Printsnelheid", self.held("speed", round(p.get("gcode_move", "speed_factor", 1) * 100)), 5, 50, 200, lambda v: "%d%%" % v),
            ("flow", "Filamenttoevoer", self.held("flow", round(p.get("gcode_move", "extrude_factor", 1) * 100)), 1, 75, 125, lambda v: "%d%%" % v),
            ("fan", "Ventilator", self.held("fan", p.fan()), 5, 0, 100, lambda v: "%d%%" % v if v else "uit"),
            ("hot", "Nozzle", self.held("hot", round(p.get("extruder", "target"))), 5, 0, 300, lambda v: "%d \u00b0C" % v if v else "uit"),
            ("bed", "Bed", self.held("bed", round(p.get("heater_bed", "target"))), 5, 0, 110, lambda v: "%d \u00b0C" % v if v else "uit"),
        ]

    def adjust(self, key, sign):
        for k, _, val, step, lo, hi, _ in self.rows():
            if k != key:
                continue
            if key == "z" and "z" not in str(self.p.get("toolhead", "homed_axes", "")):
                return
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
            }[key]
            if self.p.gcode(script):
                self.holds[key] = (new, time.time() + 5)

    # -- tekenen --------------------------------------------------------------
    def text(self, g, xy, s, size, col=INK, anchor="l"):
        f = self.font(size)
        w = g.textsize(s, font=f)[0]
        x = xy[0] - (w if anchor == "r" else w // 2 if anchor == "c" else 0)
        g.text((x, xy[1]), s, font=f, fill=col)
        return w

    def fit(self, g, s, size, width):
        f = self.font(size)
        while len(s) > 3 and g.textsize(s, font=f)[0] > width:
            s = s[:-2].rstrip() + "\u2026" if not s.endswith("\u2026") else s[:-2].rstrip() + "\u2026"
        return s

    def button(self, g, box, name, label=None, size=18, on=False):
        self.buttons.append(box + (name,))
        g.rectangle(box, fill=PRESS if self.pressed == name else PANEL)
        if label:
            f = self.font(size)
            w, h = g.textsize(label, font=f)
            asc = f.getoffset(label)[1]
            g.text(((box[0] + box[2] - w) // 2, (box[1] + box[3] - h - asc) // 2), label, font=f, fill=CYAN if on else INK)

    def draw(self):
        img = Image.new("RGB", (W, H), BG)
        g = ImageDraw.Draw(img)
        self.buttons = []
        (self.draw_tune if self.page == "tune" else self.draw_live)(img, g)
        y = H - 54
        self.button(g, (0, y, 89, H - 1), "live", "Model", 17, self.page == "live")
        self.button(g, (91, y, 180, H - 1), "tune", "Bijstellen", 17, self.page == "tune")
        self.button(g, (182, y, W - 1, H - 1), "back", "Terug", 17)
        self.d.show(img)

    def draw_live(self, img, g):
        p = self.p
        state = p.get("print_stats", "state", "standby")
        name = os.path.basename(p.get("print_stats", "filename", "") or "")
        name = name[:-6] if name.lower().endswith(".gcode") else name
        if name.upper().startswith("CE3V3KE_"):
            name = name[8:].strip(" -")
        self.text(g, (10, 6), self.fit(g, name or "Geen print", 16, W - 20), 16)

        top, bottom = 34, 284
        busy = state in ("printing", "paused")
        layer = None
        if self.painter:
            pos = self.painter.size if state == "complete" else p.get("virtual_sdcard", "file_position")
            seg, li = self.painter.target(pos)
            self.more = self.painter.advance(seg)
            img.paste(self.painter.frame(busy), (0, top))
            layer = "%d / %d" % (li + 1, len(self.painter.lz))
        else:
            g.rectangle((0, top, W, bottom), fill=(16, 18, 20))
            self.text(g, (W // 2, 150), self.painter_msg or ("Start een print om het model te zien" if not busy else ""), 14, DIM, "c")

        frac = 1.0 if state == "complete" else max(0.0, min(1.0, p.get("virtual_sdcard", "progress")))
        g.rectangle((0, bottom, W, bottom + 3), fill=PANEL)
        if busy or state == "complete":
            g.rectangle((0, bottom, int(W * frac), bottom + 3), fill=YELLOW)
        y = bottom + 10
        label = {"printing": "", "paused": "Gepauzeerd", "complete": "Print klaar", "cancelled": "Gestopt", "error": "Fout"}.get(state, "Klaar voor een print")
        if busy or state == "complete":
            w = self.text(g, (10, y - 6), "%d" % int(frac * 100), 44)
            self.text(g, (14 + w, y + 16), "%", 20, DIM)
        if label:
            self.text(g, (W - 10, y) if (busy or state == "complete") else (10, y), label, 16,
                      GREEN if state == "complete" else RED if state in ("error", "cancelled") else DIM, "r" if (busy or state == "complete") else "l")
        if busy:
            dur = p.get("print_stats", "print_duration")
            est = p.estimate.get(p.get("print_stats", "filename", ""))
            left = None
            if frac > 0.01 and dur > 0:
                own = dur / frac - dur
                left = own * frac + max(0, est - dur) * (1 - frac) if est else own
            elif est:
                left = est - dur
            if left is not None:
                self.text(g, (W - 10, y - 2 if not label else y + 20), "nog " + duration(left), 17, INK, "r")
                if not label:
                    self.text(g, (W - 10, y + 22), "klaar om " + time.strftime("%H:%M", time.localtime(time.time() + left)), 14, DIM, "r")
        y += 52
        if layer:
            self.text(g, (10, y), "Laag", 14, DIM)
            self.text(g, (W - 10, y - 2), layer, 17, INK, "r")
        for i, (nm, obj, col) in enumerate((("Nozzle", "extruder", HOT), ("Bed", "heater_bed", BLUE))):
            yy = y + 24 + i * 23
            tgt = p.get(obj, "target")
            self.text(g, (10, yy), nm, 14, DIM)
            self.text(g, (W - 10, yy - 2), "%d%s \u00b0C" % (round(p.get(obj, "temperature")), " / %d" % round(tgt) if tgt else ""), 17, col if tgt else INK, "r")

    def draw_tune(self, img, g):
        homed = "z" in str(self.p.get("toolhead", "homed_axes", ""))
        for i, (key, name, val, _, _, _, fmt) in enumerate(self.rows()):
            y = 6 + i * 69
            col = DIM if key == "z" and not homed else HOT if key == "hot" and val else BLUE if key == "bed" and val else INK
            self.button(g, (6, y, 66, y + 58), key + "-", "\u2212", 30)
            self.button(g, (206, y, 266, y + 58), key + "+", "+", 30)
            self.text(g, (136, y + 4), name, 14, DIM, "c")
            self.text(g, (136, y + 23), fmt(val), 22, col, "c")

    # -- aanraking ------------------------------------------------------------
    def touches(self):
        while self.t.events:
            kind, at = self.t.events.pop(0)
            if kind == "down":
                time.sleep(0.015)              # de coördinaten komen net na de aanraking
                u, v = self.t.pos()
                self.press_at = (u, v, at)
                if self.shown:
                    if self.dimmed:            # eerste tik maakt alleen het licht aan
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
            if u < 115 and v < 38 and time.time() - at > 0.8:
                self.press_at = None
                self.show("live")

    def click(self, name):
        if name == "back":
            return self.hide(wake=True)
        if name in ("live", "tune"):
            self.page = name
        else:
            self.adjust(name[:-1], 1 if name[-1] == "+" else -1)
        self.draw()

    # -- model ----------------------------------------------------------------
    def update_model(self, state):
        name = self.p.get("print_stats", "filename", "") if state in ("printing", "paused", "complete") else ""
        if name != self.painter_file:
            self.painter, self.painter_file, self.painter_msg, self.next_try = None, name, "", 0
            if name:
                self.p.send("server.files.metadata", {"filename": name}, 2)
        if not name or self.painter or time.time() < self.next_try:
            return
        try:
            kem = self.models.get(name)
            if self.shown:                      # pas laden als het nodig is (geheugen)
                self.painter = ModelPainter(kem, W, 250)
        except ke_model.Busy:
            self.painter_msg, self.next_try = "Model wordt gemaakt\u2026", time.time() + 2
        except Exception as e:
            log.warning("Model: %s", e)
            self.painter_msg, self.next_try = "Geen model van dit bestand", time.time() + 600

    # -- hoofdlus -------------------------------------------------------------
    def run(self):
        self.more = False
        next_draw = next_check = 0
        while True:
            self.t.wake.wait(0.03 if self.more and self.shown else 0.1 if self.shown or self.t.down else 0.4)
            self.t.wake.clear()
            now = time.time()
            state = self.p.get("print_stats", "state", "standby")
            if state != self.last_state:
                # Bij pauze of een fout heeft Creality een melding: die moet je zien.
                if self.shown and state in ("paused", "error", "cancelled") and self.last_state == "printing":
                    self.hide(wake=True)
                self.last_state = state
            self.touches()
            idle = now - max(self.t.last, self.opened if self.shown else 0)
            if not self.shown and state == "printing" and idle > AUTO_AFTER:
                self.show("live")
            self.update_model(state)
            if not self.shown:
                if self.painter and idle > 120 and state != "printing":
                    self.painter = None         # geheugen vrijgeven
                    self.painter_file = None if state != "complete" else self.painter_file
                continue
            if now > next_check:                # is Creality net gaan slapen? Dan het beeld weer aan.
                next_check = now + 1
                asleep = self.d.stock_asleep()
                if asleep and not self.asleep:
                    time.sleep(0.3)
                    self.d.power(True)
                    self.d.pan(1)
                self.asleep = asleep
            if idle > DIM_AFTER:
                self.dim()
            if state != "printing" and idle > 600:
                self.hide(wake=False)
                continue
            if now > next_draw or (self.more and self.page == "live"):
                self.draw()
                next_draw = now + (1.0 if self.page == "live" else 0.5)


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
