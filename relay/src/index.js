// ke-relay: Cloudflare Worker + Durable Object die de iPhone-app en de printer
// (ke-bridge) met elkaar verbindt. De printer belt zelf naar buiten, dus thuis
// hoeft er niets open te staan.
//
//   app  --wss /ws/client  (login-token)  -->  Hub  <-- wss /ws/printer (PRINTER_KEY) --  ke-bridge
//
// Berichten tussen app en Hub:
//   app -> hub   {t:"rpc", m:<moonraker json-rpc>}   {t:"cam", on:bool}
//   hub -> app   {t:"hello", id, printer, moonraker} {t:"printer", online} {t:"moonraker", up}
//                {t:"rpc", m:<antwoord of notificatie>}   binair = camerabeeld (JPEG)
// Berichten tussen printer en Hub:
//   app -> hub   {t:"push", op:"key"|"add"|"remove"|"test", ...}   hub -> app {t:"push", op, ...}
//   printer -> hub {t:"push", id, title, body}   hub -> printer {t:"pushed", id}
//   hub -> printer {t:"req", c:<clientId>, m:<json-rpc>}  {t:"clients", n, cam}
//   printer -> hub {t:"res", c, m}  {t:"ntf", m}  {t:"moonraker", up}  binair = JPEG

import { DurableObject } from "cloudflare:workers";
import { checkSub, newVapid, sendPush } from "./push.js";

const TOKEN_DAYS = 30;
const MAX_FAILS = 8;
const FAIL_WINDOW_MS = 15 * 60 * 1000;
const MAX_CLIENT_MSG = 64 * 1024;
const MAX_SUBS = 10;                                       // toestellen die meldingen krijgen
const CONTACT = "https://beergames5.github.io/ke-app/";    // verplicht contactadres voor pushdiensten

const enc = new TextEncoder();

function b64url(bytes) {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  return atob(s);
}

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}

// Vergelijking in constante tijd, zodat de lengte/inhoud niet via timing lekt.
function safeEqual(a, b) {
  const A = enc.encode(String(a));
  const B = enc.encode(String(b));
  let diff = A.length ^ B.length;
  const n = Math.max(A.length, B.length);
  for (let i = 0; i < n; i++) diff |= (A[i] || 0) ^ (B[i] || 0);
  return diff === 0;
}

// Tokens worden ongeldig zodra het wachtwoord of TOKEN_SECRET verandert.
async function passwordVersion(env) {
  return (await hmac(env.TOKEN_SECRET, "pw:" + env.APP_PASSWORD)).slice(0, 12);
}

async function makeToken(env) {
  const payload = b64url(enc.encode(JSON.stringify({
    exp: Date.now() + TOKEN_DAYS * 86400e3,
    v: await passwordVersion(env),
  })));
  return payload + "." + (await hmac(env.TOKEN_SECRET, payload));
}

async function verifyToken(env, token) {
  if (!token || !env.TOKEN_SECRET || !env.APP_PASSWORD) return false;
  const [payload, sig] = String(token).split(".");
  if (!payload || !sig) return false;
  if (!safeEqual(sig, await hmac(env.TOKEN_SECRET, payload))) return false;
  try {
    const data = JSON.parse(b64urlDecode(payload));
    return data.exp > Date.now() && data.v === (await passwordVersion(env));
  } catch {
    return false;
  }
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

// Het token reist mee als websocket-subprotocol ("tok.<token>"), zodat het
// niet in URL's of logs belandt.
function tokenFromProtocols(req) {
  const list = (req.headers.get("Sec-WebSocket-Protocol") || "").split(",").map((s) => s.trim());
  const t = list.find((p) => p.startsWith("tok."));
  return t ? t.slice(4) : null;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const origin = req.headers.get("Origin");
    const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
    const originOk = !!origin && allowed.includes(origin);
    const cors = originOk ? corsHeaders(origin) : {};

    if (req.method === "OPTIONS") return new Response(null, { status: originOk ? 204 : 403, headers: cors });

    const hub = env.HUB.get(env.HUB.idFromName("main"));

    switch (url.pathname) {
      case "/":
        return new Response("ke-relay ok\n", { headers: { "Content-Type": "text/plain" } });

      case "/api/login": {
        if (req.method !== "POST") return json({ error: "Alleen POST" }, 405, cors);
        if (!originOk) return json({ error: "Deze website mag niet inloggen" }, 403, cors);
        const res = await hub.fetch(req);
        return new Response(res.body, { status: res.status, headers: { ...Object.fromEntries(res.headers), ...cors } });
      }

      case "/api/check": {
        if (!originOk) return json({ error: "Deze website mag niet verbinden" }, 403, cors);
        const auth = req.headers.get("Authorization") || "";
        const ok = await verifyToken(env, auth.replace(/^Bearer\s+/i, ""));
        if (!ok) return json({ ok: false }, 401, cors);
        const status = await (await hub.fetch(new Request("https://hub/status"))).json();
        return json({ ok: true, ...status }, 200, cors);
      }

      case "/ws/client": {
        if (req.headers.get("Upgrade") !== "websocket") return json({ error: "Verwacht websocket" }, 426);
        if (!originOk) return json({ error: "Deze website mag niet verbinden" }, 403);
        if (!(await verifyToken(env, tokenFromProtocols(req)))) return json({ error: "Niet ingelogd" }, 401);
        return hub.fetch(req);
      }

      case "/ws/printer": {
        if (req.headers.get("Upgrade") !== "websocket") return json({ error: "Verwacht websocket" }, 426);
        const auth = req.headers.get("Authorization") || "";
        if (!env.PRINTER_KEY || !safeEqual(auth, "Bearer " + env.PRINTER_KEY)) return json({ error: "Onjuiste printer-sleutel" }, 401);
        return hub.fetch(req);
      }

      default:
        return json({ error: "Niet gevonden" }, 404, cors);
    }
  },
};

export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Pings worden beantwoord zonder het object wakker te maken (bespaart quota).
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
  }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/api/login") return this.login(req);
    if (url.pathname === "/status") {
      const p = this.printer();
      return json({ printer: !!p, moonraker: !!(p && p.deserializeAttachment()?.moonraker) });
    }
    if (url.pathname === "/ws/printer") return this.acceptPrinter();
    if (url.pathname === "/ws/client") return this.acceptClient();
    return json({ error: "Niet gevonden" }, 404);
  }

  // ---------- helpers ----------
  open(tag, except) {
    return this.ctx.getWebSockets(tag).filter((ws) => ws !== except && ws.readyState === WebSocket.OPEN);
  }

  printer(except) {
    const list = this.open("printer", except);
    return list.length ? list[list.length - 1] : null;
  }

  send(ws, data) {
    try { ws.send(data); } catch { /* verbinding is al weg */ }
  }

  broadcast(obj, except) {
    const data = typeof obj === "string" ? obj : JSON.stringify(obj);
    for (const ws of this.open("client", except)) this.send(ws, data);
  }

  // Laat de printer weten hoeveel apps er kijken (zonder kijkers stuurt hij niets).
  updatePrinter(except) {
    const p = this.printer(except);
    if (!p) return;
    const clients = this.open("client", except);
    const cam = clients.some((ws) => ws.deserializeAttachment()?.cam);
    this.send(p, JSON.stringify({ t: "clients", n: clients.length, cam }));
  }

  // ---------- login ----------
  async login(req) {
    const ip = req.headers.get("CF-Connecting-IP") || "local";
    const key = "fail:" + ip;
    const now = Date.now();
    let fails = (await this.ctx.storage.get(key)) || { n: 0, t: now };
    if (now - fails.t > FAIL_WINDOW_MS) fails = { n: 0, t: now };
    if (fails.n >= MAX_FAILS) return json({ error: "Te veel pogingen. Probeer het over 15 minuten opnieuw." }, 429);

    if (!this.env.APP_PASSWORD || !this.env.TOKEN_SECRET) return json({ error: "Relay is nog niet ingesteld (geheimen ontbreken)" }, 500);

    let body;
    try { body = await req.json(); } catch { return json({ error: "Ongeldig verzoek" }, 400); }

    if (!safeEqual(String(body?.password ?? ""), this.env.APP_PASSWORD)) {
      fails.n += 1;
      await this.ctx.storage.put(key, fails);
      await new Promise((r) => setTimeout(r, 400));
      return json({ error: "Onjuist wachtwoord" }, 401);
    }
    await this.ctx.storage.delete(key);
    return json({ token: await makeToken(this.env), days: TOKEN_DAYS });
  }

  // ---------- meldingen ----------
  async vapid() {
    let v = await this.ctx.storage.get("vapid");
    if (!v) await this.ctx.storage.put("vapid", v = await newVapid());
    return v;
  }

  async subs() {
    // Na een nieuw wachtwoord tellen oude toestellen niet meer mee.
    const pv = await passwordVersion(this.env);
    const all = [...await this.ctx.storage.list({ prefix: "sub:" })];
    const old = all.filter(([, s]) => s.pv !== pv).map(([k]) => k);
    if (old.length) await this.ctx.storage.delete(old);
    return all.filter(([, s]) => s.pv === pv);
  }

  async deliver(list, msg) {
    const vapid = await this.vapid();
    return Promise.all(list.map(async ([key, sub]) => {
      const r = await sendPush(vapid, sub, msg, CONTACT);
      if (r.gone) await this.ctx.storage.delete(key);
      if (!r.ok) console.log("melding mislukt", new URL(sub.endpoint).hostname, r.status);
      return r;
    }));
  }

  // De brug stuurt opnieuw tot hij antwoord krijgt; een id wordt maar één keer bezorgd.
  async pushFromPrinter(ws, m) {
    const id = String(m.id || "").slice(0, 100);
    if (!id) return;
    const done = (await this.ctx.storage.get("pushed")) || [];
    if (!done.includes(id)) {
      await this.ctx.storage.put("pushed", [id, ...done].slice(0, 30));
      await this.deliver(await this.subs(), { id, title: String(m.title || "").slice(0, 100), body: String(m.body || "").slice(0, 300) });
    }
    this.send(ws, JSON.stringify({ t: "pushed", id }));
  }

  async pushFromClient(ws, m) {
    const op = String(m.op), reply = (o) => this.send(ws, JSON.stringify({ t: "push", op, ...o }));
    const keyOf = async (endpoint) => "sub:" + (await hmac(this.env.TOKEN_SECRET, String(endpoint))).slice(0, 24);
    if (op === "key") return reply({ key: (await this.vapid()).pub });
    if (op === "add") {
      const sub = checkSub(m.sub || {}, this.env.PUSH_TEST_HOST);
      if (!sub) return reply({ error: "Dit toestel wordt niet ondersteund" });
      const key = await keyOf(sub.endpoint), list = await this.subs();
      if (!list.some(([k]) => k === key) && list.length >= MAX_SUBS) {
        list.sort((a, b) => a[1].at - b[1].at);
        await this.ctx.storage.delete(list[0][0]);
      }
      await this.ctx.storage.put(key, { ...sub, pv: await passwordVersion(this.env), at: Date.now() });
      return reply({ ok: true });
    }
    if (op === "remove") {
      await this.ctx.storage.delete(await keyOf(m.endpoint));
      return reply({ ok: true });
    }
    if (op === "test") {
      const key = await keyOf(m.endpoint), one = (await this.subs()).filter(([k]) => k === key);
      if (!one.length) return reply({ error: "zet meldingen uit en weer aan" });
      const [res] = await this.deliver(one, { id: "test-" + Date.now(), title: "Het werkt", body: "Zo krijg je bericht als een print klaar is." });
      return reply(res.ok ? { ok: true } : { error: "de pushdienst weigerde (" + (res.status || "geen antwoord") + ")" });
    }
  }

  // ---------- websockets ----------
  acceptPrinter() {
    for (const old of this.open("printer")) {
      try { old.close(4000, "Vervangen door nieuwe verbinding"); } catch {}
    }
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, ["printer"]);
    server.serializeAttachment({ role: "printer", moonraker: false });
    this.broadcast({ t: "printer", online: true });
    this.updatePrinter();
    return new Response(null, { status: 101, webSocket: client });
  }

  acceptClient() {
    const [client, server] = Object.values(new WebSocketPair());
    const id = crypto.randomUUID().slice(0, 8);
    this.ctx.acceptWebSocket(server, ["client"]);
    server.serializeAttachment({ role: "client", id, cam: false });
    const p = this.printer();
    server.send(JSON.stringify({ t: "hello", id, printer: !!p, moonraker: !!(p && p.deserializeAttachment()?.moonraker) }));
    this.updatePrinter();
    return new Response(null, { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": "ke-v1" } });
  }

  async webSocketMessage(ws, msg) {
    const a = ws.deserializeAttachment() || {};
    if (a.role === "printer") return this.fromPrinter(ws, a, msg);
    if (a.role === "client") return this.fromClient(ws, a, msg);
  }

  fromPrinter(ws, a, msg) {
    if (typeof msg !== "string") {
      // Binair: eerste byte is het type. 1 = camerabeeld, 2 = bestand voor één app.
      const u8 = new Uint8Array(msg);
      if (u8[0] === 1) {
        for (const c of this.open("client")) if (c.deserializeAttachment()?.cam) this.send(c, msg);
      } else if (u8[0] === 2 && u8.length >= 3) {
        const hlen = (u8[1] << 8) | u8[2];
        let head;
        try { head = JSON.parse(new TextDecoder().decode(u8.subarray(3, 3 + hlen))); } catch { return; }
        const c = this.open("client").find((x) => x.deserializeAttachment()?.id === head.c);
        if (c) this.send(c, msg);
      }
      return;
    }
    let m;
    try { m = JSON.parse(msg); } catch { return; }
    if (m.t === "res") {
      const c = this.open("client").find((x) => x.deserializeAttachment()?.id === m.c);
      if (c) this.send(c, JSON.stringify({ t: "rpc", m: m.m }));
    } else if (m.t === "ntf") {
      this.broadcast({ t: "rpc", m: m.m });
    } else if (m.t === "push") {
      return this.pushFromPrinter(ws, m);
    } else if (m.t === "moonraker") {
      a.moonraker = !!m.up;
      ws.serializeAttachment(a);
      this.broadcast({ t: "moonraker", up: a.moonraker });
    }
  }

  fromClient(ws, a, msg) {
    if (typeof msg !== "string" || msg.length > MAX_CLIENT_MSG) return;
    let m;
    try { m = JSON.parse(msg); } catch { return; }
    if (m.t === "rpc" && m.m && typeof m.m === "object") {
      const p = this.printer();
      if (!p) {
        if (m.m.id != null) {
          this.send(ws, JSON.stringify({ t: "rpc", m: { jsonrpc: "2.0", id: m.m.id, error: { code: -32000, message: "Printer is offline" } } }));
        }
        return;
      }
      this.send(p, JSON.stringify({ t: "req", c: a.id, m: m.m }));
    } else if (m.t === "file" && typeof m.path === "string" && m.path.length < 1024) {
      const p = this.printer();
      if (p) this.send(p, JSON.stringify({ t: "file", c: a.id, id: m.id, path: m.path }));
    } else if (m.t === "push") {
      return this.pushFromClient(ws, m);
    } else if (m.t === "cam") {
      a.cam = !!m.on;
      ws.serializeAttachment(a);
      this.updatePrinter();
    }
  }

  async webSocketClose(ws, code, reason) {
    this.gone(ws);
    try { ws.close(code, reason); } catch {}
  }

  async webSocketError(ws) {
    this.gone(ws);
  }

  gone(ws) {
    const a = ws.deserializeAttachment() || {};
    if (a.role === "printer") {
      if (!this.printer(ws)) this.broadcast({ t: "printer", online: false }, ws);
    } else if (a.role === "client") {
      this.updatePrinter(ws);
    }
  }
}
