#!/usr/bin/env python3
"""Download missing OSM road cells into a persistent local SQLite database.

This is a single-player/local workflow. It does not require a server, cloud queue,
or cloud object storage. Run it from the repository root; the database defaults
outside the repository so large road datasets do not enter Git.
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
import sqlite3
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import requests

from road_tile_grid import cell_id, cell_indices, cells_for_bbox, expand_cells
from prepare_road_data import haversine, interpolate, split_way

DEFAULT_DB = Path("../road-data/local-roads.sqlite")
DEFAULT_DEGREES = 0.1
DEFAULT_ENDPOINTS = (
    "https://overpass.private.coffee/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
)
HIGHWAY_REGEX = (
    "^(motorway|motorway_link|trunk|trunk_link|primary|primary_link|"
    "secondary|secondary_link|tertiary|tertiary_link|unclassified|"
    "residential|living_street|road)$"
)


def init_db(path: Path) -> sqlite3.Connection:
    path.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(path)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA journal_mode=WAL")
    connection.execute("PRAGMA synchronous=NORMAL")
    connection.executescript("""
        CREATE TABLE IF NOT EXISTS tiles (
            cell_id TEXT PRIMARY KEY,
            south REAL NOT NULL,
            west REAL NOT NULL,
            north REAL NOT NULL,
            east REAL NOT NULL,
            status TEXT NOT NULL,
            downloaded_at TEXT,
            source TEXT,
            way_count INTEGER NOT NULL DEFAULT 0,
            segment_count INTEGER NOT NULL DEFAULT 0,
            error TEXT
        );
        CREATE TABLE IF NOT EXISTS raw_responses (
            cell_id TEXT PRIMARY KEY REFERENCES tiles(cell_id),
            compressed_payload BLOB NOT NULL,
            sha256 TEXT NOT NULL,
            saved_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS ways (
            way_id INTEGER PRIMARY KEY,
            highway TEXT NOT NULL,
            tags_json TEXT NOT NULL,
            geometry_json TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS segments (
            segment_id TEXT PRIMARY KEY,
            cell_id TEXT NOT NULL,
            way_id INTEGER NOT NULL,
            segment_index INTEGER NOT NULL,
            highway TEXT NOT NULL,
            length_m REAL NOT NULL,
            coordinates_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_segments_cell ON segments(cell_id);
        CREATE INDEX IF NOT EXISTS idx_segments_way ON segments(way_id);
    """)
    connection.commit()
    return connection


def parse_cell(value: str) -> tuple[int, int]:
    try:
        lat_part, lon_part = value.split("_")
        if not lat_part.startswith("lat") or not lon_part.startswith("lon"):
            raise ValueError
        return int(lat_part[3:]), int(lon_part[3:])
    except (ValueError, AttributeError) as exc:
        raise ValueError(f"Invalid geographic cell ID: {value}") from exc


def cell_bbox(value: str, degrees: float) -> tuple[float, float, float, float]:
    lat_index, lon_index = parse_cell(value)
    south = lat_index * degrees
    west = lon_index * degrees
    return south, west, south + degrees, west + degrees


def make_query(bbox: tuple[float, float, float, float]) -> str:
    south, west, north, east = bbox
    return f"""
[out:json][timeout:180];
way["highway"~"{HIGHWAY_REGEX}"]({south:.8f},{west:.8f},{north:.8f},{east:.8f});
out geom;
"""


def line_midpoint(coords: list[list[float]]) -> tuple[float, float]:
    """Return the distance midpoint of a segment, not merely its middle vertex."""
    points = [(float(point[0]), float(point[1])) for point in coords]
    if len(points) < 2:
        raise ValueError("a road segment needs at least two coordinates")
    lengths = [haversine(a, b) for a, b in zip(points, points[1:])]
    total = sum(lengths)
    target = total / 2
    traversed = 0.0
    for start, end, length in zip(points, points[1:], lengths):
        if traversed + length >= target and length > 0:
            return interpolate(start, end, (target - traversed) / length)
        traversed += length
    return points[-1]


def fetch_payload(
    session: requests.Session,
    endpoints: tuple[str, ...],
    bbox: tuple[float, float, float, float],
    delay: float,
) -> tuple[dict, str, bytes]:
    query = make_query(bbox)
    last_error: Exception | None = None

    for endpoint_index, endpoint in enumerate(endpoints):
        for attempt in range(3):
            try:
                response = session.post(
                    endpoint,
                    data={"data": query},
                    timeout=(30, 240),
                    headers={
                        "User-Agent": "WorldLocalRoadTiles/1.0 (single-player OSM data cache)",
                        "Accept": "application/json",
                    },
                )
                if response.status_code == 429:
                    retry_after = response.headers.get("Retry-After", "")
                    try:
                        wait = max(60, int(retry_after))
                    except ValueError:
                        wait = 120
                    print(f"Overpass rate limit; waiting {wait}s as requested.", file=sys.stderr)
                    time.sleep(wait)
                    raise RuntimeError(
                        "Overpass returned HTTP 429; stopping to respect the provider limit"
                    )
                if response.status_code in (502, 503, 504):
                    response.raise_for_status()
                response.raise_for_status()
                payload = response.json()
                if payload.get("remark") or not isinstance(payload.get("elements"), list):
                    raise RuntimeError(
                        payload.get("remark") or "Overpass response has no elements array"
                    )
                if delay > 0:
                    time.sleep(delay)
                return payload, endpoint, response.content
            except RuntimeError as exc:
                # A rate-limit response is a hard stop, never a reason to hop providers.
                if "HTTP 429" in str(exc):
                    raise
                last_error = exc
            except requests.HTTPError as exc:
                status = exc.response.status_code if exc.response is not None else None
                if status not in (500, 502, 503, 504):
                    raise RuntimeError(f"Non-retryable Overpass HTTP {status}") from exc
                last_error = exc
            except (requests.RequestException, ValueError) as exc:
                last_error = exc
            if attempt < 2:
                wait = 5 * (2 ** attempt)
                print(f"{endpoint} failed ({last_error}); retrying in {wait}s.", file=sys.stderr)
                time.sleep(wait)
        if endpoint_index < len(endpoints) - 1:
            print(f"Switching to fallback endpoint: {endpoints[endpoint_index + 1]}", file=sys.stderr)

    raise RuntimeError(f"Cell download failed on all Overpass endpoints: {last_error}") from last_error


def save_cell(
    connection: sqlite3.Connection,
    value: str,
    bbox: tuple[float, float, float, float],
    payload: dict,
    endpoint: str,
    raw_bytes: bytes,
    degrees: float,
    segment_length: float,
) -> tuple[int, int]:
    now = datetime.now(timezone.utc).isoformat()
    raw_gzip = gzip.compress(raw_bytes, mtime=0)
    digest = hashlib.sha256(raw_bytes).hexdigest()
    south, west, north, east = bbox
    way_count = 0

    with connection:
        connection.execute(
            """INSERT INTO tiles(cell_id,south,west,north,east,status)
               VALUES(?,?,?,?,?,'downloading')
               ON CONFLICT(cell_id) DO UPDATE SET
                 south=excluded.south, west=excluded.west,
                 north=excluded.north, east=excluded.east,
                 status=CASE WHEN tiles.status='ready' THEN 'ready' ELSE 'downloading' END,
                 error=NULL""",
            (value, south, west, north, east),
        )
        connection.execute(
            """INSERT INTO raw_responses(cell_id,compressed_payload,sha256,saved_at)
               VALUES(?,?,?,?)
               ON CONFLICT(cell_id) DO UPDATE SET
                 compressed_payload=excluded.compressed_payload,
                 sha256=excluded.sha256,saved_at=excluded.saved_at""",
            (value, raw_gzip, digest, now),
        )

        for way in payload["elements"]:
            if way.get("type") != "way" or not way.get("geometry"):
                continue
            tags = way.get("tags") or {}
            highway = tags.get("highway")
            if not highway:
                continue
            geometry = [
                [float(point["lon"]), float(point["lat"])]
                for point in way["geometry"]
            ]
            way_id = int(way["id"])
            connection.execute(
                """INSERT INTO ways(way_id,highway,tags_json,geometry_json,updated_at)
                   VALUES(?,?,?,?,?)
                   ON CONFLICT(way_id) DO UPDATE SET
                     highway=excluded.highway,tags_json=excluded.tags_json,
                     geometry_json=excluded.geometry_json,updated_at=excluded.updated_at""",
                (way_id, highway, json.dumps(tags, separators=(",", ":")),
                 json.dumps(geometry, separators=(",", ":")), now),
            )
            # Overpass out geom returns the full way. Rebuilding the complete way
            # keeps segment indexes stable when adjacent cells encounter it again.
            connection.execute("DELETE FROM segments WHERE way_id=?", (way_id,))
            for index, (coords, length_m) in enumerate(split_way(geometry, segment_length)):
                midpoint_lon, midpoint_lat = line_midpoint(coords)
                lat_index, lon_index = cell_indices(midpoint_lat, midpoint_lon, degrees)
                segment_cell = cell_id(lat_index, lon_index)
                segment_id = f"osm:{way_id}:{index}"
                connection.execute(
                    """INSERT OR REPLACE INTO segments
                       (segment_id,cell_id,way_id,segment_index,highway,length_m,coordinates_json)
                       VALUES(?,?,?,?,?,?,?)""",
                    (segment_id, segment_cell, way_id, index, highway, round(length_m, 1),
                     json.dumps([[round(x, 7), round(y, 7)] for x, y in coords],
                                separators=(",", ":"))),
                )
            way_count += 1

        segment_count = connection.execute(
            "SELECT COUNT(*) FROM segments WHERE cell_id=?", (value,)
        ).fetchone()[0]
        connection.execute(
            """UPDATE tiles SET status='ready',downloaded_at=?,source=?,
               way_count=?,segment_count=?,error=NULL WHERE cell_id=?""",
            (now, endpoint, way_count, segment_count, value),
        )

    return way_count, segment_count


def mark_failed(connection: sqlite3.Connection, value: str,
                bbox: tuple[float, float, float, float], error: str) -> None:
    south, west, north, east = bbox
    with connection:
        connection.execute(
            """INSERT INTO tiles(cell_id,south,west,north,east,status,error)
               VALUES(?,?,?,?,?,'error',?)
               ON CONFLICT(cell_id) DO UPDATE SET
                 status=CASE WHEN tiles.status='ready' THEN 'ready' ELSE 'error' END,
                 error=CASE WHEN tiles.status='ready' THEN tiles.error ELSE excluded.error END""",
            (value, south, west, north, east, error[:1000]),
        )


def download_cells(
    connection: sqlite3.Connection,
    cells: list[str],
    endpoints: tuple[str, ...],
    degrees: float,
    delay: float,
    segment_length: float,
    force: bool = False,
) -> dict[str, int]:
    session = requests.Session()
    downloaded = skipped = failed = 0
    for index, value in enumerate(cells, start=1):
        row = connection.execute(
            "SELECT status FROM tiles WHERE cell_id=?", (value,)
        ).fetchone()
        if row and row["status"] == "ready" and not force:
            skipped += 1
            continue
        bbox = cell_bbox(value, degrees)
        print(f"[{index}/{len(cells)}] {value}: downloading")
        try:
            payload, endpoint, raw = fetch_payload(session, endpoints, bbox, delay)
            ways, segments = save_cell(
                connection, value, bbox, payload, endpoint, raw, degrees, segment_length
            )
            downloaded += 1
            print(f"  ready: {ways} ways, {segments} segments")
        except Exception as exc:
            failed += 1
            mark_failed(connection, value, bbox, str(exc))
            print(f"  failed: {exc}", file=sys.stderr)
            # Do not hammer public Overpass instances after a rate limit.
            if "HTTP 429" in str(exc):
                break
    return {"downloaded": downloaded, "skipped": skipped, "failed": failed}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bbox", nargs=4, type=float, metavar=("SOUTH", "WEST", "NORTH", "EAST"),
                        help="viewport bounds in WGS84 degrees")
    parser.add_argument("--cells", nargs="+", help="explicit cell IDs, e.g. lat491_lon139")
    parser.add_argument("--database", type=Path, default=DEFAULT_DB)
    parser.add_argument("--tile-degrees", type=float, default=DEFAULT_DEGREES)
    parser.add_argument("--prefetch-ring", type=int, default=1)
    parser.add_argument("--segment-length", type=float, default=200.0)
    parser.add_argument("--delay", type=float, default=2.0)
    parser.add_argument("--max-cells", type=int, default=100,
                        help="safety cap for one invocation")
    parser.add_argument("--endpoint", action="append", dest="endpoints",
                        help="Overpass endpoint; repeat to set failover order")
    parser.add_argument("--force", action="store_true", help="refresh already-ready cells")
    args = parser.parse_args()

    if bool(args.bbox) == bool(args.cells):
        parser.error("provide exactly one of --bbox or --cells")
    if not math.isfinite(args.tile_degrees) or not 0 < args.tile_degrees <= 1:
        parser.error("--tile-degrees must be greater than 0 and at most 1")
    if args.segment_length <= 0 or args.max_cells < 1:
        parser.error("segment length and max-cells must be positive")

    if args.bbox:
        cells = cells_for_bbox(*args.bbox, degrees=args.tile_degrees)
        cells = expand_cells(cells, args.prefetch_ring, args.tile_degrees)
    else:
        cells = sorted(set(args.cells))
        for value in cells:
            parse_cell(value)

    if len(cells) > args.max_cells:
        parser.error(
            f"request expands to {len(cells)} cells, exceeding --max-cells={args.max_cells}; "
            "use a smaller viewport or raise the cap deliberately"
        )

    endpoints = tuple(args.endpoints or DEFAULT_ENDPOINTS)
    if not endpoints:
        parser.error("at least one Overpass endpoint is required")

    connection = init_db(args.database)
    print(f"Local road database: {args.database.resolve()}")
    print(f"Cells requested: {len(cells)}; tile size: {args.tile_degrees} degrees")
    result = download_cells(
        connection, cells, endpoints, args.tile_degrees, args.delay,
        args.segment_length, args.force
    )
    connection.close()
    print(
        f"Finished. Downloaded: {result['downloaded']}; reused: {result['skipped']}; "
        f"failed: {result['failed']}."
    )
    return 1 if result["failed"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
