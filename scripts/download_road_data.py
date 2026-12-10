#!/usr/bin/env python3
"""Download OSM road ways from Overpass in resumable geographic tiles.

Raw responses are cached outside the repository by default. Completed tiles are
skipped on the next run, so an interrupted download can safely be resumed.
"""
from __future__ import annotations

import argparse
import gzip
import json
import math
import sys
import time
from pathlib import Path

import requests

DEFAULT_CONFIG = Path("data/roads/countries.json")
DEFAULT_RAW_DIR = Path("../road-source/raw")
DEFAULT_ENDPOINTS = (
    "https://overpass.private.coffee/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
)
HIGHWAY_REGEX = (
    "^(motorway|motorway_link|trunk|trunk_link|primary|primary_link|"
    "secondary|secondary_link|tertiary|tertiary_link|unclassified|"
    "residential|living_street|road)$"
)


def load_config(path: Path) -> dict:
    data = json.loads(path.read_text(encoding="utf-8"))
    if data.get("schemaVersion") != 1 or not data.get("countries"):
        raise ValueError(f"Unsupported or empty country config: {path}")
    return data


def tile_ranges(bbox: list[float], degrees: float):
    south, west, north, east = bbox
    first_x = math.floor(west / degrees)
    last_x = math.ceil(east / degrees)
    first_y = math.floor(south / degrees)
    last_y = math.ceil(north / degrees)
    for iy in range(first_y, last_y):
        for ix in range(first_x, last_x):
            tile_west = ix * degrees
            tile_south = iy * degrees
            yield (
                tile_south,
                tile_west,
                tile_south + degrees,
                tile_west + degrees,
            )


def tile_name(south: float, west: float) -> str:
    return f"{west:+08.2f}_{south:+07.2f}.json.gz"


def make_query(iso: str, bbox: tuple[float, float, float, float]) -> str:
    south, west, north, east = bbox
    return f"""
[out:json][timeout:180];
area["ISO3166-1"="{iso}"]["admin_level"="2"]->.country;
way["highway"~"{HIGHWAY_REGEX}"](area.country)({south},{west},{north},{east});
out geom;
"""


def save_payload(payload: dict, destination: Path) -> int:
    destination.parent.mkdir(parents=True, exist_ok=True)
    temporary = destination.with_suffix(destination.suffix + ".part")
    with temporary.open("wb") as raw:
        with gzip.GzipFile(fileobj=raw, mode="wb", compresslevel=6, mtime=0) as zipped:
            zipped.write(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    temporary.replace(destination)
    return len(payload["elements"])


def download_tile(session: requests.Session, endpoints: tuple[str, ...], iso: str,
                  bbox: tuple[float, float, float, float], destination: Path) -> int:
    query = make_query(iso, bbox)
    last_error = None

    for endpoint_index, endpoint in enumerate(endpoints):
        for attempt in range(3):
            try:
                response = session.post(
                    endpoint,
                    data={"data": query},
                    timeout=(30, 240),
                    headers={
                        "User-Agent": "WorldRoadDataBuilder/1.1 (OpenStreetMap data preparation)",
                        "Accept": "application/json",
                    },
                )

                if response.status_code == 429:
                    retry_after = response.headers.get("Retry-After", "")
                    try:
                        delay = max(60, int(retry_after))
                    except ValueError:
                        delay = 120
                    print(
                        f"  rate limited by {endpoint}; respecting Retry-After for {delay}s",
                        file=sys.stderr,
                    )
                    time.sleep(delay)
                    if attempt < 2:
                        continue
                    raise requests.HTTPError(
                        "Overpass rate limit persisted after waiting; stopping without switching providers",
                        response=response,
                    )

                if response.status_code in (502, 503, 504):
                    raise requests.HTTPError(
                        f"Overpass temporary HTTP {response.status_code}",
                        response=response,
                    )

                response.raise_for_status()
                payload = response.json()
                if payload.get("remark"):
                    raise RuntimeError(
                        f"Overpass returned an incomplete response: {payload['remark']}"
                    )
                elements = payload.get("elements")
                if not isinstance(elements, list):
                    raise RuntimeError("Overpass response has no elements array")
                return save_payload(payload, destination)

            except requests.HTTPError as exc:
                last_error = exc
                status = exc.response.status_code if exc.response is not None else None
                if status not in (502, 503, 504):
                    raise
                if attempt < 2:
                    delay = 5 * (2 ** attempt)
                    print(
                        f"  {endpoint} returned HTTP {status}; retrying in {delay}s",
                        file=sys.stderr,
                    )
                    time.sleep(delay)
            except (requests.RequestException, ValueError, RuntimeError) as exc:
                last_error = exc
                if attempt < 2:
                    delay = 5 * (2 ** attempt)
                    print(
                        f"  {endpoint} failed; retrying in {delay}s: {exc}",
                        file=sys.stderr,
                    )
                    time.sleep(delay)

        if endpoint_index < len(endpoints) - 1:
            print(f"  switching to fallback Overpass endpoint: {endpoints[endpoint_index + 1]}",
                  file=sys.stderr)

    raise RuntimeError(f"Tile failed on all Overpass endpoints: {last_error}") from last_error


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG)
    parser.add_argument("--raw-dir", type=Path, default=DEFAULT_RAW_DIR)
    parser.add_argument("--countries", nargs="+", help="ISO3 codes from countries.json; default: all")
    parser.add_argument("--tile-degrees", type=float)
    parser.add_argument(
        "--endpoint",
        action="append",
        dest="endpoints",
        help="Overpass API endpoint; may be supplied more than once to define failover order",
    )
    parser.add_argument("--delay", type=float, default=2.0,
                        help="minimum pause between Overpass requests")
    parser.add_argument("--force", action="store_true", help="redownload already cached tiles")
    args = parser.parse_args()

    config = load_config(args.config)
    countries = config["countries"]
    selected = args.countries or list(countries)
    unknown = sorted(set(selected) - set(countries))
    if unknown:
        parser.error(f"Unknown country code(s): {', '.join(unknown)}")
    degrees = args.tile_degrees or float(config.get("tileDegrees", 0.5))
    if degrees <= 0 or degrees > 2:
        parser.error("--tile-degrees must be greater than 0 and no more than 2 degrees")

    endpoints = tuple(args.endpoints or DEFAULT_ENDPOINTS)
    if not endpoints:
        parser.error("At least one Overpass endpoint is required")

    session = requests.Session()
    total_new = 0
    total_skipped = 0
    for code in selected:
        country = countries[code]
        tiles = list(tile_ranges(country["bbox"], degrees))
        print(f"{country['name']} ({code}): {len(tiles)} candidate tiles")
        for index, bbox in enumerate(tiles, start=1):
            south, west, north, east = bbox
            destination = args.raw_dir / code.lower() / tile_name(south, west)
            if destination.exists() and destination.stat().st_size > 32 and not args.force:
                total_skipped += 1
                continue
            print(f"  [{index}/{len(tiles)}] S{south:.2f} W{west:.2f} N{north:.2f} E{east:.2f}")
            count = download_tile(session, endpoints, country["iso3166_1"], bbox, destination)
            total_new += 1
            print(f"    saved {count} ways")
            time.sleep(max(0.0, args.delay))

    print(f"Download complete. New tiles: {total_new}; reused cached tiles: {total_skipped}.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
