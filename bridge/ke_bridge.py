#!/usr/bin/env python3
"""ke-bridge: verbindt Moonraker op de printer met ke-relay (Cloudflare).

De printer belt zelf naar buiten (uitgaande wss-verbinding), dus er hoeft thuis
niets open te staan. Alleen standaard-Python (3.8+) nodig, geen extra pakketten.

  ke-relay  <--wss-->  ke-bridge  <--ws-->  Moonraker (127.0.0.1:7125)
                           |
                           +--http--> camera-snapshot (optioneel)
"""

import argparse
import base64
import hashlib
import json
import logging
import logging.handlers
import os
import socket
import ssl
import struct
import threading
import time
import urllib.parse
import urllib.request

try:
    import ke_model          # 3D-model van gcode (heeft numpy nodig)
except ImportError:
    ke_model = None

VERSION = "1.3.0"
GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MAX_FRAME = 8 * 1024 * 1024

# Binaire berichten naar de relay beginnen met een type-byte.
BIN_CAMERA = b"\x01"   # + JPEG
BIN_FILE = b"\x02"     # + 2 bytes headerlengte + JSON-header + bestand
FILE_EXTS = (".png", ".jpg", ".jpeg")
MAX_FILE = 1024 * 1024
MODEL = "@model/"        # pad "@model/<deel>/<bestand.gcode>" vraagt een stuk 3D-model
MODEL_PART = 192 * 1024

# Notificaties die we niet doorsturen (veel verkeer, niet nodig in de app).
SKIP_NOTIFY = {"notify_proc_stat_update"}

DEFAULTS = {
    "relay_url": "",                # bv. https://ke-relay.jouwnaam.workers.dev
    "printer_key": "",
    "moonraker_url": "ws://127.0.0.1:7125/websocket",
    "snapshot_url": "",             # bv. http://127.0.0.1:8080/?action=snapshot
    "cam_fps": 2,
    "gcodes_dir": "/usr/data/printer_data/gcodes",
    "model_dir": "/usr/data/ke-bridge/modellen",
    "cafile": "",                   # optioneel eigen CA-bundel
    "log_file": "",
}

log = logging.getLogger("ke-bridge")


def job_message(job):
    """Melding voor een afgelopen print, of None als er niets te melden valt
    (zelf gestopt, of alleen Moonraker die herstart)."""
    status = job.get("status")
    name = os.path.basename(str(job.get("filename") or "Print"))
    name = name[:-6] if name.lower().endswith(".gcode") else name
    name = name[8:].strip(" -") if name.upper().startswith("CE3V3KE_") else name.strip()
    m = int((job.get("print_duration") or 0) // 60)
    took = "%du %02dm" % (m // 60, m % 60) if m >= 60 else "%d min" % max(1, m)
    if status == "completed":
        return "Print is klaar", "%s, in %s." % (name, took)
    if status in ("error", "klippy_shutdown", "klippy_disconnect"):
        return "Print mislukt", "%s stopte na %s. Kijk even bij de printer." % (name, took)
    return None


# ---------------------------------------------------------------------------
#  Minimale websocket-client (RFC 6455), alleen standaardbibliotheek
# ---------------------------------------------------------------------------
class WSClosed(Exception):
    pass


class WebSocket:
    def __init__(self, url, headers=None, timeout=15, cafile=None):
        u = urllib.parse.urlparse(url)
        if u.scheme in ("https", "wss"):
            secure = True
        elif u.scheme in ("http", "ws"):
            secure = False
        else:
            raise ValueError("Onbekend schema: %s" % u.scheme)
        port = u.port or (443 if secure else 80)
        sock = socket.create_connection((u.hostname, port), timeout=timeout)
        sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
        except OSError:
            pass
        if secure:
            ctx = ssl.create_default_context(cafile=cafile or None)
            sock = ctx.wrap_socket(sock, server_hostname=u.hostname)

        key = base64.b64encode(os.urandom(16)).decode()
        path = (u.path or "/") + (("?" + u.query) if u.query else "")
        host = u.hostname if u.port is None else "%s:%d" % (u.hostname, u.port)
        lines = [
            "GET %s HTTP/1.1" % path,
            "Host: %s" % host,
            "Upgrade: websocket",
            "Connection: Upgrade",
            "Sec-WebSocket-Key: %s" % key,
            "Sec-WebSocket-Version: 13",
            "User-Agent: ke-bridge/%s" % VERSION,
        ]
        for k, v in (headers or {}).items():
            lines.append("%s: %s" % (k, v))
        sock.sendall(("\r\n".join(lines) + "\r\n\r\n").encode())

        buf = bytearray()
        while b"\r\n\r\n" not in buf:
            chunk = sock.recv(4096)
            if not chunk:
                raise ConnectionError("Verbinding gesloten tijdens handshake")
            buf += chunk
            if len(buf) > 65536:
                raise ConnectionError("Handshake-antwoord te groot")
        head, _, rest = bytes(buf).partition(b"\r\n\r\n")
        status_line = head.split(b"\r\n", 1)[0].decode("latin-1")
        if " 101 " not in status_line + " ":
            raise ConnectionError("Handshake geweigerd: %s" % status_line)
        accept = base64.b64encode(hashlib.sha1((key + GUID).encode()).digest())
        if accept.lower() not in head.lower():
            raise ConnectionError("Ongeldige Sec-WebSocket-Accept")

        sock.settimeout(None)
        self.sock = sock
        self.buf = bytearray(rest)
        self.lock = threading.Lock()
        self.closed = False

    def _recv_exact(self, n):
        while len(self.buf) < n:
            chunk = self.sock.recv(max(65536, n - len(self.buf)))
            if not chunk:
                raise WSClosed("Verbinding gesloten")
            self.buf += chunk
        data = bytes(self.buf[:n])
        del self.buf[:n]
        return data

    @staticmethod
    def _xor(payload, mask):
        n = len(payload)
        if n == 0:
            return b""
        m = (mask * (n // 4 + 1))[:n]
        return (int.from_bytes(payload, "big") ^ int.from_bytes(m, "big")).to_bytes(n, "big")

    def _send_frame(self, opcode, payload):
        header = bytearray([0x80 | opcode])
        n = len(payload)
        if n < 126:
            header.append(0x80 | n)
        elif n < 65536:
            header.append(0x80 | 126)
            header += struct.pack("!H", n)
        else:
            header.append(0x80 | 127)
            header += struct.pack("!Q", n)
        mask = os.urandom(4)
        header += mask
        data = bytes(header) + self._xor(payload, mask)
        with self.lock:
            if self.closed:
                raise WSClosed("Al gesloten")
            self.sock.sendall(data)

    def send_text(self, text):
        self._send_frame(0x1, text.encode("utf-8"))

    def send_binary(self, data):
        self._send_frame(0x2, data)

    def recv(self):
        """Geeft (opcode, payload) van een compleet bericht terug."""
        msg_op = None
        parts = []
        while True:
            b1, b2 = self._recv_exact(2)
            fin = b1 & 0x80
            op = b1 & 0x0F
            masked = b2 & 0x80
            n = b2 & 0x7F
            if n == 126:
                n = struct.unpack("!H", self._recv_exact(2))[0]
            elif n == 127:
                n = struct.unpack("!Q", self._recv_exact(8))[0]
            if n > MAX_FRAME:
                raise WSClosed("Frame te groot")
            mask = self._recv_exact(4) if masked else None
            payload = self._recv_exact(n)
            if mask:
                payload = self._xor(payload, mask)
            if op == 0x9:  # ping
                self._send_frame(0xA, payload)
                continue
            if op == 0xA:  # pong
                continue
            if op == 0x8:  # close
                try:
                    self._send_frame(0x8, payload[:2])
                except Exception:
                    pass
                self.close()
                raise WSClosed("Gesloten door andere kant")
            if op in (0x1, 0x2):
                msg_op = op
                parts = [payload]
            elif op == 0x0:
                parts.append(payload)
            if fin and msg_op is not None:
                return msg_op, b"".join(parts)

    def close(self):
        with self.lock:
            if self.closed:
                return
            self.closed = True
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            self.sock.close()
        except OSError:
            pass


# ---------------------------------------------------------------------------
#  Brug
# ---------------------------------------------------------------------------
class Bridge:
    def __init__(self, cfg):
        self.cfg = cfg
        self.relay = None
        self.moon = None
        self.clients = 0
        self.cam = False
        self.pending = {}  # lokaal id -> (client, origineel id, tijd)
        self.pending_lock = threading.Lock()
        self.next_id = 1
        self.last_relay_rx = 0.0
        self.pushes = {}               # id -> [bericht, tijd, pogingen], tot de relay bevestigt
        self.file_slots = threading.Semaphore(3)
        self.models = ke_model.Store(cfg["gcodes_dir"], cfg["model_dir"]) if ke_model else None
        self.model_lock = threading.Lock()
        u = urllib.parse.urlparse(cfg["moonraker_url"])
        self.moon_http = cfg.get("moonraker_http") or "http://%s" % u.netloc

    # -- relay ---------------------------------------------------------------
    def send_relay(self, obj):
        ws = self.relay
        if ws is None:
            return
        try:
            ws.send_text(json.dumps(obj, separators=(",", ":")))
        except Exception as e:
            log.debug("Sturen naar relay mislukt: %s", e)

    # -- meldingen -------------------------------------------------------------
    def on_history(self, m):
        p = (m.get("params") or [{}])[0]
        if p.get("action") != "finished":
            return
        job = p.get("job") or {}
        msg = job_message(job)
        if msg:
            pid = "%s-%s" % (job.get("job_id"), int(job.get("start_time") or 0))
            log.info("Melding: %s (%s)", msg[0], pid)
            self.pushes[pid] = [{"t": "push", "id": pid, "title": msg[0], "body": msg[1]}, time.monotonic(), 0]
            self.flush_pushes()

    def flush_pushes(self):
        """Ook na een wegvallende verbinding komt de melding zo nog aan."""
        for pid, entry in list(self.pushes.items()):
            if time.monotonic() - entry[1] > 6 * 3600 or entry[2] >= 20:
                self.pushes.pop(pid, None)
            elif self.relay is not None:
                entry[2] += 1
                self.send_relay(entry[0])

    def relay_loop(self):
        url = self.cfg["relay_url"].rstrip("/")
        url = "wss://" + url.split("://", 1)[-1] if url.startswith("https://") else url
        url = "ws://" + url.split("://", 1)[-1] if url.startswith("http://") else url
        url += "/ws/printer"
        backoff = 2
        while True:
            ws = None
            try:
                ws = WebSocket(url, headers={"Authorization": "Bearer " + self.cfg["printer_key"]},
                               cafile=self.cfg.get("cafile"))
                self.relay = ws
                self.last_relay_rx = time.time()
                backoff = 2
                log.info("Verbonden met relay")
                self.send_relay({"t": "moonraker", "up": self.moon is not None})
                self.flush_pushes()
                while True:
                    op, data = ws.recv()
                    self.last_relay_rx = time.time()
                    if op != 0x1:
                        continue
                    try:
                        m = json.loads(data.decode("utf-8"))
                    except ValueError:
                        continue
                    t = m.get("t")
                    if t == "req":
                        self.handle_request(m)
                    elif t == "file":
                        self.handle_file(m)
                    elif t == "pushed":
                        self.pushes.pop(m.get("id"), None)
                    elif t == "clients":
                        self.clients = int(m.get("n") or 0)
                        self.cam = bool(m.get("cam"))
                        log.info("Apps verbonden: %d, camera: %s", self.clients, "aan" if self.cam else "uit")
            except Exception as e:
                log.warning("Relay-verbinding: %s", e)
            finally:
                self.relay = None
                self.clients = 0
                self.cam = False
                if ws:
                    ws.close()
            time.sleep(backoff)
            backoff = min(60, backoff * 2)

    def handle_request(self, m):
        client = m.get("c")
        req = m.get("m")
        if not isinstance(req, dict):
            return
        orig_id = req.get("id")
        moon = self.moon
        if moon is None:
            if orig_id is not None:
                self.send_relay({"t": "res", "c": client, "m": {
                    "jsonrpc": "2.0", "id": orig_id,
                    "error": {"code": -32000, "message": "Moonraker is niet bereikbaar"}}})
            return
        req = dict(req)
        if orig_id is not None:
            with self.pending_lock:
                lid = self.next_id
                self.next_id += 1
                self.pending[lid] = (client, orig_id, time.time())
            req["id"] = lid
        try:
            moon.send_text(json.dumps(req, separators=(",", ":")))
        except Exception as e:
            log.warning("Sturen naar Moonraker mislukt: %s", e)

    # -- moonraker -----------------------------------------------------------
    def moon_loop(self):
        while True:
            ws = None
            try:
                ws = WebSocket(self.cfg["moonraker_url"])
                self.moon = ws
                log.info("Verbonden met Moonraker")
                ws.send_text(json.dumps({
                    "jsonrpc": "2.0", "method": "server.connection.identify", "id": 0,
                    "params": {"client_name": "ke-bridge", "version": VERSION, "type": "bot",
                               "url": "https://github.com/BeerGames5/ke-app"}}))
                self.send_relay({"t": "moonraker", "up": True})
                while True:
                    op, data = ws.recv()
                    if op != 0x1:
                        continue
                    try:
                        m = json.loads(data.decode("utf-8"))
                    except ValueError:
                        continue
                    if m.get("method") == "notify_history_changed":
                        self.on_history(m)
                    mid = m.get("id")
                    if mid is not None:
                        with self.pending_lock:
                            entry = self.pending.pop(mid, None)
                        if entry:
                            m["id"] = entry[1]
                            self.send_relay({"t": "res", "c": entry[0], "m": m})
                    elif "method" in m and self.clients > 0 and m["method"] not in SKIP_NOTIFY:
                        self.send_relay({"t": "ntf", "m": m})
            except Exception as e:
                log.warning("Moonraker-verbinding: %s", e)
            finally:
                was_up = self.moon is not None
                self.moon = None
                if ws:
                    ws.close()
                if was_up:
                    self.send_relay({"t": "moonraker", "up": False})
                self.fail_pending("Moonraker-verbinding verbroken")
            time.sleep(3)

    def fail_pending(self, reason, older_than=None):
        now = time.time()
        with self.pending_lock:
            items = [(k, v) for k, v in self.pending.items()
                     if older_than is None or now - v[2] > older_than]
            for k, _ in items:
                del self.pending[k]
        for _, (client, orig, _) in items:
            self.send_relay({"t": "res", "c": client, "m": {
                "jsonrpc": "2.0", "id": orig, "error": {"code": -32000, "message": reason}}})

    # -- bestanden (thumbnails) ----------------------------------------------
    def handle_file(self, m):
        """Haalt een klein afbeeldingsbestand (thumbnail) op bij Moonraker en
        stuurt het binair terug naar de app die erom vroeg."""
        client, rid, path = m.get("c"), m.get("id"), str(m.get("path") or "")
        if path.startswith(MODEL):
            threading.Thread(target=self.send_model, args=(client, rid, path[len(MODEL):]), daemon=True).start()
            return
        ok = (path and ".." not in path.split("/") and not path.startswith("/")
              and path.lower().endswith(FILE_EXTS))
        if not ok:
            self.send_file(client, rid, None, "Bestand niet toegestaan")
            return
        if not self.file_slots.acquire(blocking=False):
            self.send_file(client, rid, None, "Te druk, probeer opnieuw")
            return

        def work():
            try:
                url = self.moon_http + "/server/files/gcodes/" + urllib.parse.quote(path)
                with urllib.request.urlopen(url, timeout=10) as r:
                    data = r.read(MAX_FILE + 1)
                if len(data) > MAX_FILE:
                    self.send_file(client, rid, None, "Bestand te groot")
                else:
                    self.send_file(client, rid, data, None)
            except Exception as e:
                self.send_file(client, rid, None, str(e))
            finally:
                self.file_slots.release()

        threading.Thread(target=work, daemon=True).start()

    def send_model(self, client, rid, spec):
        """Stuurt een stuk van het 3D-model. Antwoordt "BEZIG" zolang het model
        nog gemaakt wordt; de app vraagt het dan later opnieuw."""
        try:
            if not self.models:
                raise ValueError("3D-model is op deze printer niet beschikbaar")
            part, _, path = spec.partition("/")
            part = int(part)
            with self.model_lock:
                kem = self.models.get(path)
            size = os.path.getsize(kem)
            parts = (size + MODEL_PART - 1) // MODEL_PART
            if not 0 <= part < parts:
                raise ValueError("Onbekend deel")
            with open(kem, "rb") as f:
                f.seek(part * MODEL_PART)
                self.send_file(client, rid, f.read(MODEL_PART), None, parts=parts, size=size)
        except Exception as e:
            busy = ke_model is not None and isinstance(e, ke_model.Busy)
            self.send_file(client, rid, None, "BEZIG" if busy else str(e))

    def send_file(self, client, rid, data, error, **extra):
        ws = self.relay
        if ws is None:
            return
        head = json.dumps(dict(extra, c=client, id=rid, error=error), separators=(",", ":")).encode()
        try:
            ws.send_binary(BIN_FILE + struct.pack("!H", len(head)) + head + (data or b""))
        except Exception as e:
            log.debug("Bestand sturen mislukt: %s", e)

    # -- camera --------------------------------------------------------------
    def cam_loop(self):
        url = self.cfg.get("snapshot_url")
        if not url:
            return
        interval = 1.0 / max(0.2, float(self.cfg.get("cam_fps") or 2))
        errors = 0
        while True:
            if not (self.cam and self.relay):
                time.sleep(0.5)
                continue
            start = time.time()
            try:
                with urllib.request.urlopen(url, timeout=5) as r:
                    data = r.read(4 * 1024 * 1024)
                ws = self.relay
                if ws and data:
                    ws.send_binary(BIN_CAMERA + data)
                errors = 0
            except Exception as e:
                errors += 1
                if errors in (1, 10) or errors % 100 == 0:
                    log.warning("Camerabeeld ophalen mislukt (%d x): %s", errors, e)
                time.sleep(min(10, errors))
            time.sleep(max(0.0, interval - (time.time() - start)))

    # -- onderhoud -----------------------------------------------------------
    def keepalive_loop(self):
        while True:
            time.sleep(25)
            ws = self.relay
            if ws is not None:
                if time.time() - self.last_relay_rx > 80:
                    log.warning("Relay reageert niet meer, opnieuw verbinden")
                    ws.close()
                else:
                    self.send_relay({"t": "ping"})
                    self.flush_pushes()
            self.fail_pending("Geen antwoord van Moonraker", older_than=900)   # bed meten of PID duurt minuten

    def run(self):
        for target in (self.moon_loop, self.relay_loop, self.cam_loop, self.keepalive_loop):
            threading.Thread(target=target, daemon=True, name=target.__name__).start()
        while True:
            time.sleep(3600)


def load_config(path):
    cfg = dict(DEFAULTS)
    with open(path, "r") as f:
        cfg.update(json.load(f))
    if not cfg["relay_url"] or not cfg["printer_key"]:
        raise SystemExit("relay_url en printer_key moeten in %s staan" % path)
    return cfg


def main():
    ap = argparse.ArgumentParser(description="ke-bridge %s" % VERSION)
    ap.add_argument("-c", "--config", default="/usr/data/ke-bridge/config.json")
    ap.add_argument("-v", "--verbose", action="store_true")
    args = ap.parse_args()
    cfg = load_config(args.config)

    handlers = [logging.StreamHandler()]
    if cfg.get("log_file"):
        handlers = [logging.handlers.RotatingFileHandler(cfg["log_file"], maxBytes=256 * 1024, backupCount=1)]
    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO,
                        format="%(asctime)s %(levelname)s %(message)s", handlers=handlers)
    log.info("ke-bridge %s start (relay: %s)", VERSION, cfg["relay_url"])
    Bridge(cfg).run()


if __name__ == "__main__":
    main()
