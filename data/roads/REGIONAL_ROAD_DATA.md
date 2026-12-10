# Local on-demand road data

## Purpose

The game uses one continuous game polygon. That polygon is already part of
`Wildwavestylez/World/index.html` and expands over the course of the story.

Road data must grow with the game area without downloading all of Europe in advance.
The player sees and restores an expanding geographic area; the local road database
fills in missing map cells as needed and reuses them on revisits.

**Important distinction:** the game polygon is the one growing gameplay territory.
The 0.1° geographic grid below is only a technical cache/storage index. It does not
create separate game polygons, game regions, administrative units, or progression
boundaries. All gameplay takes place inside the single growing polygon.

## Local-first architecture

- Single-player; no multiplayer or public backend is required.
- The game reads road geometry from a local SQLite database.
- A local Python downloader fetches only missing geographic cells from OpenStreetMap
  through Overpass.
- Raw responses are compressed and retained in SQLite for traceability and recovery.
- Complete OSM ways are deduplicated by global OSM way ID.
- Ways are split into approximately 200 m repairable segments.
- Segments are assigned deterministically to a geographic cache cell by midpoint.
- Player state (condition, repairs, work orders, vehicle state, materials, money and
  progress) is stored separately from source road geometry.

No Worker, D1, R2, cloud queue, public API endpoint, or server-side runtime is part
of this design.

## Geographic cache grid

The initial grid size is 0.1° × 0.1°, configured in `coverage.json`. A viewport
bounding box is converted to stable IDs such as `lat491_lon139`. A configurable
neighbor ring is included as prefetch so roads near the visible map edge can be
available before the player reaches them.

Grid cells are not game areas. The game polygon may grow across any number of cells,
and cell boundaries must never affect the story, territory progression, or
restoration rules.

The initial 0.1° size is an engineering starting point. Benchmark actual response
sizes and map performance before changing it.

## Local download flow

1. The game obtains its visible map bounds and passes the bounding box to the local
   tile-loading layer.
2. The loader converts the bounds plus prefetch ring into cell IDs.
3. It checks the SQLite tile catalog.
4. Cells already marked `ready` are loaded from the local database without contacting
   Overpass.
5. Missing cells are queued locally and downloaded sequentially.
6. Each response is validated for a complete `elements` array and absence of an
   Overpass error/truncation remark.
7. Raw response bytes are compressed, checksummed, and saved in SQLite.
8. Complete ways are deduplicated; stable segments are generated and indexed.
9. A cell is marked `ready` only after its data has been stored successfully.
10. If a download fails, its status remains retryable. A previously ready tile is
    never replaced by a failed refresh.

The local helper is started with:

```bash
python -m pip install requests
python scripts/local_road_server.py
```

It binds only to `127.0.0.1:8765`. The game-side `road-loader.js` reads the bounds of
the existing growing polygon, asks the helper for missing cells, polls their status,
and loads ready segments for display. The browser never queries Overpass. The helper
uses a background sequential worker and a local SQLite database. Its API is limited
to local status, request, and segment-read operations.

For direct command-line testing, `scripts/local_road_tiles.py` also accepts a
viewport using `--bbox SOUTH WEST NORTH EAST` or explicit cell IDs using `--cells`.
The default database path is `../road-data/local-roads.sqlite`, outside the Git
repository. The downloader has a per-run cell cap, sequential requests, a delay
between successful requests, temporary error retries, endpoint failover, and strict
HTTP 429 Retry-After handling.

## OSM ways and tile boundaries

Overpass returns the complete geometry of ways intersecting a requested bounding
box. The complete way is stored and segmented consistently, so a road crossing a
cache-cell boundary retains the same OSM way ID and segment indexes when another
cell is downloaded.

Each local runtime segment ID is `osm:{way_id}:{segment_index}`. OSM way IDs are
globally unique, so the ID does not depend on which cell or country was requested.
A segment is assigned to the cell containing its midpoint. Adjacent cell requests
may encounter the same way; SQLite upserts and segment rebuilding prevent duplicate
repairable segments.

Routing across a cell boundary must request the neighboring cell when it is not
already cached. The game polygon remains continuous regardless of cache boundaries.

## Local SQLite model

- `tiles`: cell bounds, status, download time, source endpoint, counts, and error.
- `raw_responses`: compressed raw Overpass payload, SHA-256 checksum, and timestamp.
- `ways`: deduplicated complete OSM way geometry and tags.
- `segments`: stable segment ID, owning cache cell, OSM way ID, segment index,
  highway class, length, and coordinates.

The road geometry database is a source-data cache. It must not contain the player's
repair condition, maintenance history, vehicles, garages, money, or save progress.

## Reliability and provider policy

Overpass is a shared best-effort public service. The downloader must remain
sequential, use a descriptive User-Agent, pause between requests, retry only
temporary failures, and respect HTTP 429 Retry-After. A rate limit is a hard stop;
the downloader must not switch providers to evade it. Previously downloaded valid
cells remain usable offline.

For larger future extraction needs, a separately downloaded regional OSM extract
may be considered. Do not introduce cloud infrastructure unless the project later
has a real requirement for it.

## Implementation stages

1. Geographic grid helpers and deterministic cell IDs.
2. Local SQLite catalog, raw response cache, OSM way deduplication, and segment store.
3. Local downloader with bounded requests and retry/failover behavior.
4. Automated tests for grid edges, tile persistence, deduplication, and failures.
5. Game integration: detect viewport bounds, read ready cells, request missing cells,
   and render roads inside the existing single growing polygon.
6. Store player road condition and repair history in the separate game save.

The downloader and database are the first data foundation. They do not yet mean the
live `index.html` automatically loads or renders the tiles; that integration remains
a distinct step.

## OSM attribution and licensing

Display **© OpenStreetMap contributors** with a link to
https://www.openstreetmap.org/copyright wherever the road data is shown. OSM data is
available under the Open Database License (ODbL) 1.0. Review attribution and database
sharing requirements before distributing derived databases or extracts.
