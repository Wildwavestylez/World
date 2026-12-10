#!/usr/bin/env python3
"""Validate the on-demand road coverage configuration."""
from __future__ import annotations

import argparse
import json
from pathlib import Path

DEFAULT_CONFIG = Path("data/roads/coverage.json")


def validate(data: dict) -> list[str]:
    errors: list[str] = []
    if data.get("schemaVersion") != 1:
        errors.append("schemaVersion must be 1")
    if data.get("strategy") != "on-demand-geographic-tiles":
        errors.append("strategy must be on-demand-geographic-tiles")
    if data.get("coordinateSystem") != "WGS84":
        errors.append("coordinateSystem must be WGS84")

    grid = data.get("tileGrid")
    if not isinstance(grid, dict):
        errors.append("tileGrid must be an object")
    else:
        degrees = grid.get("degrees")
        if not isinstance(degrees, (int, float)) or not 0 < degrees <= 1:
            errors.append("tileGrid.degrees must be greater than 0 and at most 1")
        if grid.get("idFormat") != "lat{lat_index}_lon{lon_index}":
            errors.append("tileGrid.idFormat is unsupported")

    policy = data.get("requestPolicy")
    if not isinstance(policy, dict):
        errors.append("requestPolicy must be an object")
    else:
        ring = policy.get("prefetchRing")
        if not isinstance(ring, int) or not 0 <= ring <= 3:
            errors.append("requestPolicy.prefetchRing must be an integer from 0 to 3")
        concurrency = policy.get("maxConcurrentDownloads")
        if not isinstance(concurrency, int) or not 1 <= concurrency <= 4:
            errors.append("requestPolicy.maxConcurrentDownloads must be from 1 to 4")
        for key in ("deduplicateInFlightRequests", "retryTemporaryErrors", "respectRetryAfter"):
            if policy.get(key) is not True:
                errors.append(f"requestPolicy.{key} must be true")

    roads = data.get("roadData")
    if not isinstance(roads, dict):
        errors.append("roadData must be an object")
    else:
        length = roads.get("segmentLengthMeters")
        if not isinstance(length, (int, float)) or not 50 <= length <= 500:
            errors.append("roadData.segmentLengthMeters must be between 50 and 500")
        if roads.get("source") != "OpenStreetMap":
            errors.append("roadData.source must be OpenStreetMap")
        if roads.get("stableSegmentId") != "osm:{country_iso3}:{way_id}:{segment_index}":
            errors.append("roadData.stableSegmentId is unsupported")

    storage = data.get("storage")
    if not isinstance(storage, dict):
        errors.append("storage must be an object")
    elif storage.get("playerSaveDataSeparate") is not True:
        errors.append("player save data must remain separate from road tiles")
    return errors


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG)
    args = parser.parse_args()
    data = json.loads(args.config.read_text(encoding="utf-8"))
    errors = validate(data)
    if errors:
        for error in errors:
            print(f"ERROR: {error}")
        return 1
    print("On-demand road coverage configuration is valid")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
