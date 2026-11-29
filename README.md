# KE Printer

Eigen webapp om een Creality Ender 3 V3 KE overal vandaan te bedienen, ook via 4G.

```
iPhone-webapp (GitHub Pages)  ──https/wss──►  ke-relay (Cloudflare Worker)  ◄──wss──  ke-bridge (printer)  ──►  Moonraker / Klipper
```

De printer belt zelf naar buiten, dus thuis hoeft er niets open te staan.

| Map       | Wat                                                                      |
|-----------|--------------------------------------------------------------------------|
| `web/`    | De app (PWA, geen build-stap). Komt op GitHub Pages.                     |
| `relay/`  | Cloudflare Worker + Durable Object: login en doorgeefluik.               |
| `bridge/` | `ke_bridge.py` voor de printer (alleen standaard-Python 3.8).            |
| `tools/`  | Testhulpjes: nep-Moonraker, lokale webserver, icoongenerator.            |

## Lokaal testen

```powershell
cd relay; npx wrangler dev --ip 0.0.0.0 --port 8787     # relay (geheimen in relay/.dev.vars)
node tools/fake-moonraker.mjs                            # nep-printer op :7125, snapshot op :8090
node tools/serve-web.mjs                                 # app op http://localhost:8080
```

## Geheimen van de relay

```powershell
cd relay
npx wrangler secret put APP_PASSWORD    # wachtwoord voor de app
npx wrangler secret put TOKEN_SECRET    # lange willekeurige string
npx wrangler secret put PRINTER_KEY     # lange willekeurige string, ook in bridge/config.json
npx wrangler deploy
```

## Op de printer

1. Moonraker installeren (Creality Helper Script).
2. `bridge/ke_bridge.py` naar `/usr/data/ke-bridge/` kopiëren, `config.json` invullen (zie `config.example.json`).
3. `bridge/S99ke_bridge` naar `/etc/init.d/` kopiëren en starten met `/etc/init.d/S99ke_bridge start`.
