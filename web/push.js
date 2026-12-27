"use strict";

// =====================================================================
//  Melding op je telefoon als een print klaar is
// =====================================================================

const push = { key: null, wait: new Map() };
const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const isIos = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

function askRelay(op, extra = {}) {
  return new Promise((resolve, reject) => {
    if (!sendRaw({ t: "push", op, ...extra })) return reject(new Error("Geen verbinding met de relay"));
    const timer = setTimeout(() => { push.wait.delete(op); reject(new Error("De relay antwoordt niet")); }, 12000);
    push.wait.set(op, { resolve, reject, timer });
  });
}
function onPushMessage(m) {
  const w = push.wait.get(m.op);
  if (!w) return;
  push.wait.delete(m.op);
  clearTimeout(w.timer);
  if (m.error) w.reject(new Error(m.error)); else w.resolve(m);
}

const keyBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
const sameKey = (buf, key) => { const a = new Uint8Array(buf || 0), b = keyBytes(key); return a.length === b.length && a.every((x, i) => x === b[i]); };

function showPush(busyText) {
  const t = $("#push-toggle"), info = $("#push-info");
  const denied = pushSupported() && Notification.permission === "denied";
  const on = pushSupported() && Notification.permission === "granted" && store.get("ke.push") === "1";
  t.setAttribute("aria-checked", String(on));
  t.disabled = !pushSupported() || denied || !!busyText;
  $("#push-test").hidden = !on || !!busyText;
  info.textContent = busyText || (!pushSupported()
    ? isIos ? "Open de app vanaf je beginscherm: kies in Safari Delen en dan Zet op beginscherm. Daarna kun je meldingen aanzetten."
      : "Deze browser kan geen meldingen ontvangen."
    : denied ? "Meldingen staan uit voor deze app. Zet ze aan bij Instellingen, Berichtgeving, KE Printer."
      : on ? "Je krijgt ook bericht als een print mislukt." : "Ook als een print mislukt. De app hoeft niet open te staan.");
}

async function subscribePush() {
  const reg = await navigator.serviceWorker.ready;
  if (!push.key) push.key = (await askRelay("key")).key;
  let sub = await reg.pushManager.getSubscription();
  if (sub && !sameKey(sub.options.applicationServerKey, push.key)) { await sub.unsubscribe(); sub = null; }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(push.key) });
  await askRelay("add", { sub: sub.toJSON() });
  return sub;
}

// Bij elke start opnieuw aanmelden: een abonnement kan verlopen of vernieuwd zijn.
async function pushSync() {
  showPush();
  if (!pushSupported() || Notification.permission !== "granted" || store.get("ke.push") !== "1") return;
  try { await subscribePush(); } catch (e) { console.warn("push", e); }
}

async function pushOff() {
  if (!pushSupported() || store.get("ke.push") !== "1") return;
  store.set("ke.push", null);
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = reg && await reg.pushManager.getSubscription();
  if (!sub) return;
  await askRelay("remove", { endpoint: sub.endpoint }).catch(() => {});
  await sub.unsubscribe();
}

function bindPush() {
  $("#push-toggle").onclick = async () => {
    if ($("#push-toggle").getAttribute("aria-checked") === "true") {
      showPush("Uitzetten…");
      await pushOff().catch(() => {});
      return showPush();
    }
    // iOS vraagt alleen toestemming als dit direct uit de tik komt.
    const answer = await Notification.requestPermission();
    if (answer !== "granted") return showPush();
    showPush("Aanzetten…");
    try {
      await subscribePush();
      store.set("ke.push", "1");
      toast("Meldingen staan aan");
    } catch (e) {
      toast("Aanzetten lukte niet: " + e.message, true);
    }
    showPush();
  };
  $("#push-test").onclick = async (ev) => {
    try {
      const reg = await navigator.serviceWorker.ready, sub = await reg.pushManager.getSubscription();
      if (!sub) throw new Error("zet meldingen opnieuw aan");
      await busy(ev.currentTarget, askRelay("test", { endpoint: sub.endpoint }));
      toast("Testmelding verstuurd");
    } catch (e) { toast("Versturen lukte niet: " + e.message, true); }
  };
  showPush();
}
