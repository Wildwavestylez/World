#!/usr/bin/env python3
"""Validate the phone-first browser road coverage configuration."""
from __future__ import annotations

import argparse
import json
from pathlib import Path

DEFAULT_CONFIG = Path("data/roads/coverage.json")


def validate(data: dict) -> list[str]:
    errors: list[str] = []
    if data.get("schemaVersion") != 3:
        errors.append("schemaVersion must be 3")
    if data.get("strategy") != "browser-on-demand-osm-tiles":
        errors.append("strategy must be browser-on-demand-osm-tiles")
    if data.get("coordinateSystem") != "WGS84":
        errors.append("coordinateSystem must be WGS84")

    grid = data.get("tileGrid")
    if not isinstance(grid, dict):
        errors.append("tileGrid must be an object")
    else:
        degrees = grid.get("degrees")
        if not isinstance(degrees, (int, float)) or not 0 < degrees <= 0.1:
            errors.append("tileGrid.degrees must be greater than 0 and at most 0.1")
        if grid.get("idFormat") != "lat{lat_index}_lon{lon_index}":
            errors.append("tileGrid.idFormat is unsupported")

    policy = data.get("requestPolicy")
    if not isinstance(policy, dict):
        errors.append("requestPolicy must be an object")
    else:
        if policy.get("clientSideSequentialRequests") is not True:
            errors.append("browser requests must be sequential")
        gap = policy.get("minimumRequestGapSeconds")
        if not isinstance(gap, (int, float)) or gap < 1:
            errors.append("minimumRequestGapSeconds must be at least 1")
        batch = policy.get("maxNewTilesPerScan")
        if not isinstance(batch, int) or not 1 <= batch <= 50:
            errors.append("maxNewTilesPerScan must be from 1 to 50")
        if policy.get("respectRetryAfter") is not True:
            errors.append("respectRetryAfter must be true")

    roads = data.get("roadData")
    if not isinstance(roads, dict):
        errors.append("roadData must be an object")
    else:
        length = roads.get("segmentLengthMeters")
        if not isinstance(length, (int, float)) or not 50 <= length <= 500:
            errors.append("roadData.segmentLengthMeters must be between 50 and 500")
        if roads.get("source") != "OpenStreetMap via Overpass API":
            errors.append("roadData.source must be OpenStreetMap via Overpass API")
        if roads.get("stableSegmentId") != "osm:{way_id}:{segment_index}":
            errors.append("roadData.stableSegmentId is unsupported")

    storage = data.get("storage")
    if not isinstance(storage, dict):
        errors.append("storage must be an object")
    else:
        if storage.get("catalog") != "IndexedDB":
            errors.append("storage.catalog must be IndexedDB")
        if storage.get("serverRequired") is not False:
            errors.append("storage.serverRequired must be false")
        if storage.get("desktopHelperRequired") is not False:
            errors.append("storage.desktopHelperRequired must be false")
        if storage.get("playerSaveDataSeparate") is not True:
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
    print("Browser road coverage configuration is valid")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
