#!/usr/bin/env python3
"""ke_model: zet een gcode-bestand om naar een compact lagenmodel (.kem).

Het model bevat per laag de geprinte lijnen, met bij elke lijn de plek in het
gcode-bestand. Met `virtual_sdcard.file_position` van Klipper weten de app en
het printerscherm daardoor precies tot welke lijn er geprint is.

Gebruik:  nice -n 19 python3 ke_model.py <bestand.gcode> <uitvoer.kem>

Formaat (little endian):
  4s  "KEM1"
  u32 lengte JSON-kop, daarna de kop: {size, mtime, nl, np, nv, typed, bbox}
  zlib-blok met achter elkaar:
    f4[nl]    hoogte per laag
    u4[nl+1]  eerste lijn (index) per laag
    u4[np]    byte in het gcode-bestand waar de lijn eindigt
    u4[np+1]  eerste punt (index) per lijn
    u1[np]    soort lijn (zie KIND_*)
    i2[nv*2]  punten x,y in 1/100 mm, als verschil met het vorige punt
"""

import fcntl
import hashlib
import json
import math
import os
import re
import struct
import subprocess
import sys
import zlib

import numpy as np

MAGIC = b"KEM1"
CHUNK = 160 * 1024
MAX_GCODE = 120 * 1024 * 1024
OUTER, INNER, SKIN, FILL, SUPPORT, SKIRT, CUSTOM = range(7)

LINE = re.compile(
    rb"(G([0123])(?=[ \r\n;])(?: F[\d.]+)?(?: X(-?[\d.]+))?(?: Y(-?[\d.]+))?(?: Z(-?[\d.]+))?"
    rb"(?: I(-?[\d.]+))?(?: J(-?[\d.]+))?(?: E(-?[\d.]+))?[^\n]*\n"
    rb"|;TYPE:([^\r\n]*)[^\n]*\n"
    rb"|(G92|M82|M83|G90|G91|;LAYER_CHANGE|;LAYER:)[^\n]*\n"
    rb"|[^\n]*\n)")
G92_E = re.compile(rb"E(-?[\d.]+)")


def kind_of(name):
    n = name.strip().lower().replace(b"-", b" ")
    if b"support" in n or b"tower" in n:
        return SUPPORT
    if b"skirt" in n or b"brim" in n:
        return SKIRT
    if b"custom" in n:
        return CUSTOM
    if n in (b"wall outer", b"outer wall", b"external perimeter") or n.startswith(b"overhang"):
        return OUTER
    if n in (b"wall inner", b"inner wall", b"perimeter"):
        return INNER
    if n in (b"skin", b"top surface", b"bottom surface", b"ironing", b"top solid infill"):
        return SKIN
    return FILL


def numbers(col):
    a = np.array(col, dtype="S14")
    out = np.full(len(col), np.nan)
    has = a != b""
    if has.any():
        out[has] = a[has].astype(np.float64)
    return out


def ffill(a, first):
    """Lege waarden vullen met de vorige bekende waarde."""
    idx = np.where(np.isnan(a), -1, np.arange(len(a)))
    np.maximum.accumulate(idx, out=idx)
    return np.where(idx < 0, first, a[np.maximum(idx, 0)])


def arc_points(x0, y0, x1, y1, i, j, clockwise):
    cx, cy = x0 + i, y0 + j
    r = math.hypot(i, j)
    a0, a1 = math.atan2(y0 - cy, x0 - cx), math.atan2(y1 - cy, x1 - cx)
    sweep = a1 - a0
    if clockwise and sweep >= -1e-9:
        sweep -= 2 * math.pi
    elif not clockwise and sweep <= 1e-9:
        sweep += 2 * math.pi
    n = max(2, min(90, int(abs(sweep) / 0.2) + 1))
    pts = [(cx + r * math.cos(a0 + sweep * k / n), cy + r * math.sin(a0 + sweep * k / n)) for k in range(1, n)]
    return pts + [(x1, y1)]


class Builder:
    def __init__(self):
        self.x = self.y = self.z = self.e = 0.0
        self.rel_e = self.rel_pos = False
        self.kind = CUSTOM
        self.typed = False
        self.layer = -1          # nummer uit de slicer-commentaren
        self.offset = 0
        self.out = []            # (laag, z, soort, offset, aantal punten) + punten per blok

    def feed(self, data):
        cols = list(zip(*LINE.findall(data)))
        if not cols:
            return
        n = len(cols[0])
        off = self.offset + np.cumsum(np.fromiter(map(len, cols[0]), np.int64, n))
        self.offset = int(off[-1])
        g = np.array(cols[1], dtype="S1")
        move = g != b""

        kind = np.full(n, np.nan)
        layer = np.full(n, np.nan)
        rel_e = np.full(n, np.nan)
        rel_p = np.full(n, np.nan)
        e = numbers(cols[7])
        for i, t in enumerate(cols[8]):
            if t:
                kind[i] = kind_of(t)
                self.typed = True
        for i, c in enumerate(cols[9]):
            if not c:
                continue
            if c == b"G92":
                m = G92_E.search(cols[0][i])
                if m:
                    e[i] = float(m.group(1))
                elif not re.search(rb"[XYZ]", cols[0][i]):
                    e[i] = 0.0
            elif c in (b"M82", b"M83"):
                rel_e[i] = c == b"M83"
            elif c in (b"G90", b"G91"):
                rel_p[i] = c == b"G91"
                rel_e[i] = c == b"G91" if c == b"G91" else np.nan
            else:
                self.layer += 1
                layer[i] = self.layer
        first_layer = self.layer - int(np.count_nonzero(~np.isnan(layer)))

        kind = ffill(kind, self.kind)
        layer = ffill(layer, first_layer)
        rel_e = ffill(rel_e, float(self.rel_e))
        rel_p = ffill(rel_p, float(self.rel_pos)) > 0
        x, y, z = numbers(cols[2]), numbers(cols[3]), numbers(cols[4])
        for a in (x, y, z):
            a[rel_p] = np.nan   # relatieve sprongetjes (start/eind) tellen niet mee
        x, y, z = ffill(x, self.x), ffill(y, self.y), ffill(z, self.z)
        ea = ffill(e, self.e)
        de = np.where(rel_e > 0, np.nan_to_num(e), np.diff(np.concatenate(([self.e], ea))))
        x0, y0 = np.concatenate(([self.x], x[:-1])), np.concatenate(([self.y], y[:-1]))

        self.x, self.y, self.z = float(x[-1]), float(y[-1]), float(z[-1])
        self.e, self.kind = float(ea[-1]), int(kind[-1])
        self.rel_e, self.rel_pos = bool(rel_e[-1] > 0), bool(rel_p[-1])

        use = move & (de > 0) & ((x != x0) | (y != y0)) & ~rel_p
        idx = np.nonzero(use)[0]
        if not len(idx):
            return
        arcs = idx[(g[idx] == b"2") | (g[idx] == b"3")]
        x0, y0, x1, y1 = x0[idx], y0[idx], x[idx], y[idx]
        z, k, o, ly = z[idx], kind[idx].astype(np.uint8), off[idx], layer[idx].astype(np.int32)
        if len(arcs):
            x0, y0, x1, y1, z, k, o, ly = self.expand_arcs(cols, g, idx, x0, y0, x1, y1, z, k, o, ly)
        self.polylines(x0, y0, x1, y1, z, k, o, ly)

    @staticmethod
    def expand_arcs(cols, g, idx, x0, y0, x1, y1, z, k, o, ly):
        rows = []
        for n, i in enumerate(idx):
            i_, j_ = cols[5][i], cols[6][i]
            if g[i] in (b"2", b"3") and (i_ or j_):
                px, py = x0[n], y0[n]
                for qx, qy in arc_points(px, py, x1[n], y1[n], float(i_ or 0), float(j_ or 0), g[i] == b"2"):
                    rows.append((px, py, qx, qy, z[n], k[n], o[n], ly[n]))
                    px, py = qx, qy
            else:
                rows.append((x0[n], y0[n], x1[n], y1[n], z[n], k[n], o[n], ly[n]))
        c = [np.array(v) for v in zip(*rows)]
        return c[0], c[1], c[2], c[3], c[4], c[5].astype(np.uint8), c[6].astype(np.int64), c[7].astype(np.int32)

    def polylines(self, x0, y0, x1, y1, z, k, o, ly):
        n = len(x0)
        brk = np.ones(n, bool)
        brk[1:] = ((x0[1:] != x1[:-1]) | (y0[1:] != y1[:-1]) | (k[1:] != k[:-1])
                   | (z[1:] != z[:-1]) | (ly[1:] != ly[:-1]))
        # Punten weglaten waar de lijn (bijna) recht doorloopt.
        dx, dy = x1 - x0, y1 - y0
        ln = np.sqrt(dx * dx + dy * dy)
        cells = np.floor(np.cumsum(ln))
        keep = np.ones(n, bool)
        dot = dx[1:] * dx[:-1] + dy[1:] * dy[:-1]
        straight = dot > 0.966 * ln[1:] * ln[:-1]
        keep[:-1] = brk[1:] | ~straight | (cells[1:] != cells[:-1])

        starts = np.nonzero(brk)[0]
        ends = np.append(starts[1:], n) - 1
        kept = np.cumsum(keep)
        counts = kept[ends] - np.where(starts > 0, kept[starts - 1], 0) + 1   # + beginpunt
        # Volgorde: beginpunt, daarna de bewaarde eindpunten.
        total = int(counts.sum())
        first = np.concatenate(([0], np.cumsum(counts)[:-1]))
        px, py = np.empty(total), np.empty(total)
        rest = np.ones(total, bool)
        rest[first] = False
        px[first], py[first] = x0[starts], y0[starts]
        px[rest], py[rest] = x1[keep], y1[keep]
        pts = np.empty((total, 2), np.int16)
        pts[:, 0] = np.clip(np.round(px * 100), -32000, 32000)
        pts[:, 1] = np.clip(np.round(py * 100), -32000, 32000)
        self.out.append((ly[starts], z[starts].astype(np.float32), k[starts],
                         o[ends].astype(np.uint32), counts.astype(np.uint32), pts))

    def finish(self):
        if not self.out:
            raise SystemExit("Geen printlijnen gevonden")
        ly, z, k, o, cnt, pts = (np.concatenate(c) for c in zip(*self.out))
        cnt = cnt.astype(np.intp)            # 32-bits processor: repeat() wil intp
        self.out = []
        if self.typed:                       # opstartlijnen e.d. niet tonen
            show = k != CUSTOM
            pts = pts[np.repeat(show, cnt)]
            ly, z, k, o, cnt = ly[show], z[show], k[show], o[show], cnt[show]
        else:
            k = np.zeros_like(k)
        if not len(k):
            raise SystemExit("Geen printlijnen gevonden")
        if self.layer >= 1:                  # lagen volgens de slicer
            new = np.concatenate(([True], ly[1:] != ly[:-1]))
        else:                                # lagen afleiden uit de hoogte
            new = np.zeros(len(z), bool)
            base = None
            for i in np.concatenate(([0], np.nonzero(np.diff(z))[0] + 1)):
                if base is None or z[i] > base + 0.06 or z[i] < base - 0.001:
                    new[i], base = True, z[i]
        lay = np.append(np.nonzero(new)[0], len(k)).astype(np.intp)
        lz = np.maximum.reduceat(z, lay[:-1]).astype(np.float32)
        return lz, lay, o, np.concatenate(([0], np.cumsum(cnt))).astype(np.uint32), k.astype(np.uint8), pts


def build(src, dst):
    st = os.stat(src)
    b = Builder()
    with open(src, "rb") as f:
        tail = b""
        while True:
            data = f.read(CHUNK)
            if not data:
                break
            data = tail + data
            cut = data.rfind(b"\n") + 1
            tail = data[cut:]
            if cut:
                b.feed(data[:cut])
        if tail:
            b.feed(tail + b"\n")
    lz, lay, o, vs, k, pts = b.finish()
    lo, hi = pts.min(axis=0), pts.max(axis=0)
    head = {"size": st.st_size, "mtime": int(st.st_mtime), "nl": len(lz), "np": len(k), "nv": len(pts),
            "typed": b.typed, "bbox": [int(lo[0]) / 100, int(lo[1]) / 100, int(hi[0]) / 100, int(hi[1]) / 100]}
    delta = pts.copy()
    delta[1:] = pts[1:] - pts[:-1]           # int16 mag overlopen: optellen loopt net zo terug
    c = zlib.compressobj(3)
    tmp = dst + ".tmp"
    with open(tmp, "wb") as f:
        h = json.dumps(head, separators=(",", ":")).encode()
        f.write(MAGIC + struct.pack("<I", len(h)) + h)
        for a in (lz.astype("<f4"), lay.astype("<u4"), o.astype("<u4"), vs.astype("<u4"), k, delta.astype("<i2")):
            f.write(c.compress(a.tobytes()))
        f.write(c.flush())
    os.replace(tmp, dst)
    return head


def load(path):
    with open(path, "rb") as f:
        if f.read(4) != MAGIC:
            raise ValueError("Geen KEM-bestand")
        head = json.loads(f.read(struct.unpack("<I", f.read(4))[0]).decode())
        raw = zlib.decompress(f.read())
    nl, npl, nv = head["nl"], head["np"], head["nv"]
    out, pos = [], 0
    for dtype, n in (("<f4", nl), ("<u4", nl + 1), ("<u4", npl), ("<u4", npl + 1), ("u1", npl), ("<i2", nv * 2)):
        a = np.frombuffer(raw, dtype, n, pos)
        pos += a.nbytes
        out.append(a)
    pts = np.cumsum(out[5].reshape(-1, 2), axis=0, dtype=np.int16)
    return head, out[0], out[1], out[2], out[3], out[4], pts


def cache_name(path, size, mtime):
    return hashlib.sha1(("%s|%d|%d" % (path, size, int(mtime))).encode()).hexdigest()[:20] + ".kem"


class Busy(Exception):
    """Het model wordt nog gemaakt."""


class Store:
    """Modellen op schijf bewaren en op lage prioriteit laten maken."""

    def __init__(self, gcodes="/usr/data/printer_data/gcodes", cache="/usr/data/ke-bridge/modellen", keep=30):
        self.gcodes, self.cache, self.keep = gcodes, cache, keep
        self.job = None          # (doelbestand, proces)
        self.failed = {}

    def source(self, path):
        parts = path.split("/")
        if not path.lower().endswith(".gcode") or path.startswith("/") or ".." in parts or "\0" in path:
            raise ValueError("Bestand niet toegestaan")
        src = os.path.join(self.gcodes, path)
        if not os.path.isfile(src):
            raise ValueError("Bestand niet gevonden")
        return src

    def get(self, path):
        """Geeft het .kem-bestand, of gooit Busy zolang het nog gemaakt wordt."""
        src = self.source(path)
        st = os.stat(src)
        dst = os.path.join(self.cache, cache_name(path, st.st_size, st.st_mtime))
        if os.path.exists(dst):
            os.utime(dst, None)
            return dst
        if dst in self.failed:
            raise ValueError(self.failed[dst])
        if st.st_size > MAX_GCODE:
            raise ValueError("Bestand te groot voor een 3D-model")
        if self.job:
            job_dst, proc = self.job
            if proc.poll() is None:
                raise Busy()
            self.job = None
            if job_dst == dst and not os.path.exists(dst):
                self.failed[dst] = "Van dit bestand kan geen model gemaakt worden"
                raise ValueError(self.failed[dst])
        os.makedirs(self.cache, exist_ok=True)
        self.prune()
        self.job = (dst, subprocess.Popen(
            [sys.executable, os.path.abspath(__file__), src, dst], preexec_fn=lambda: os.nice(19),
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
        raise Busy()

    def prune(self):
        files = [os.path.join(self.cache, f) for f in os.listdir(self.cache) if f.endswith(".kem")]
        files.sort(key=os.path.getmtime, reverse=True)
        for f in files[self.keep:]:
            os.remove(f)


def main():
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    # De brug en het scherm kunnen hetzelfde model vragen: de tweede wacht even.
    with open(sys.argv[2] + ".lock", "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not os.path.exists(sys.argv[2]):
            print(json.dumps(build(sys.argv[1], sys.argv[2])))
        try:
            os.remove(sys.argv[2] + ".lock")
        except OSError:
            pass


if __name__ == "__main__":
    main()
