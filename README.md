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
| `bridge/` | Programma's voor de printer: `ke_bridge.py` (verbinding), `ke_model.py` (3D-model van gcode), `ke_screen.py` (eigen startscherm op het display) en `ke_theme.py` (kleuren). |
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

## Startscherm op de printer

`ke_screen.py` verandert niets aan de software van Creality. Het tekent op de tweede pagina van het
schermgeheugen, die Creality niet gebruikt, en schakelt daarnaartoe om.

- Verschijnt na het opstarten, en 45 seconden nadat je Creality's beginscherm voor het laatst aanraakte.
- Of meteen: houd het Creality-logo linksboven even vast. **Creality-menu** brengt je terug.
- Komt Creality zelf met een melding, dan schakelt het vanzelf terug.
- Uitzetten: `/etc/init.d/S99ke_screen stop`. Blijvend: verwijder `/etc/init.d/S99ke_screen`.

App en printerscherm kleuren mee met de filamentkleur die je kiest (Moonraker-database, `ke_app/kleur`).

## Meldingen

Moonraker meldt een afgelopen print aan `ke_bridge.py`, die het doorgeeft aan de relay. De relay versleutelt
het bericht en stuurt het via Web Push naar je toestel. Het sleutelpaar daarvoor maakt de relay zelf, eenmalig.
Aanzetten kan in de app bij Instellingen; op een iPhone moet de app op het beginscherm staan.

Testen: `node tools/test-push.mjs` (uitleg bovenin het bestand).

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
