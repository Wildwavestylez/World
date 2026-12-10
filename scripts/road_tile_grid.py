"""Geographic grid helpers for viewport-driven road tile requests."""
from __future__ import annotations

import math


def cell_indices(latitude: float, longitude: float, degrees: float = 0.1) -> tuple[int, int]:
    if not -90 <= latitude <= 90:
        raise ValueError("latitude must be between -90 and 90")
    if not -180 <= longitude <= 180:
        raise ValueError("longitude must be between -180 and 180")
    if not 0 < degrees <= 1:
        raise ValueError("degrees must be greater than 0 and at most 1")
    return math.floor(latitude / degrees), math.floor(longitude / degrees)


def cell_id(lat_index: int, lon_index: int) -> str:
    return f"lat{lat_index}_lon{lon_index}"


def cells_for_bbox(
    south: float, west: float, north: float, east: float, degrees: float = 0.1
) -> list[str]:
    """Return all grid cells intersecting a non-wrapping WGS84 bbox."""
    if not (-90 <= south < north <= 90):
        raise ValueError("invalid latitude bounds")
    if not (-180 <= west < east <= 180):
        raise ValueError("invalid longitude bounds")
    if not 0 < degrees <= 1:
        raise ValueError("degrees must be greater than 0 and at most 1")

    # Treat north/east as exclusive so a viewport ending exactly on a cell edge
    # does not unnecessarily request the next row/column.
    last_lat = math.floor(math.nextafter(north, -math.inf) / degrees)
    last_lon = math.floor(math.nextafter(east, -math.inf) / degrees)
    first_lat = math.floor(south / degrees)
    first_lon = math.floor(west / degrees)

    return [
        cell_id(lat_index, lon_index)
        for lat_index in range(first_lat, last_lat + 1)
        for lon_index in range(first_lon, last_lon + 1)
    ]


def expand_cells(cells: list[str], ring: int, degrees: float = 0.1) -> list[str]:
    """Expand a list of cell IDs by a square neighbor ring, deduplicating results."""
    if not isinstance(ring, int) or not 0 <= ring <= 3:
        raise ValueError("ring must be an integer from 0 to 3")
    indices: set[tuple[int, int]] = set()
    for value in cells:
        try:
            lat_part, lon_part = value.split("_")
            lat_index = int(lat_part.removeprefix("lat"))
            lon_index = int(lon_part.removeprefix("lon"))
        except (ValueError, AttributeError) as exc:
            raise ValueError(f"invalid cell ID: {value}") from exc
        for dlat in range(-ring, ring + 1):
            for dlon in range(-ring, ring + 1):
                indices.add((lat_index + dlat, lon_index + dlon))
    return [
        cell_id(lat_index, lon_index)
        for lat_index, lon_index in sorted(indices)
    ]
