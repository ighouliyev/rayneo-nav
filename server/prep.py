"""Build the nav server's static data from an OSM extract.

Writes into the output directory:
  roads.db      - SQLite: drivable ways (class, maxspeed, name, geometry as JSON
                  [[lat, lon], ...]) with an R-tree on their bounding boxes, so the
                  server can answer "roads around this point" without loading the
                  whole country into memory
  cameras.json  - enforcement cameras as {id, lat, lon, maxspeed, direction, kind,
                  source: "osm"}; kind is "speed" or "redlight" (OSM has no average
                  speed sections for Azerbaijan yet; those come from the owner's marks)

Roads also carry a bus-lane flag (bit 1: a bus lane in the way's own direction,
bit 2: against it), so the glasses can warn about Baku's bus-lane cameras.

Run with the venv that has pyosmium:  .venv/bin/python server/prep.py <pbf> <outdir>
"""
import json
import os
import sqlite3
import sys

import osmium

# Road classes drawn on the glasses mini map and used for the speed limit lookup.
ROAD_CLASSES = {
    "motorway": 1, "trunk": 1, "primary": 2, "secondary": 3, "tertiary": 4,
    "motorway_link": 4, "trunk_link": 4, "primary_link": 4, "secondary_link": 4,
    "tertiary_link": 4, "unclassified": 5, "residential": 5, "living_street": 6,
    "service": 6,
}


def parse_speed(value):
    if not value:
        return None
    value = value.strip().lower()
    if value.endswith("mph"):
        try:
            return round(float(value[:-3]) * 1.609)
        except ValueError:
            return None
    try:
        return int(float(value.split()[0]))
    except ValueError:
        return None


def bus_lanes(t):
    """Bit 1: a bus lane runs in the way's direction, bit 2: against it."""
    def has(*keys):
        for k in keys:
            v = t.get(k)
            if v and ("designated" in v or v.strip().isdigit() and int(v) > 0):
                return True
        return False
    bits = 0
    if has("bus:lanes:forward", "psv:lanes:forward", "lanes:bus:forward", "lanes:psv:forward"):
        bits |= 1
    if has("bus:lanes:backward", "psv:lanes:backward", "lanes:bus:backward", "lanes:psv:backward"):
        bits |= 2
    if has("bus:lanes", "psv:lanes", "lanes:bus", "lanes:psv"):
        oneway = t.get("oneway")
        bits |= 1 if oneway in ("yes", "1", "true") else 2 if oneway == "-1" else 3
    return bits


class Handler(osmium.SimpleHandler):
    def __init__(self):
        super().__init__()
        self.roads, self.cameras = [], []

    def node(self, n):
        t = n.tags
        kind = None
        if t.get("highway") == "speed_camera" or t.get("enforcement") == "maxspeed":
            kind = "speed"
        elif t.get("enforcement") == "traffic_signals":
            kind = "redlight"
        if kind:
            self.cameras.append({
                "id": f"osm-n{n.id}", "lat": round(n.location.lat, 6),
                "lon": round(n.location.lon, 6),
                "maxspeed": parse_speed(t.get("maxspeed")),
                "direction": t.get("direction") or t.get("camera:direction"),
                "kind": kind, "source": "osm",
            })

    def way(self, w):
        cls = ROAD_CLASSES.get(w.tags.get("highway"))
        if not cls:
            return
        try:
            pts = [[round(p.lat, 6), round(p.lon, 6)] for p in w.nodes]
        except osmium.InvalidLocationError:
            return
        if len(pts) < 2:
            return
        self.roads.append([cls, parse_speed(w.tags.get("maxspeed")),
                           w.tags.get("name:az") or w.tags.get("name"), bus_lanes(w.tags), pts])


def main():
    pbf, out = sys.argv[1], sys.argv[2]
    h = Handler()
    h.apply_file(pbf, locations=True)
    tmp = f"{out}/roads.db.tmp"
    if os.path.exists(tmp):
        os.remove(tmp)
    db = sqlite3.connect(tmp)
    db.executescript("""
        CREATE TABLE road (id INTEGER PRIMARY KEY, cls INTEGER, maxspeed INTEGER,
                           name TEXT, bus INTEGER, geom TEXT);
        CREATE VIRTUAL TABLE road_box USING rtree(id, min_lat, max_lat, min_lon, max_lon);
    """)
    for i, (cls, speed, name, bus, pts) in enumerate(h.roads, 1):
        lats, lons = [p[0] for p in pts], [p[1] for p in pts]
        db.execute("INSERT INTO road VALUES (?,?,?,?,?,?)",
                   (i, cls, speed, name, bus, json.dumps(pts, separators=(",", ":"))))
        db.execute("INSERT INTO road_box VALUES (?,?,?,?,?)",
                   (i, min(lats), max(lats), min(lons), max(lons)))
    db.commit()
    db.close()
    os.replace(tmp, f"{out}/roads.db")
    with open(f"{out}/cameras.json", "w") as f:
        json.dump(h.cameras, f, ensure_ascii=False, indent=0)
    print(f"roads {len(h.roads)} ({sum(1 for r in h.roads if r[3])} with bus lanes), "
          f"cameras {len(h.cameras)}")


if __name__ == "__main__":
    main()
