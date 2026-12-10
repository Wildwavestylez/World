#!/usr/bin/env python3
"""Validate the incremental road-region catalog."""
from __future__ import annotations

import argparse
import json
from pathlib import Path

DEFAULT_CONFIG = Path("data/roads/regions.json")
ALLOWED_STATUSES = {"planned", "published", "needs_update"}


def validate(data: dict) -> list[str]:
    errors: list[str] = []
    if data.get("schemaVersion") != 1:
        errors.append("schemaVersion must be 1")
    regions = data.get("regions")
    if not isinstance(regions, list) or not regions:
        return errors + ["regions must be a non-empty array"]

    seen_ids: set[str] = set()
    seen_priorities: set[int] = set()
    for index, region in enumerate(regions):
        label = f"regions[{index}]"
        if not isinstance(region, dict):
            errors.append(f"{label} must be an object")
            continue
        region_id = region.get("id")
        if not isinstance(region_id, str) or not region_id or region_id.lower() != region_id:
            errors.append(f"{label}.id must be a non-empty lowercase string")
        elif region_id in seen_ids:
            errors.append(f"duplicate region id: {region_id}")
        else:
            seen_ids.add(region_id)

        if not isinstance(region.get("name"), str) or not region["name"].strip():
            errors.append(f"{label}.name must be a non-empty string")
        if region.get("country") not in {"CZE", "DEU", "AUT"}:
            errors.append(f"{label}.country must be a supported ISO3 code")
        if region.get("status") not in ALLOWED_STATUSES:
            errors.append(f"{label}.status is invalid")

        priority = region.get("priority")
        if not isinstance(priority, int) or priority < 1:
            errors.append(f"{label}.priority must be a positive integer")
        elif priority in seen_priorities:
            errors.append(f"duplicate region priority: {priority}")
        else:
            seen_priorities.add(priority)

        extent = region.get("extent")
        if extent is None:
            if region.get("status") == "published":
                errors.append(f"{label}: published region must have an extent")
            continue
        if not isinstance(extent, dict) or extent.get("type") != "bbox":
            errors.append(f"{label}.extent must be null or a bbox object")
            continue
        bbox = extent.get("bbox")
        if (not isinstance(bbox, list) or len(bbox) != 4
                or not all(isinstance(value, (int, float)) for value in bbox)):
            errors.append(f"{label}.extent.bbox must be [south, west, north, east]")
            continue
        south, west, north, east = bbox
        if not (-90 <= south < north <= 90 and -180 <= west < east <= 180):
            errors.append(f"{label}.extent.bbox coordinates are out of range or reversed")
        if extent.get("status") not in {"provisional", "confirmed"}:
            errors.append(f"{label}.extent.status must be provisional or confirmed")
        if region.get("status") == "published" and extent.get("status") != "confirmed":
            errors.append(f"{label}: published region extent must be confirmed")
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
    print(f"Region catalog valid: {len(data['regions'])} regions")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
