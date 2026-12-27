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
| `bridge/` | Programma's voor de printer: `ke_bridge.py` (verbinding), `ke_model.py` (3D-model van gcode) en `ke_screen.py` (extra schermen op het display). |
| `tools/`  | Testhulpjes: nep-Moonraker, lokale webserver, icoongenerator.            |

## Lokaal testen

```powershell
cd relay; npx wrangler dev --ip 0.0.0.0 --port 8787     # relay (geheimen in relay/.dev.vars)
node tools/fake-moonraker.mjs                            # nep-printer op :7125, snapshot op :8090
node tools/serve-web.mjs                                 # app op http://localhost:8080
```

Met `GCODES=<map>` speelt de nep-printer echte gcode-bestanden af, zodat het live 3D-model meeloopt.

## Live 3D-model

`ke_model.py` zet gcode op de printer om naar een klein bestand (`.kem`, meestal 100 tot 600 kB) met alle
lijnen en hun plek in het gcode-bestand. Klipper meldt via `virtual_sdcard.file_position` waar hij is, dus de
app en het printerscherm tekenen precies wat er al ligt. Modellen staan in `/usr/data/ke-bridge/modellen`.

## Extra schermen op de printer

`ke_screen.py` verandert niets aan de software van Creality. Het tekent op de tweede pagina van het
schermgeheugen, die Creality niet gebruikt, en schakelt daarnaartoe om.

- Tijdens een print verschijnt het live model na een minuut zonder aanraking.
- Houd het Creality-logo linksboven even vast om het zelf te openen. **Terug** brengt je terug.
- Uitzetten: `/etc/init.d/S99ke_screen stop`. Blijvend: verwijder `/etc/init.d/S99ke_screen`.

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
2. Sleutel in `bridge/printer_key.txt` zetten.
3. `bash tools/install-bridge.sh` (Git Bash). Dit kopieert alles, schrijft `config.json` en start beide diensten.
