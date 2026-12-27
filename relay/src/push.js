// Web Push zonder extra pakketten: VAPID (RFC 8292) en versleuteling van het
// bericht (RFC 8291, aes128gcm) met de ingebouwde WebCrypto. Alleen de telefoon
// kan de melding lezen; Apple en Google zien alleen dat er iets binnenkomt.

const enc = new TextEncoder();
const EC = { name: "ECDH", namedCurve: "P-256" };
const DSA = { name: "ECDSA", namedCurve: "P-256" };

// Alleen echte pushdiensten, zodat de relay niet naar willekeurige adressen belt.
const HOSTS = [/^web\.push\.apple\.com$/, /^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/];

export function b64(bytes) {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function unb64(s) {
  s = String(s).replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
function join(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

// De relay maakt eenmalig een eigen sleutelpaar. Dat blijft in zijn opslag.
export async function newVapid() {
  const pair = await crypto.subtle.generateKey(DSA, true, ["sign", "verify"]);
  return { pub: b64(await crypto.subtle.exportKey("raw", pair.publicKey)), jwk: await crypto.subtle.exportKey("jwk", pair.privateKey) };
}

export function checkSub(sub, testHost) {
  let u;
  try { u = new URL(sub.endpoint); } catch { return null; }
  const test = !!testHost && u.host === testHost;
  if (!test && (u.protocol !== "https:" || u.port || !HOSTS.some((h) => h.test(u.hostname)))) return null;
  if (sub.endpoint.length > 1000) return null;
  try {
    const p256dh = unb64(sub.keys.p256dh), auth = unb64(sub.keys.auth);
    if (p256dh.length !== 65 || p256dh[0] !== 4 || auth.length !== 16) return null;
  } catch { return null; }
  return { endpoint: sub.endpoint, p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth) };
}

async function hkdf(salt, ikm, info, len) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, len * 8));
}

async function encrypt(sub, text) {
  const ua = unb64(sub.p256dh), auth = unb64(sub.auth);
  const mine = await crypto.subtle.generateKey(EC, true, ["deriveBits"]);
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", mine.publicKey));
  const theirs = await crypto.subtle.importKey("raw", ua, EC, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: theirs }, mine.privateKey, 256));
  const ikm = await hkdf(auth, shared, join(enc.encode("WebPush: info\0"), ua, pub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, join(enc.encode(text), new Uint8Array([2]))));
  return join(salt, new Uint8Array([0, 0, 16, 0, pub.length]), pub, body);
}

async function vapidHeader(vapid, endpoint, contact) {
  const part = (o) => b64(enc.encode(JSON.stringify(o)));
  const data = part({ typ: "JWT", alg: "ES256" }) + "." + part({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: contact });
  const key = await crypto.subtle.importKey("jwk", vapid.jwk, DSA, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(data));
  return `vapid t=${data}.${b64(sig)}, k=${vapid.pub}`;
}

// Geeft { ok, gone, status }. gone = dit toestel wil geen meldingen meer.
export async function sendPush(vapid, sub, msg, contact) {
  let status = 0;
  for (let i = 0; i < 3; i++) {
    if (i) await new Promise((r) => setTimeout(r, i * 1500));
    try {
      const res = await fetch(sub.endpoint, {
        method: "POST", redirect: "manual",
        headers: { Authorization: await vapidHeader(vapid, sub.endpoint, contact), "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "43200", Urgency: "high" },
        body: await encrypt(sub, JSON.stringify(msg)),
      });
      status = res.status;
      await res.body?.cancel();
      if (res.ok) return { ok: true, gone: false, status };
      if (status === 404 || status === 410) return { ok: false, gone: true, status };
      if (status < 500 && status !== 429) break;
    } catch { status = 0; }
  }
  return { ok: false, gone: false, status };
}
