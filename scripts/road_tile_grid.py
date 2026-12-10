"""Geographic grid helpers for viewport-driven road tile requests.

Cell IDs are storage keys only; they do not define game territory boundaries.
"""
from __future__ import annotations

from decimal import Decimal, ROUND_FLOOR
import math


def _decimal_ratio(value: float, degrees: float) -> Decimal:
    return Decimal(str(value)) / Decimal(str(degrees))


def _floor_ratio(value: float, degrees: float) -> int:
    return int(_decimal_ratio(value, degrees).to_integral_value(rounding=ROUND_FLOOR))


def _last_exclusive_index(value: float, degrees: float) -> int:
    ratio = _decimal_ratio(value, degrees)
    floored = int(ratio.to_integral_value(rounding=ROUND_FLOOR))
    return floored - 1 if ratio == floored else floored


def _validate_degrees(degrees: float) -> None:
    if not math.isfinite(degrees) or not 0 < degrees <= 1:
        raise ValueError("degrees must be greater than 0 and at most 1")


def cell_indices(latitude: float, longitude: float, degrees: float = 0.1) -> tuple[int, int]:
    if not math.isfinite(latitude) or not -90 <= latitude <= 90:
        raise ValueError("latitude must be between -90 and 90")
    if not math.isfinite(longitude) or not -180 <= longitude <= 180:
        raise ValueError("longitude must be between -180 and 180")
    _validate_degrees(degrees)
    return _floor_ratio(latitude, degrees), _floor_ratio(longitude, degrees)


def cell_id(lat_index: int, lon_index: int) -> str:
    return f"lat{lat_index}_lon{lon_index}"


def cells_for_bbox(
    south: float, west: float, north: float, east: float, degrees: float = 0.1
) -> list[str]:
    """Return all grid cells intersecting a non-wrapping WGS84 bbox."""
    if not all(math.isfinite(v) for v in (south, west, north, east)):
        raise ValueError("bbox coordinates must be finite")
    if not (-90 <= south < north <= 90):
        raise ValueError("invalid latitude bounds")
    if not (-180 <= west < east <= 180):
        raise ValueError("invalid longitude bounds")
    _validate_degrees(degrees)

    # North/east are exclusive: a bbox ending exactly on a grid edge does not
    # request the next row/column.
    first_lat = _floor_ratio(south, degrees)
    first_lon = _floor_ratio(west, degrees)
    last_lat = _last_exclusive_index(north, degrees)
    last_lon = _last_exclusive_index(east, degrees)

    return [
        cell_id(lat_index, lon_index)
        for lat_index in range(first_lat, last_lat + 1)
        for lon_index in range(first_lon, last_lon + 1)
    ]


def expand_cells(cells: list[str], ring: int, degrees: float = 0.1) -> list[str]:
    """Expand cell IDs by a square neighbor ring, deduplicating results."""
    _validate_degrees(degrees)
    if not isinstance(ring, int) or not 0 <= ring <= 3:
        raise ValueError("ring must be an integer from 0 to 3")
    indices: set[tuple[int, int]] = set()
    for value in cells:
        try:
            lat_part, lon_part = value.split("_")
            if not lat_part.startswith("lat") or not lon_part.startswith("lon"):
                raise ValueError
            lat_index = int(lat_part[3:])
            lon_index = int(lon_part[3:])
        except (ValueError, AttributeError) as exc:
            raise ValueError(f"invalid cell ID: {value}") from exc
        for dlat in range(-ring, ring + 1):
            for dlon in range(-ring, ring + 1):
                indices.add((lat_index + dlat, lon_index + dlon))
    return [
        cell_id(lat_index, lon_index)
        for lat_index, lon_index in sorted(indices)
    ]
