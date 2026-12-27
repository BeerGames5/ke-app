// Test de meldingen van begin tot eind, met een nagebootste pushdienst die het
// bericht echt ontcijfert. Vereist een lokale relay:
//   cd relay; npx wrangler dev --port 8787 --var PUSH_TEST_HOST:localhost:9099
//   node tools/test-push.mjs
import http from "node:http";
import { readFileSync } from "node:fs";
import { webcrypto as wc, createECDH, createHmac, createDecipheriv, randomBytes } from "node:crypto";
import WebSocket from "ws";

const RELAY = "http://localhost:8787", vars = Object.fromEntries(readFileSync(new URL("../relay/.dev.vars", import.meta.url), "utf8").split(/\r?\n/).filter(Boolean).map((l) => { const i = l.indexOf("="); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^"|"$/g, "")]; }));
const u = (b) => Buffer.from(b).toString("base64url"), d = (s) => Buffer.from(s, "base64url");
let bad = 0;
const check = (what, ok, extra = "") => { console.log(ok ? "ok   " : "FOUT ", what, ok ? "" : extra); if (!ok) bad++; };
const hk = (salt, ikm, info, n) => createHmac("sha256", createHmac("sha256", salt).update(ikm).digest()).update(Buffer.concat([info, Buffer.from([1])])).digest().subarray(0, n);

const ua = createECDH("prime256v1"); ua.generateKeys();
const auth = randomBytes(16), got = [];
let answer = 201, vapidKey;
const server = http.createServer((q, s) => {
  const b = []; q.on("data", (x) => b.push(x)); q.on("end", async () => {
    const body = Buffer.concat(b), n = body[20], pub = body.subarray(21, 21 + n), salt = body.subarray(0, 16);
    const ikm = hk(auth, ua.computeSecret(pub), Buffer.concat([Buffer.from("WebPush: info\0"), ua.getPublicKey(), pub]), 32);
    const c = createDecipheriv("aes-128-gcm", hk(salt, ikm, Buffer.from("Content-Encoding: aes128gcm\0"), 16), hk(salt, ikm, Buffer.from("Content-Encoding: nonce\0"), 12));
    const data = body.subarray(21 + n); c.setAuthTag(data.subarray(-16));
    const plain = Buffer.concat([c.update(data.subarray(0, -16)), c.final()]);
    const [, jwt, k] = q.headers.authorization.match(/^vapid t=([^,]+), k=(.+)$/), [h, p, sig] = jwt.split(".");
    const key = await wc.subtle.importKey("raw", d(k), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const good = await wc.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, d(sig), Buffer.from(h + "." + p));
    got.push({ msg: JSON.parse(plain.subarray(0, -1)), last: plain.at(-1), good: good && k === vapidKey, claims: JSON.parse(d(p)), ttl: q.headers.ttl });
    s.writeHead(answer); s.end();
  });
}).listen(9099);
const wait = (f, ms = 8000) => new Promise((r) => { const t = Date.now(), i = setInterval(() => { const v = f(); if (v || Date.now() - t > ms) { clearInterval(i); r(v); } }, 40); });

const origin = { Origin: "http://localhost:8080" };
const login = await fetch(RELAY + "/api/login", { method: "POST", headers: { ...origin, "Content-Type": "application/json" }, body: JSON.stringify({ password: vars.APP_PASSWORD }) });
const { token } = await login.json();
check("inloggen", !!token);
const inbox = [], app = new WebSocket(RELAY.replace("http", "ws") + "/ws/client", ["ke-v1", "tok." + token], { headers: origin });
app.on("message", (m) => inbox.push(JSON.parse(m))); await new Promise((r) => app.on("open", r));
const ask = async (op, x = {}) => { inbox.length = 0; app.send(JSON.stringify({ t: "push", op, ...x })); return await wait(() => inbox.find((m) => m.t === "push" && m.op === op)); };

vapidKey = (await ask("key")).key;
check("relay maakt een sleutel", d(vapidKey).length === 65);
check("sleutel blijft hetzelfde", (await ask("key")).key === vapidKey);
const sub = { endpoint: "http://localhost:9099/telefoon", keys: { p256dh: u(ua.getPublicKey()), auth: u(auth) } };
check("vreemd adres geweigerd", !!(await ask("add", { sub: { ...sub, endpoint: "https://example.com/x" } })).error);
check("intern adres geweigerd", !!(await ask("add", { sub: { ...sub, endpoint: "https://127.0.0.1/x" } })).error);
check("toestel aangemeld", (await ask("add", { sub })).ok);
check("testmelding", (await ask("test", { endpoint: sub.endpoint })).ok);
check("ontcijferd en ondertekend", got[0]?.msg.title === "Het werkt" && got[0].good && got[0].last === 2 && got[0].claims.aud === "http://localhost:9099" && got[0].claims.exp < Date.now() / 1000 + 86400, JSON.stringify(got[0]));

if (process.argv.includes("--met-brug")) {         // de echte brug hangt al aan de relay; print via nep-Moonraker
  got.length = 0; inbox.length = 0;
  app.send(JSON.stringify({ t: "rpc", m: { jsonrpc: "2.0", id: 1, method: "printer.print.start", params: { filename: "CE3V3KE_30 mm cube.gcode" } } }));
  check("print klaar geeft een melding", !!(await wait(() => got.length, 40000)));
  console.log("      ", JSON.stringify(got[0]?.msg));
  await new Promise((r) => setTimeout(r, 28000));
  check("maar één keer", got.length === 1, String(got.length));
} else {
  const p = new WebSocket(RELAY.replace("http", "ws") + "/ws/printer", { headers: { Authorization: "Bearer " + vars.PRINTER_KEY } }), pi = [];
  p.on("message", (m) => pi.push(JSON.parse(m))); await new Promise((r) => p.on("open", r));
  const id = "job-" + Date.now(); got.length = 0;
  for (let i = 0; i < 2; i++) p.send(JSON.stringify({ t: "push", id, title: "Print is klaar", body: "Bootje, in 1u 19m." }));
  check("relay bevestigt aan de printer", !!(await wait(() => pi.filter((m) => m.t === "pushed" && m.id === id).length === 2)));
  check("dubbele melding wordt één keer bezorgd", got.length === 1 && got[0].msg.body === "Bootje, in 1u 19m.", String(got.length));
  answer = 410; await ask("test", { endpoint: sub.endpoint }); answer = 201;
  check("vervallen toestel wordt verwijderd", !!(await ask("test", { endpoint: sub.endpoint })).error);
  await ask("add", { sub }); await ask("remove", { endpoint: sub.endpoint });
  check("afmelden werkt", !!(await ask("test", { endpoint: sub.endpoint })).error);
  p.close();
}
app.close(); server.close();
console.log(bad ? bad + " fout" : "alles goed");
process.exit(bad ? 1 : 0);
