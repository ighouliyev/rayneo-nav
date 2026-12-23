"""Navigation backend for the owner's RayNeo iO glasses app.

Stdlib only, so it runs in a plain python:alpine container. Endpoints (all need
the token, as "Authorization: Bearer <token>" or "?k=<token>" for the map page):

  GET  /api/route?from=lat,lon&to=lat,lon[&bearing=deg]
       OSRM driving route: geometry, steps with maneuvers, lane hints, and the
       cameras that lie on the route.
  GET  /api/around?lat=..&lon=..[&r=metres][&heading=deg]
       Roads around a point for the glasses mini map (local x/y in metres),
       the speed limit, name and bus lane of the nearest road, and nearby cameras.
  GET  /api/search?q=text[&near=lat,lon]
       Place search through Nominatim, limited to Azerbaijan, cached.
  GET  /api/cameras[?compact=1] all cameras (OSM + the owner's own marks); compact is
                               the list the phone keeps for warnings without internet
  POST /api/cameras            {"lat", "lon", "kind"?, "maxspeed"?, "heading"?} adds a mark
  DELETE /api/cameras/<id>     removes one of the owner's marks
  GET  /api/places, PUT /api/places   saved places (home, office, ...)
  GET  /map?k=token            Leaflet page with every camera, to check coverage
  GET  /health                 no token; "ok"
"""
import hmac
import json
import math
import os
import sqlite3
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

DATA = os.environ.get("NAV_DATA", "/data")
STATE = os.environ.get("NAV_STATE", "/state")
OSRM = os.environ.get("NAV_OSRM", "http://nav-osrm:5000")
TOKEN = open(os.environ.get("NAV_TOKEN_FILE", "/run/nav-token")).read().strip()
# Base-map tiles are proxied (and disk-cached) through this server: OpenStreetMap's
# own servers return a "blocked" tile to apps that fetch directly from a browser,
# so we fetch them here with a proper identifying User-Agent instead.
TILE_DIR = os.environ.get("NAV_TILE_DIR", "/state/tiles")
TILE_UA = os.environ.get("NAV_TILE_UA", "rayneo-nav/0.1 (personal navigation preview)")
UA = os.environ.get("NAV_UA", "rayneo-nav/0.1 (personal navigation, low volume)")

EARTH = 6371000.0
CAMERA_ON_ROUTE_M = 35      # a camera this close to the route line counts as on it
CAMERA_AHEAD_M = 1500       # /around reports cameras within this distance
POLICE_TTL_S = 2 * 3600     # a police mark disappears after this long
SECTION_MAX_M = 50000       # an average-speed section end pairs with a start this close

# What a mark can be. "avg_start"/"avg_end" bound an average-speed section.
KINDS = ("speed", "redlight", "bus", "police", "avg_start", "avg_end")
KIND_CODE = {"speed": "s", "redlight": "r", "bus": "b", "police": "p", "avg_start": "a", "avg_end": "e"}


# ---------------------------------------------------------------- geometry

def to_xy(lat, lon, lat0, lon0):
    """Local equirectangular projection in metres; fine for a few kilometres."""
    x = math.radians(lon - lon0) * EARTH * math.cos(math.radians(lat0))
    y = math.radians(lat - lat0) * EARTH
    return x, y


def dist(lat1, lon1, lat2, lon2):
    x, y = to_xy(lat2, lon2, lat1, lon1)
    return math.hypot(x, y)


def bearing(lat1, lon1, lat2, lon2):
    x, y = to_xy(lat2, lon2, lat1, lon1)
    return (math.degrees(math.atan2(x, y)) + 360) % 360


def point_segment(px, py, ax, ay, bx, by):
    """Distance from P to segment AB and the fraction t along AB."""
    dx, dy = bx - ax, by - ay
    seg = dx * dx + dy * dy
    t = 0.0 if seg == 0 else max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / seg))
    return math.hypot(px - ax - t * dx, py - ay - t * dy), t


DIRECTIONS = {"n": 0, "north": 0, "ne": 45, "e": 90, "east": 90, "se": 135, "s": 180,
              "south": 180, "sw": 225, "w": 270, "west": 270, "nw": 315}


def camera_heading(cam):
    """Compass direction the camera faces traffic from, or None if unknown."""
    d = cam.get("heading")
    if d is None:
        d = cam.get("direction")
    if d is None or d in ("forward", "backward", "both"):
        return None
    if isinstance(d, (int, float)):
        return float(d) % 360
    d = str(d).strip().lower()
    if d in DIRECTIONS:
        return DIRECTIONS[d]
    try:
        return float(d.split(";")[0]) % 360
    except ValueError:
        return None


# ---------------------------------------------------------------- data

class Store:
    def __init__(self):
        self.lock = threading.Lock()
        os.makedirs(STATE, exist_ok=True)
        with open(f"{DATA}/cameras.json") as f:
            self.osm_cameras = json.load(f)
        self.mine_path = f"{STATE}/my_cameras.json"
        self.places_path = f"{STATE}/places.json"
        self.mine = self._load(self.mine_path, [])
        self.places = self._load(self.places_path, [])
        self.local = threading.local()
        self.search_cache = {}
        self.last_search = 0.0

    @staticmethod
    def _load(path, default):
        try:
            with open(path) as f:
                return json.load(f)
        except FileNotFoundError:
            return default

    @staticmethod
    def _save(path, value):
        tmp = path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(value, f, ensure_ascii=False, indent=1)
        os.replace(tmp, path)

    def roads_db(self):
        db = getattr(self.local, "db", None)
        if db is None:
            db = sqlite3.connect(f"file:{DATA}/roads.db?mode=ro", uri=True)
            self.local.db = db
        return db

    def cameras(self):
        now = time.time()
        with self.lock:
            mine = [c for c in self.mine if not c.get("expires") or c["expires"] > now]
        return self.osm_cameras + mine

    def add_camera(self, lat, lon, maxspeed=None, heading=None, kind="speed"):
        now = time.time()
        cam = {"id": f"me-{int(now * 1000)}", "lat": round(lat, 6),
               "lon": round(lon, 6), "maxspeed": maxspeed, "heading": heading,
               "kind": kind, "source": "me", "added": time.strftime("%Y-%m-%d %H:%M")}
        if kind == "police":
            cam["expires"] = int(now + POLICE_TTL_S)
        with self.lock:
            # Drop police marks that have run out, so the file does not grow forever.
            self.mine = [c for c in self.mine if not c.get("expires") or c["expires"] > now]
            if kind == "avg_end":
                # Close the latest open section; its limit carries over if none was said.
                for start in reversed(self.mine):
                    if (start.get("kind") == "avg_start" and not start.get("section")
                            and dist(start["lat"], start["lon"], lat, lon) <= SECTION_MAX_M):
                        start["section"] = cam["section"] = start["id"]
                        if cam["maxspeed"] is None:
                            cam["maxspeed"] = start.get("maxspeed")
                        elif start.get("maxspeed") is None:
                            start["maxspeed"] = cam["maxspeed"]
                        break
            self.mine.append(cam)
            self._save(self.mine_path, self.mine)
        return cam

    def compact_cameras(self):
        """[lat, lon, limit or 0, facing or -1, kind code, section number or 0, expires or 0]"""
        sections = {}
        out = []
        for c in self.cameras():
            sec = c.get("section")
            num = sections.setdefault(sec, len(sections) + 1) if sec else 0
            facing = camera_heading(c)
            out.append([c["lat"], c["lon"], c.get("maxspeed") or 0,
                        -1 if facing is None else round(facing),
                        KIND_CODE.get(c.get("kind") or "speed", "s"), num, c.get("expires") or 0])
        return {"time": int(time.time()), "cameras": out}

    def delete_camera(self, cam_id):
        with self.lock:
            before = len(self.mine)
            self.mine = [c for c in self.mine if c["id"] != cam_id]
            self._save(self.mine_path, self.mine)
            return len(self.mine) != before

    def set_places(self, places):
        with self.lock:
            self.places = places
            self._save(self.places_path, places)

    def roads_near(self, lat, lon, radius):
        dlat = radius / 111320.0
        dlon = radius / (111320.0 * math.cos(math.radians(lat)))
        rows = self.roads_db().execute(
            """SELECT r.cls, r.maxspeed, r.name, r.bus, r.geom FROM road_box b JOIN road r ON r.id = b.id
               WHERE b.max_lat >= ? AND b.min_lat <= ? AND b.max_lon >= ? AND b.min_lon <= ?""",
            (lat - dlat, lat + dlat, lon - dlon, lon + dlon)).fetchall()
        return [(cls, speed, name, bus or 0, json.loads(geom)) for cls, speed, name, bus, geom in rows]


STORE = None


# ---------------------------------------------------------------- features

def osrm_route(src, dst, heading=None):
    coords = f"{src[1]},{src[0]};{dst[1]},{dst[0]}"
    params = {"overview": "full", "geometries": "geojson", "steps": "true",
              "annotations": "distance,duration,speed", "alternatives": "false"}
    if heading is not None:
        params["bearings"] = f"{int(heading) % 360},45;"
        params["radiuses"] = "50;unlimited"
    url = f"{OSRM}/route/v1/driving/{coords}?{urllib.parse.urlencode(params)}"
    with urllib.request.urlopen(url, timeout=15) as r:
        data = json.load(r)
    if data.get("code") != "Ok" or not data.get("routes"):
        raise ValueError(data.get("message") or data.get("code") or "no route")
    return data["routes"][0]


def simplify(line, tolerance):
    """Douglas-Peucker on [lat, lon] points, tolerance in metres."""
    if len(line) < 3:
        return line
    lat0, lon0 = line[0]
    xy = [to_xy(p[0], p[1], lat0, lon0) for p in line]
    keep = [False] * len(line)
    keep[0] = keep[-1] = True
    stack = [(0, len(line) - 1)]
    while stack:
        a, b = stack.pop()
        worst, idx = 0.0, None
        for i in range(a + 1, b):
            d, _ = point_segment(xy[i][0], xy[i][1], xy[a][0], xy[a][1], xy[b][0], xy[b][1])
            if d > worst:
                worst, idx = d, i
        if idx is not None and worst > tolerance:
            keep[idx] = True
            stack += [(a, idx), (idx, b)]
    return [p for p, k in zip(line, keep) if k]


# The app's HTTP client refuses bodies over 128 KiB, so long routes are thinned.
MAX_LINE_POINTS = 2500


def route(src, dst, heading=None):
    rt = osrm_route(src, dst, heading)
    line = [[p[1], p[0]] for p in rt["geometry"]["coordinates"]]   # [lat, lon]
    # cumulative distance along the line, for "camera in N metres"
    cum = [0.0]
    for a, b in zip(line, line[1:]):
        cum.append(cum[-1] + dist(a[0], a[1], b[0], b[1]))
    steps, lanes = [], []
    for leg in rt["legs"]:
        for s in leg["steps"]:
            for x in s.get("intersections") or []:
                ls = x.get("lanes")
                # Every intersection with mapped turn lanes: which lane goes where, and
                # which of them suit the route ("valid").
                if ls:
                    lanes.append({"lat": x["location"][1], "lon": x["location"][0],
                                  "lanes": [[lane["indications"], lane["valid"]] for lane in ls]})
            m = s["maneuver"]
            steps.append({
                "type": m["type"], "modifier": m.get("modifier"),
                "exit": m.get("exit"), "lat": m["location"][1], "lon": m["location"][0],
                "bearing_after": m.get("bearing_after"), "name": s.get("name") or "",
                "ref": s.get("ref") or "", "distance": round(s["distance"]),
                "duration": round(s["duration"]),
            })
    cams = cameras_on_line(line, cum)
    tolerance = 2.0
    thin = simplify(line, tolerance)
    while len(thin) > MAX_LINE_POINTS:
        tolerance *= 2
        thin = simplify(line, tolerance)
    return {"distance": round(rt["distance"]), "duration": round(rt["duration"]),
            "line": [[round(a, 5), round(b, 5)] for a, b in thin],
            "steps": steps, "lanes": lanes, "cameras": [slim_camera(c) for c in cams]}


def slim_camera(cam):
    out = {k: cam[k] for k in ("id", "lat", "lon", "maxspeed", "at", "source", "section") if k in cam}
    out["kind"] = cam.get("kind") or "speed"
    return out


def cameras_on_line(line, cum):
    if not line:
        return []
    lats = [p[0] for p in line]
    lons = [p[1] for p in line]
    pad = 0.001
    box = (min(lats) - pad, max(lats) + pad, min(lons) - pad, max(lons) + pad)
    found = []
    for cam in STORE.cameras():
        if not (box[0] <= cam["lat"] <= box[1] and box[2] <= cam["lon"] <= box[3]):
            continue
        best = None
        for i in range(len(line) - 1):
            a, b = line[i], line[i + 1]
            ax, ay = to_xy(a[0], a[1], cam["lat"], cam["lon"])
            bx, by = to_xy(b[0], b[1], cam["lat"], cam["lon"])
            d, t = point_segment(0, 0, ax, ay, bx, by)
            if d <= CAMERA_ON_ROUTE_M and (best is None or d < best[0]):
                best = (d, i, t)
        if best is None:
            continue
        d, i, t = best
        travel = bearing(line[i][0], line[i][1], line[i + 1][0], line[i + 1][1])
        facing = camera_heading(cam)
        if facing is not None and abs((travel - facing + 180) % 360 - 180) > 60:
            continue   # the camera watches the other carriageway
        at = cum[i] + t * (cum[i + 1] - cum[i])
        found.append({**cam, "at": round(at), "off": round(d)})
    found.sort(key=lambda c: c["at"])
    # Mapped pairs (one node per carriageway, no direction) show up twice at the same
    # spot; keep one, preferring the entry that knows the limit.
    merged = []
    for cam in found:
        if (merged and cam["at"] - merged[-1]["at"] < 60
                and (cam.get("kind") or "speed") == (merged[-1].get("kind") or "speed")
                and not cam.get("section") and not merged[-1].get("section")):
            if merged[-1].get("maxspeed") is None and cam.get("maxspeed") is not None:
                merged[-1] = cam
            continue
        merged.append(cam)
    return merged


def around(lat, lon, radius, heading=None):
    roads, nearest = [], None
    for cls, speed, name, bus, pts in STORE.roads_near(lat, lon, radius):
        xy = [to_xy(p[0], p[1], lat, lon) for p in pts]
        for (ax, ay), (bx, by) in zip(xy, xy[1:]):
            d, t = point_segment(0, 0, ax, ay, bx, by)
            road_bearing = (math.degrees(math.atan2(bx - ax, by - ay)) + 360) % 360
            against = heading is not None and abs((heading - road_bearing + 180) % 360 - 180) > 90
            if heading is not None and d < 25:
                # Between parallel carriageways, prefer the one we drive along.
                d += 15 * abs(math.sin(math.radians(heading - road_bearing)))
            if nearest is None or d < nearest[0]:
                bus_here = bool(bus & (2 if against else 1)) if heading is not None else bool(bus)
                nearest = (d, cls, speed, name, road_bearing, bus_here)
        roads.append({"c": cls, "p": [[round(x), round(y)] for x, y in xy]})
    cams = []
    for cam in STORE.cameras():
        d = dist(lat, lon, cam["lat"], cam["lon"])
        if d > CAMERA_AHEAD_M:
            continue
        x, y = to_xy(cam["lat"], cam["lon"], lat, lon)
        cams.append({"id": cam["id"], "lat": cam["lat"], "lon": cam["lon"],
                     "maxspeed": cam.get("maxspeed"), "facing": camera_heading(cam),
                     "kind": cam.get("kind") or "speed",
                     "source": cam["source"], "dist": round(d), "x": round(x), "y": round(y),
                     "bearing": round(bearing(lat, lon, cam["lat"], cam["lon"]))})
    cams.sort(key=lambda c: c["dist"])
    road = None
    if nearest and nearest[0] < 40:
        road = {"maxspeed": nearest[2], "name": nearest[3], "class": nearest[1],
                "off": round(nearest[0]), "bus": nearest[5]}
    return {"roads": roads, "road": road, "cameras": cams}


def search(q, near=None):
    key = (q.strip().lower(), near)
    hit = STORE.search_cache.get(key)
    if hit and time.time() - hit[0] < 86400:
        return hit[1]
    # Nominatim's usage policy: at most one request per second.
    wait = 1.0 - (time.time() - STORE.last_search)
    if wait > 0:
        time.sleep(wait)
    STORE.last_search = time.time()
    params = {"q": q, "format": "jsonv2", "countrycodes": "az", "limit": "8",
              "accept-language": "az,ru,en", "addressdetails": "0"}
    if near:
        lat, lon = near
        params["viewbox"] = f"{lon - 0.3},{lat + 0.3},{lon + 0.3},{lat - 0.3}"
    req = urllib.request.Request(
        "https://nominatim.openstreetmap.org/search?" + urllib.parse.urlencode(params),
        headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=15) as r:
        rows = json.load(r)
    out = []
    for row in rows:
        lat, lon = float(row["lat"]), float(row["lon"])
        item = {"name": row.get("name") or row["display_name"].split(",")[0],
                "address": row["display_name"], "lat": lat, "lon": lon}
        if near:
            item["dist"] = round(dist(near[0], near[1], lat, lon))
        out.append(item)
    if near:
        out.sort(key=lambda i: i["dist"])
    STORE.search_cache[key] = (time.time(), out)
    return out


MAP_PAGE = """<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Камеры</title>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"
 integrity="sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=" crossorigin="">
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"
 integrity="sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=" crossorigin=""></script>
<style>html,body,#m{height:100%;margin:0}#i{position:absolute;z-index:999;top:8px;right:8px;
background:#fff;padding:6px 10px;border-radius:6px;font:14px sans-serif}</style></head>
<body><div id="m"></div><div id="i"></div><script>
const cams = __CAMS__;
const esc = s => String(s).replace(/[&<>"']/g, ch => '&#' + ch.charCodeAt(0) + ';');
const m = L.map('m').setView([40.4093, 49.8671], 12);
L.tileLayer('/tiles/{z}/{x}/{y}.png?k=__TOK__',
  {maxZoom: 19, attribution: '&copy; OpenStreetMap'}).addTo(m);
const KIND = {speed: 'камера скорости', redlight: 'камера на красный', bus: 'камера на автобусную полосу',
  police: 'полиция', avg_start: 'начало участка средней скорости', avg_end: 'конец участка средней скорости'};
const COLOR = {speed: '#d22', redlight: '#e80', bus: '#06c', police: '#808', avg_start: '#000', avg_end: '#000'};
const key = new URLSearchParams(location.search).get('k') || '';
let osm = 0, me = 0;
for (const c of cams) {
  const mine = c.source === 'me'; mine ? me++ : osm++;
  const kind = KIND[c.kind] ? c.kind : 'speed';
  const pop = document.createElement('div');
  pop.innerHTML = esc(KIND[kind]) + (mine ? ' (моя отметка' + (c.added ? ', ' + esc(c.added) : '') + ')' : ' (OSM)') +
    (c.maxspeed ? '<br>лимит ' + esc(c.maxspeed) : '') +
    (c.direction || c.heading != null ? '<br>направление ' + esc(c.direction ?? c.heading) : '') +
    (c.section ? '<br>участок ' + esc(c.section) : '') +
    '<br><a href="https://www.openstreetmap.org/?mlat=' + Number(c.lat) + '&mlon=' + Number(c.lon) +
    '#map=18/' + Number(c.lat) + '/' + Number(c.lon) + '" target=_blank rel=noreferrer>открыть в OSM</a>';
  const mk = L.circleMarker([c.lat, c.lon], {radius: 7, color: COLOR[kind], weight: mine ? 4 : 2,
    fillColor: mine ? '#0c8' : COLOR[kind], fillOpacity: .8}).addTo(m).bindPopup(pop);
  if (mine) {
    const b = document.createElement('button');
    b.textContent = 'удалить отметку';
    b.style.marginTop = '6px';
    b.onclick = async () => {
      const r = await fetch('/api/cameras/' + encodeURIComponent(c.id) + '?k=' + encodeURIComponent(key), {method: 'DELETE'});
      if (r.ok) { m.removeLayer(mk); me--; info(); } else alert('не удалилось: ' + r.status);
    };
    pop.appendChild(document.createElement('br'));
    pop.appendChild(b);
  }
}
const info = () => document.getElementById('i').textContent = 'OSM: ' + osm + ' · мои: ' + me;
info();
</script></body></html>"""


# ---------------------------------------------------------------- http

def latlon(value):
    lat, lon = (float(v) for v in value.split(","))
    if not (-90 <= lat <= 90 and -180 <= lon <= 180):
        raise ValueError("coordinates out of range")
    return lat, lon


class Handler(BaseHTTPRequestHandler):
    server_version = "nav/0.1"

    def log_message(self, fmt, *args):   # no query strings (they hold positions) in logs
        print(f"{time.strftime('%F %T')} {self.command} {self.path.split('?')[0]} {args[1] if len(args) > 1 else ''}",
              flush=True)

    def authorized(self, query):
        given = self.headers.get("Authorization", "")
        given = given[7:] if given.startswith("Bearer ") else query.get("k", [""])[0]
        return hmac.compare_digest(given.encode(), TOKEN.encode())

    def send(self, code, body, ctype="application/json; charset=utf-8"):
        if not isinstance(body, (bytes, str)):
            body = json.dumps(body, ensure_ascii=False)
        if isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > 65536:
            raise ValueError("body too large")
        return json.loads(self.rfile.read(n) or b"{}")

    def handle_any(self):
        u = urllib.parse.urlsplit(self.path)
        q = urllib.parse.parse_qs(u.query)
        if u.path == "/health":
            return self.send(200, "ok", "text/plain")
        if not self.authorized(q):
            return self.send(401, {"error": "unauthorized"})
        try:
            return self.route_request(self.command, u.path, q)
        except (ValueError, KeyError, TypeError) as e:
            return self.send(400, {"error": str(e)})
        except urllib.error.URLError as e:
            return self.send(502, {"error": f"upstream: {e}"})

    def serve_tile(self, path):
        parts = path.split("/")            # ['', 'tiles', z, x, 'y.png']
        try:
            z, x = int(parts[2]), int(parts[3])
            y = int(parts[4][:-4]) if parts[4].endswith(".png") else int(parts[4])
        except (IndexError, ValueError):
            return self.send(404, {"error": "bad tile"})
        if not (0 <= z <= 19 and 0 <= x < (1 << z) and 0 <= y < (1 << z)):
            return self.send(404, {"error": "tile out of range"})
        cache = f"{TILE_DIR}/{z}/{x}/{y}.png"
        if os.path.exists(cache):
            with open(cache, "rb") as f:
                data = f.read()
        else:
            req = urllib.request.Request(f"https://tile.openstreetmap.org/{z}/{x}/{y}.png",
                                         headers={"User-Agent": TILE_UA})
            with urllib.request.urlopen(req, timeout=10) as r:
                data = r.read()
            os.makedirs(os.path.dirname(cache), exist_ok=True)
            tmp = f"{cache}.{os.getpid()}.tmp"
            with open(tmp, "wb") as f:
                f.write(data)
            os.replace(tmp, cache)
        self.send_response(200)
        self.send_header("Content-Type", "image/png")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "public, max-age=604800")
        self.end_headers()
        self.wfile.write(data)

    def route_request(self, method, path, q):
        one = lambda name: q[name][0]
        if method == "GET" and path.startswith("/tiles/"):
            return self.serve_tile(path)
        if method == "GET" and path == "/api/route":
            heading = float(one("bearing")) if "bearing" in q else None
            return self.send(200, route(latlon(one("from")), latlon(one("to")), heading))
        if method == "GET" and path == "/api/around":
            radius = min(float(q.get("r", ["500"])[0]), 2000)
            heading = float(one("heading")) % 360 if "heading" in q else None
            return self.send(200, around(float(one("lat")), float(one("lon")), radius, heading))
        if method == "GET" and path == "/api/search":
            near = latlon(one("near")) if "near" in q else None
            return self.send(200, search(one("q")[:200], near))
        if method == "GET" and path == "/api/cameras":
            if q.get("compact") == ["1"]:
                return self.send(200, STORE.compact_cameras())
            return self.send(200, STORE.cameras())
        if method == "POST" and path == "/api/cameras":
            b = self.body()
            lat, lon = latlon(f"{b['lat']},{b['lon']}")
            speed = int(b["maxspeed"]) if b.get("maxspeed") else None
            if speed is not None and not 5 <= speed <= 150:
                raise ValueError("maxspeed must be 5..150")
            heading = float(b["heading"]) % 360 if b.get("heading") is not None else None
            kind = b.get("kind") or "speed"
            if kind not in KINDS:
                raise ValueError(f"kind must be one of {', '.join(KINDS)}")
            return self.send(201, STORE.add_camera(lat, lon, speed, heading, kind))
        if method == "DELETE" and path.startswith("/api/cameras/"):
            ok = STORE.delete_camera(path.rsplit("/", 1)[1])
            return self.send(200 if ok else 404, {"deleted": ok})
        if method == "GET" and path == "/api/places":
            return self.send(200, STORE.places)
        if method == "PUT" and path == "/api/places":
            places = self.body()
            if not isinstance(places, list) or len(places) > 50:
                raise ValueError("places must be a list of at most 50 items")
            clean = [{"name": str(p["name"])[:60], "lat": float(p["lat"]), "lon": float(p["lon"])}
                     for p in places]
            STORE.set_places(clean)
            return self.send(200, clean)
        if method == "GET" and path == "/map":
            # Camera fields come from OSM and the phone; keep them from closing the script tag.
            data = json.dumps(STORE.cameras()).replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026")
            page = MAP_PAGE.replace("__CAMS__", data).replace("__TOK__", TOKEN)
            return self.send(200, page, "text/html; charset=utf-8")
        return self.send(404, {"error": "not found"})

    do_GET = do_POST = do_PUT = do_DELETE = handle_any


def main():
    global STORE
    STORE = Store()
    port = int(os.environ.get("NAV_PORT", "8080"))
    srv = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    print(f"nav listening on {port}, {len(STORE.osm_cameras)} OSM cameras, "
          f"{len(STORE.mine)} own", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
