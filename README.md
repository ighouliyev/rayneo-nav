# rayneo-nav

**Turn-by-turn navigation with speed-camera warnings for RayNeo iO smart glasses.**
Built for driving in Baku: Waze has no API, so I wrote my own. It's a small
self-hosted backend plus an rApp for the glasses.

![Every speed camera in the Baku area on the coverage map](docs/camera-map.jpg)
*The server's coverage map: 757 cameras from OpenStreetMap plus my own marks.*

## What the glasses show

- **The next maneuver** and the distance to it, plus a mini map of the roads around
  you, drawn from vector road data (not map tiles).
- **Speed cameras by kind:** fixed speed, red light, bus lane, and police. Police
  marks are temporary and disappear after 2 h.
- **Average-speed sections:** once you pass the "start" mark, the glasses show your
  running average for the section.
- **Turn lanes** before an intersection, Waze-style, where OSM maps `turn:lanes`.
- **Bus lanes** on the street you're driving along, in your direction of travel.
- **Speed limit and street name** of the nearest road.

Marking a new camera is one voice command. Speech recognition runs on the phone
through the RayNeo SDK (Russian); if it isn't available, the app falls back to a
plain tap.

**Works without internet.** The phone keeps the camera list in storage, and the
build bakes a copy into the app, so warnings work before the first server contact.
Marks made offline are queued and sent once you're back online.

## Architecture

```
RayNeo iO ◄── RayNeo AI app on the phone (rApp, TypeScript) ──HTTPS──► server/app.py ──► OSRM
 (display)     GPS, voice, storage, sounds                      (stdlib Python)          (routing)
                                                                     │
                                          OSM extract ─ prep.py ─► roads.db, cameras.json
```

- **`server/app.py`** uses only the Python standard library and runs in a plain
  `python:alpine` container. It provides routes with lane hints and on-route cameras,
  roads around a point for the mini map, Nominatim place search, camera marks, saved
  places, and a Leaflet coverage map. Map tiles are proxied and disk-cached, because
  OpenStreetMap blocks direct fetches from browsers. A bearer token protects
  everything except `/health`.
- **`server/prep.py`** builds the road database and the camera list from a Geofabrik
  OSM extract with pyosmium.
- **`app/`** is the rApp, written against RayNeo Park (the official SDK, Dec 2026).
  It has two scenes: a phone scene (search, saved places, marks) and a glasses scene.
  The routing and warning engine is plain TypeScript.
- **`app/test/`** drives the engine under Node with a stubbed SDK against a real
  server. Before any mark is made it cuts the network, so tests can never write
  into real data.
- **`app/tools/sounds.py`** generates the warning sounds.

## Run your own

```sh
# 1. routing data (any Geofabrik region works; the place search is limited to Azerbaijan in app.py)
mkdir -p ~/nav/osrm && cd ~/nav/osrm
curl -LO https://download.geofabrik.de/asia/azerbaijan-latest.osm.pbf
img=ghcr.io/project-osrm/osrm-backend:latest
docker run --rm -v $PWD:/data $img osrm-extract -p /opt/car.lua /data/azerbaijan-latest.osm.pbf
docker run --rm -v $PWD:/data $img osrm-partition /data/azerbaijan-latest.osrm
docker run --rm -v $PWD:/data $img osrm-customize /data/azerbaijan-latest.osrm
python server/prep.py ~/nav/osrm/azerbaijan-latest.osm.pbf ~/nav/data     # pip install osmium

# 2. containers
openssl rand -hex 32 > ~/nav/token && chmod 600 ~/nav/token
docker network create nav
docker run -d --name nav-osrm --network nav --restart unless-stopped \
  -v ~/nav/osrm:/data:ro ghcr.io/project-osrm/osrm-backend:latest \
  osrm-routed --algorithm mld /data/azerbaijan-latest.osrm
docker run -d --name nav-api --network nav --restart unless-stopped -p 127.0.0.1:8080:8080 \
  -v $PWD/server:/app:ro -v ~/nav/data:/data:ro -v ~/nav/state:/state \
  -v ~/nav/token:/run/nav-token:ro python:3.13-alpine python -u /app/app.py

# 3. the app: set your host in app/src/api.ts and app/manifest.json, then
NAV_HOST=nav.example.com ./app/sync.sh build
```

Publish the API over HTTPS (I use a Cloudflare Tunnel). The token gets baked into a
gitignored `src/secret.ts` at build time.

## Status

This is a personal project, used on my own commute. The camera data is only as good as
OpenStreetMap plus my own marks. Treat the warnings as a hint, and watch the road and
the speed limit yourself.

## License

MIT
