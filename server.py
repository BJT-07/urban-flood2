#!/usr/bin/env python3
"""
Urban Flood Simulator: local server.

Serves the web app from ./public and proxies the open data sources it needs, so the
browser never talks to them directly (avoids CORS problems) and responses are cached
on disk in ./cache. Standard library only: no packages to install.

    python3 server.py            # http://127.0.0.1:8000
    python3 server.py --port 9000

Upstream sources (all open):
  /api/tile/{z}/{x}/{y}.png  Terrarium elevation tiles (open DEM mosaic, SRTM/3DEP)
  /api/overpass              OpenStreetMap features from local Geofabrik PBF (POST, QL body)
  /api/osm-status            Local PBF availability and parser status
  /api/weather               Open-Meteo ERA5 archive, daily or hourly precipitation
  /api/geocode?q=            OpenStreetMap Nominatim search
"""
import argparse
import hashlib
import json
import math
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
PUBLIC = os.path.join(ROOT, "public")
CACHE = os.path.join(ROOT, "cache")
DATA = os.path.join(ROOT, "data")
os.makedirs(CACHE, exist_ok=True)
os.makedirs(DATA, exist_ok=True)

USER_AGENT = "urban-flood-simulator/1.0 (open-source local app)"
UPSTREAM = {
    "tile": "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png",
    "overpass": "https://overpass-api.de/api/interpreter",
    "weather": "https://archive-api.open-meteo.com/v1/archive",
    "geocode": "https://nominatim.openstreetmap.org/search",
    "bbmp": "https://raw.githubusercontent.com/datameet/Municipal_Spatial_Data/master/Bangalore/BBMP.geojson",
    "osm_pbf": "https://download.geofabrik.de/asia/india/southern-zone-latest.osm.pbf",
}


class UpstreamError(Exception):
    pass


def osm_pbf_path():
    """Prefer an explicitly configured PBF, then project data/, then Downloads/."""
    configured = os.environ.get("OSM_PBF_PATH")
    candidates = [configured] if configured else []
    candidates += [
        os.path.join(DATA, "southern-india.osm.pbf"),
        os.path.expanduser("~/Downloads/southern-india.osm.pbf"),
    ]
    return next((os.path.abspath(p) for p in candidates if p and os.path.isfile(p)), None)


def osm_pbf_status():
    path = osm_pbf_path()
    try:
        import osmium  # provided by the optional pyosmium package
        parser = True
    except ImportError:
        parser = False
    return {"available": bool(path and parser), "file_found": bool(path),
            "parser_available": parser, "path": path,
            "download_url": UPSTREAM["osm_pbf"]}


def extract_pbf_features(query):
    """Extract Overpass-compatible way geometries from the local Geofabrik PBF."""
    path = osm_pbf_path()
    if not path:
        raise UpstreamError("Geofabrik PBF not found. Download southern-zone-latest.osm.pbf and save it as data/southern-india.osm.pbf (or set OSM_PBF_PATH).")
    try:
        import osmium
    except ImportError:
        raise UpstreamError("PBF found, but its parser is missing. Run: pip install -r requirements.txt")

    match = re.search(r"\((-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\)", query)
    if not match:
        raise UpstreamError("Could not read the study-area bounding box from the OSM query.")
    south, west, north, east = map(float, match.groups())
    key = hashlib.sha1((os.path.abspath(path) + str(os.path.getsize(path)) + str(os.path.getmtime(path)) + query).encode()).hexdigest()
    cache_file = os.path.join(CACHE, "pbf-" + key + ".json")
    if os.path.isfile(cache_file):
        with open(cache_file, "rb") as f:
            return f.read()

    def selected(tags):
        building = "building" in tags
        highway = tags.get("highway", "") in {"motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential", "service", "living_street", "motorway_link", "trunk_link", "primary_link", "secondary_link", "tertiary_link"}
        leisure = tags.get("leisure", "") in {"park", "garden", "playground", "pitch", "recreation_ground", "golf_course"}
        landuse = tags.get("landuse", "") in {"grass", "forest", "meadow", "village_green", "recreation_ground", "orchard", "vineyard", "farmland", "cemetery"}
        natural = tags.get("natural", "") in {"wood", "scrub", "grassland", "heath"}
        return building or highway or leisure or landuse or natural

    class Handler(osmium.SimpleHandler):
        def __init__(self):
            super().__init__()
            self.elements = []
        def way(self, way):
            tags = {t.k: t.v for t in way.tags}
            if not selected(tags):
                return
            geometry = []
            try:
                for node in way.nodes:
                    loc = node.location
                    if not loc.valid():
                        return
                    lon, lat = loc.lon, loc.lat
                    geometry.append({"lon": lon, "lat": lat})
            except Exception:
                return
            if len(geometry) < 2:
                return
            if not (any(west <= p["lon"] <= east and south <= p["lat"] <= north for p in geometry)):
                return
            self.elements.append({"type": "way", "id": way.id, "tags": tags, "geometry": geometry})

    handler = Handler()
    try:
        handler.apply_file(path, locations=True, idx="flex_mem")
    except Exception as e:
        raise UpstreamError("Could not parse Geofabrik PBF: " + str(e))
    body = json.dumps({"elements": handler.elements}, separators=(",", ":")).encode()
    tmp = cache_file + ".tmp"
    with open(tmp, "wb") as f:
        f.write(body)
    os.replace(tmp, cache_file)
    return body


def cache_path(key):
    return os.path.join(CACHE, hashlib.sha1(key.encode("utf-8")).hexdigest())


def fetch_cached(key, url, data=None, headers=None, timeout=90):
    """Return (bytes, content_type) from disk cache, or fetch upstream and store it."""
    path = cache_path(key)
    if os.path.exists(path):
        with open(path, "rb") as f:
            body = f.read()
        return body, _ctype_for(key)
    req = urllib.request.Request(url, data=data, headers={"User-Agent": USER_AGENT, **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            body = r.read()
            ctype = r.headers.get("Content-Type", "application/octet-stream")
    except urllib.error.HTTPError as e:
        raise UpstreamError(f"upstream HTTP {e.code}")
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise UpstreamError(f"upstream unreachable: {e}")
    if len(body) > 0:
        tmp = path + ".tmp"
        with open(tmp, "wb") as f:
            f.write(body)
        os.replace(tmp, path)
    return body, ctype


def fetch_osm_features(query):
    """Use the local extract when readable, falling back to Overpass on extraction errors."""
    def overpass():
        return fetch_cached(
            "overpass|" + query,
            UPSTREAM["overpass"],
            data=urllib.parse.urlencode({"data": query}).encode(),
            headers={"Content-Type": "application/x-www-form-urlencoded"},
            timeout=120,
        )[0]

    if not osm_pbf_status()["available"]:
        return overpass()

    try:
        return extract_pbf_features(query)
    except UpstreamError as pbf_error:
        sys.stderr.write("Local OSM PBF failed; trying Overpass fallback: %s\n" % pbf_error)
        try:
            return overpass()
        except UpstreamError as overpass_error:
            raise UpstreamError(
                "Local OSM PBF failed (%s); Overpass fallback failed (%s)." % (pbf_error, overpass_error)
            ) from overpass_error


def _ctype_for(key):
    if key.startswith("tile|"):
        return "image/png"
    return "application/json"


DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
FLOAT_RE = re.compile(r"^-?\d+(\.\d+)?$")


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=PUBLIC, **kwargs)

    # ----- helpers -----
    def _send(self, code, body, ctype):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)

    def _json_error(self, code, msg):
        self._send(code, json.dumps({"error": msg}).encode(), "application/json")

    def log_message(self, fmt, *args):
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    # ----- routes -----
    def do_GET(self):
        url = urllib.parse.urlparse(self.path)
        try:
            if url.path.startswith("/api/tile/"):
                return self.tile(url.path)
            if url.path == "/api/weather":
                return self.weather(urllib.parse.parse_qs(url.query))
            if url.path == "/api/geocode":
                return self.geocode(urllib.parse.parse_qs(url.query))
            if url.path == "/api/osm-status":
                return self._send(200, json.dumps(osm_pbf_status()).encode(), "application/json")
            if url.path == "/api/bbmp-boundary":
                body, _ = fetch_cached("bbmp-boundary|datameet-2022", UPSTREAM["bbmp"], timeout=90)
                return self._send(200, body, "application/geo+json")
            if url.path.startswith("/api/"):
                return self._json_error(404, "unknown API route")
        except UpstreamError as e:
            return self._json_error(502, str(e))
        return super().do_GET()

    def do_POST(self):
        url = urllib.parse.urlparse(self.path)
        if url.path != "/api/overpass":
            return self._json_error(404, "unknown API route")
        length = int(self.headers.get("Content-Length", "0") or 0)
        if length <= 0 or length > 64 * 1024:
            return self._json_error(400, "query missing or too large")
        query = self.rfile.read(length).decode("utf-8", "replace")
        try:
            body = fetch_osm_features(query)
        except UpstreamError as e:
            return self._json_error(502, str(e))
        self._send(200, body, "application/json")

    def tile(self, path):
        m = re.match(r"^/api/tile/(\d+)/(\d+)/(\d+)\.png$", path)
        if not m:
            return self._json_error(400, "bad tile path")
        z, x, y = (int(v) for v in m.groups())
        if not (0 <= z <= 15) or x < 0 or y < 0 or x >= 2 ** z or y >= 2 ** z:
            return self._json_error(400, "tile out of range")
        key = f"tile|{z}/{x}/{y}"
        body, ctype = fetch_cached(key, UPSTREAM["tile"].format(z=z, x=x, y=y), timeout=60)
        self._send(200, body, "image/png")

    def weather(self, q):
        lat, lon = q.get("lat", [""])[0], q.get("lon", [""])[0]
        start, end = q.get("start", [""])[0], q.get("end", [""])[0]
        gran = q.get("granularity", ["daily"])[0]
        if not (FLOAT_RE.match(lat) and FLOAT_RE.match(lon) and DATE_RE.match(start) and DATE_RE.match(end)):
            return self._json_error(400, "lat, lon, start and end are required")
        if gran not in ("daily", "hourly"):
            return self._json_error(400, "granularity must be daily or hourly")
        var = "daily=precipitation_sum" if gran == "daily" else "hourly=precipitation"
        params = f"latitude={lat}&longitude={lon}&start_date={start}&end_date={end}&{var}&timezone=UTC"
        body, _ = fetch_cached("weather|" + params, f"{UPSTREAM['weather']}?{params}")
        self._send(200, body, "application/json")

    def geocode(self, q):
        term = (q.get("q", [""])[0] or "").strip()
        if not term or len(term) > 200:
            return self._json_error(400, "q is required")
        params = urllib.parse.urlencode({"format": "json", "limit": 5, "q": term + ", Bengaluru, Karnataka, India", "viewbox": "77.35,13.25,77.85,12.75", "bounded": 1})
        body, _ = fetch_cached("geo|" + term, f"{UPSTREAM['geocode']}?{params}")
        self._send(200, body, "application/json")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--port", type=int, default=8000)
    ap.add_argument("--host", default="127.0.0.1")
    args = ap.parse_args()
    httpd = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"Urban Flood Simulator running at http://{args.host}:{args.port}  (Ctrl+C to stop)")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nstopped")


if __name__ == "__main__":
    main()
