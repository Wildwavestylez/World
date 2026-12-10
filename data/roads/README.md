# Road data for World

This directory contains two separate road-data workflows:

1. **Local on-demand runtime data** for the single-player game. The game area is
   covered gradually as the player's one growing game polygon expands. Missing
   geographic cells are downloaded to a local SQLite database and reused on revisits.
2. **Manual country-wide preparation** for offline experiments and dataset checks.
   This workflow remains separate and does not power the local runtime.

The geographic cells described below are only a technical storage/cache grid. They
are not game territories, and they do not split the growing game polygon.

## Local on-demand road tiles

Python 3.10+ and `requests` are required. The game talks to a small helper bound only
to `127.0.0.1`; this is a local process, not a public/cloud server. Start it before
opening the game:

```bash
python -m pip install requests
python scripts/local_road_server.py
```

Then open the game's `index.html` (or its GitHub Pages version). The browser-side
`road-loader.js` reads the bounds of the existing growing polygon, asks the helper
for missing geographic cells, and renders ready road segments inside that same
polygon. The browser never contacts Overpass directly.

For manual testing without the game, the downloader can also be run directly:

```bash
# Download one requested viewport (no extra prefetch ring by default):
python scripts/local_road_tiles.py --bbox 49.10 13.90 49.20 14.00 --prefetch-ring 0

# Or request exact cells:
python scripts/local_road_tiles.py --cells lat491_lon139 lat491_lon140

# Run the local tests:
python -m unittest discover -s scripts -p 'test_*.py'
```

By default, the local database is written to `../road-data/local-roads.sqlite`,
outside the Git repository. It contains:

- a tile catalog with `missing`/`ready`/`error` state and source metadata;
- compressed raw Overpass responses and SHA-256 checksums;
- deduplicated complete OSM ways;
- repairable road segments of approximately 200 m, with stable IDs;
- a separate geometry store, not mixed with player repairs, vehicles, money, or saves.

The downloader is sequential, uses low request volume, retries temporary errors,
uses a fallback endpoint only for temporary failures, and respects HTTP 429
`Retry-After` rather than switching providers to bypass a rate limit. Ready cells are
skipped on later runs. A failed refresh does not replace a previously ready cell.

The first version is a **local downloader and persistent data store**. It is not yet
connected to `index.html`; game-side viewport detection, tile loading, and rendering
are a separate integration step. The game must never make direct Overpass requests.

## Road data and segment model

- Source: OpenStreetMap.
- Initial road classes: motorway, trunk, primary, secondary, tertiary, unclassified,
  residential, living_street, and road, including their `_link` variants where
  applicable.
- Each complete OSM way is deduplicated by its global OSM way ID.
- Ways are split into approximately 200 m segments.
- A segment is assigned to the geographic cell containing its midpoint.
- Stable local runtime segment IDs use `osm:way-id:segment-index`.
- Road geometry is immutable source data. Road condition, maintenance history,
  work orders, vehicles, garages, materials, and money belong in the game save.

## Manual country-wide preparation

The older bulk workflow downloads country-clipped 0.5° tiles for countries listed in
`countries.json`, deduplicates ways in SQLite, splits them into segments, and exports
gzip-compressed NDJSON. It is retained for controlled experiments and offline
dataset validation; it is not the runtime loader.

```bash
python -m pip install requests
python scripts/download_road_data.py --countries CZE DEU AUT
python scripts/prepare_road_data.py --countries CZE DEU AUT
```

Raw source files and the staging database default to `../road-source`, outside the
repository. Prepared output is written to `road-output/`.

The manual GitHub Actions workflow can publish a complete static snapshot to the
`road-data` branch. That branch is not the local runtime database and must not be
treated as a live tile service.

## Configuration

`coverage.json` defines the local grid size, prefetch ring, sequential request policy,
segment length, stable ID format, and local SQLite paths. The 0.1° grid is an initial
engineering choice to benchmark; changing it later must preserve deterministic
segment assignment and cache migration rules.

`countries.json` applies only to the separate country-wide bulk workflow.

## OSM attribution and licensing

Display **© OpenStreetMap contributors** with a link to
https://www.openstreetmap.org/copyright wherever the road data is shown. OpenStreetMap
data is available under the Open Database License (ODbL) 1.0. Review attribution and
database-sharing requirements before distributing derived databases or extracts.
