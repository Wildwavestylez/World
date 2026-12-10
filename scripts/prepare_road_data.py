#!/usr/bin/env python3
"""Deduplicate Overpass ways, split them into stable ~200 m segments and tile them.

The output is gzip-compressed NDJSON. Segment geometry uses [longitude, latitude]
pairs; each segment is assigned to the geographic tile containing its midpoint.
SQLite is used as a disk-backed staging area to avoid holding all country roads
in RAM.
"""
from __future__ import annotations

import argparse
import gzip
import json
import math
import sqlite3
from pathlib import Path

DEFAULT_CONFIG = Path("data/roads/countries.json")
DEFAULT_RAW_DIR = Path("../road-source/raw")
DEFAULT_OUTPUT_DIR = Path("road-output")
EARTH_RADIUS_M = 6_371_008.8
HIGHWAY_CLASSES = {
    "motorway", "motorway_link", "trunk", "trunk_link",
    "primary", "primary_link", "secondary", "secondary_link",
    "tertiary", "tertiary_link", "unclassified", "residential",
    "living_street", "road",
}


def haversine(a: tuple[float, float], b: tuple[float, float]) -> float:
    lon1, lat1 = map(math.radians, a)
    lon2, lat2 = map(math.radians, b)
    dlat = lat2 - lat1
    dlon = lon2 - lon1
    h = math.sin(dlat / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin(dlon / 2) ** 2
    return 2 * EARTH_RADIUS_M * math.asin(min(1.0, math.sqrt(h)))


def interpolate(a: tuple[float, float], b: tuple[float, float], fraction: float):
    return (a[0] + (b[0] - a[0]) * fraction,
            a[1] + (b[1] - a[1]) * fraction)


def split_way(coordinates: list[list[float]], segment_length: float):
    """Yield (coordinates, approximate length) without losing intermediate vertices."""
    if len(coordinates) < 2:
        return
    points = [(float(point[0]), float(point[1])) for point in coordinates]
    current = [points[0]]
    accumulated = 0.0
    for endpoint in points[1:]:
        start = current[-1]
        remaining = haversine(start, endpoint)
        if remaining <= 0:
            continue
        while accumulated + remaining >= segment_length:
            needed = segment_length - accumulated
            fraction = needed / remaining
            cut = interpolate(start, endpoint, fraction)
            current.append(cut)
            yield current, segment_length
            current = [cut]
            start = cut
            remaining = haversine(start, endpoint)
            accumulated = 0.0
        current.append(endpoint)
        accumulated += remaining
    if len(current) >= 2 and accumulated > 1:
        yield current, accumulated


def tile_key(lon: float, lat: float, degrees: float) -> tuple[float, float]:
    west = math.floor(lon / degrees) * degrees
    south = math.floor(lat / degrees) * degrees
    return round(west, 6), round(south, 6)


def tile_filename(west: float, south: float) -> str:
    return f"{west:+08.2f}_{south:+07.2f}.ndjson.gz"


def init_db(path: Path):
    connection = sqlite3.connect(path)
    connection.execute("PRAGMA journal_mode=WAL")
    connection.execute("PRAGMA synchronous=NORMAL")
    connection.execute("""
        CREATE TABLE IF NOT EXISTS ways (
            country TEXT NOT NULL,
            way_id INTEGER NOT NULL,
            highway TEXT NOT NULL,
            geometry TEXT NOT NULL,
            PRIMARY KEY(country, way_id)
        )
    """)
    connection.execute("""
        CREATE TABLE IF NOT EXISTS segments (
            country TEXT NOT NULL,
            tile_west REAL NOT NULL,
            tile_south REAL NOT NULL,
            segment_id TEXT NOT NULL,
            payload TEXT NOT NULL,
            PRIMARY KEY(country, segment_id)
        )
    """)
    connection.execute("CREATE INDEX IF NOT EXISTS segments_tile ON segments(country, tile_west, tile_south)")
    return connection


def ingest_raw(connection: sqlite3.Connection, raw_dir: Path, code: str):
    files = sorted((raw_dir / code.lower()).glob("*.json.gz"))
    if not files:
        raise RuntimeError(f"No raw Overpass tiles found for {code} in {raw_dir / code.lower()}")
    inserted = 0
    for path in files:
        with gzip.open(path, "rt", encoding="utf-8") as source:
            payload = json.load(source)
        for way in payload.get("elements", []):
            if way.get("type") != "way" or not way.get("geometry"):
                continue
            highway = way.get("tags", {}).get("highway")
            if highway not in HIGHWAY_CLASSES:
                continue
            geometry = [[point["lon"], point["lat"]] for point in way["geometry"]]
            cursor = connection.execute(
                "INSERT INTO ways(country, way_id, highway, geometry) VALUES (?, ?, ?, ?) "
                "ON CONFLICT(country, way_id) DO UPDATE SET "
                "highway = excluded.highway, geometry = excluded.geometry",
                (code, int(way["id"]), highway, json.dumps(geometry, separators=(",", ":"))),
            )
            inserted += cursor.rowcount
    connection.commit()
    print(f"{code}: ingested {len(files)} raw tiles; {inserted} unique ways")


def build_segments(connection: sqlite3.Connection, code: str, degrees: float, segment_length: float):
    connection.execute("DELETE FROM segments WHERE country = ?", (code,))
    cursor = connection.execute(
        "SELECT way_id, highway, geometry FROM ways WHERE country = ? ORDER BY way_id",
        (code,),
    )
    count = 0
    for way_id, highway, geometry_json in cursor:
        geometry = json.loads(geometry_json)
        for index, (coords, length_m) in enumerate(split_way(geometry, segment_length)):
            midpoint = coords[len(coords) // 2]
            west, south = tile_key(midpoint[0], midpoint[1], degrees)
            segment_id = f"osm:{code}:{way_id}:{index}"
            payload = {
                "id": segment_id,
                "wayId": way_id,
                "highway": highway,
                "lengthM": round(length_m, 1),
                "coordinates": [[round(lon, 7), round(lat, 7)] for lon, lat in coords],
            }
            connection.execute(
                "INSERT OR REPLACE INTO segments(country, tile_west, tile_south, segment_id, payload) "
                "VALUES (?, ?, ?, ?, ?)",
                (code, west, south, segment_id, json.dumps(payload, separators=(",", ":"))),
            )
            count += 1
        if count and count % 100_000 == 0:
            connection.commit()
            print(f"{code}: prepared {count:,} segments")
    connection.commit()
    print(f"{code}: prepared {count:,} segments total")


def export_country(connection: sqlite3.Connection, code: str, output_dir: Path, degrees: float):
    country_dir = output_dir / code.lower()
    country_dir.mkdir(parents=True, exist_ok=True)
    # Remove obsolete tiles from an earlier build; the manifest must describe
    # exactly the files published for this country.
    for stale_tile in country_dir.glob("*.ndjson.gz"):
        stale_tile.unlink()
    tiles = []
    rows = connection.execute(
        "SELECT tile_west, tile_south, COUNT(*) FROM segments "
        "WHERE country = ? GROUP BY tile_west, tile_south ORDER BY tile_south, tile_west",
        (code,),
    ).fetchall()
    for west, south, count in rows:
        destination = country_dir / tile_filename(west, south)
        with destination.open("wb") as raw:
            with gzip.GzipFile(fileobj=raw, mode="wb", compresslevel=9, mtime=0) as zipped:
                for (payload,) in connection.execute(
                    "SELECT payload FROM segments WHERE country = ? AND tile_west = ? AND tile_south = ? "
                    "ORDER BY segment_id",
                    (code, west, south),
                ):
                    zipped.write(payload.encode("utf-8") + b"\n")
        tiles.append({
            "file": f"{code.lower()}/{destination.name}",
            "west": west,
            "south": south,
            "east": west + degrees,
            "north": south + degrees,
            "segments": count,
            "bytes": destination.stat().st_size,
        })
    return tiles


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG)
    parser.add_argument("--raw-dir", type=Path, default=DEFAULT_RAW_DIR)
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_OUTPUT_DIR)
    parser.add_argument("--countries", nargs="+")
    parser.add_argument("--tile-degrees", type=float)
    parser.add_argument("--segment-length", type=float, default=200.0)
    parser.add_argument("--database", type=Path, default=Path("../road-source/staging.sqlite"))
    args = parser.parse_args()

    config = json.loads(args.config.read_text(encoding="utf-8"))
    countries = config["countries"]
    selected = args.countries or list(countries)
    degrees = args.tile_degrees or float(config.get("tileDegrees", 0.5))
    if args.segment_length <= 0 or degrees <= 0:
        parser.error("segment length and tile size must be positive")

    args.database.parent.mkdir(parents=True, exist_ok=True)
    connection = init_db(args.database)
    manifest = {
        "schemaVersion": 1,
        "dataset": "World road maintenance geometry",
        "source": "OpenStreetMap contributors",
        "sourceUrl": "https://www.openstreetmap.org/",
        "attribution": "© OpenStreetMap contributors",
        "license": "Open Database License (ODbL) 1.0",
        "licenseUrl": "https://www.openstreetmap.org/copyright",
        "coordinateFormat": "WGS84 longitude,latitude (GeoJSON order)",
        "tileFormat": "gzip-compressed NDJSON; one segment object per line",
        "segmentLengthMeters": args.segment_length,
        "tileDegrees": degrees,
        "countries": {},
    }

    for code in selected:
        if code not in countries:
            parser.error(f"Unknown country code: {code}")
        ingest_raw(connection, args.raw_dir, code)
        build_segments(connection, code, degrees, args.segment_length)
        tiles = export_country(connection, code, args.output_dir, degrees)
        manifest["countries"][countries[code]["folder"]] = {
            "iso3": code,
            "name": countries[code]["name"],
            "segmentCount": sum(tile["segments"] for tile in tiles),
            "tiles": tiles,
        }

    args.output_dir.mkdir(parents=True, exist_ok=True)
    manifest_path = args.output_dir / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, separators=(",", ":")),
                              encoding="utf-8")
    print(f"Manifest written: {manifest_path}")
    connection.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
