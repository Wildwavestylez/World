# Browser-based on-demand road data

## Purpose

The game uses one continuous, custom game polygon. It expands according to the
game's own rules. Road geometry is loaded gradually as the polygon reaches new
geographic areas.

The 0.02° grid is only a technical cache/storage index. It does not create game
territories, administrative units, municipalities, or progression boundaries.

## Phone-first architecture

- The published game runs directly in a modern mobile or desktop browser.
- No Python process, localhost helper, SQLite runtime, Worker, D1, R2, cloud queue,
  public game server, or multiplayer infrastructure is required.
- `road-loader.js` fetches missing OSM road ways through the public Overpass API.
- Requests are sequential, with a minimum 10-second gap between requests.
- HTTP 429 responses trigger a pause; the loader does not try another endpoint to
  evade a rate limit.
- Tile completion markers and deduplicated full OSM ways are stored in IndexedDB.
- IndexedDB persists across ordinary browser restarts on the same device/profile.
- Player road condition, repairs, vehicles, materials, money, and progression remain
  separate from immutable OSM source geometry in the game save.

## Geographic cache grid

The current grid is 0.02° × 0.02°. Stable IDs use
`lat{lat_index}_lon{lon_index}`. The loader finds cache cells intersecting the
current game polygon and queues a bounded number at a time. The grid is a data
download detail only; the custom game polygon remains the only gameplay territory.

## Browser download flow

1. On startup, the loader opens IndexedDB and restores cached tile markers and OSM ways.
2. It inspects the current game polygon.
3. Missing cache cells are queued, up to eight new cells per scan.
4. Requests run one at a time with a minimum 10-second gap.
5. The loader fetches OSM highway ways with geometry from Overpass.
6. Ways are deduplicated by OSM way ID and persisted in IndexedDB.
7. Ways are split into approximately 200 m segments with stable IDs
   `osm:{way_id}:{segment_index}`.
8. Road geometry is drawn only when the segment midpoint is inside the current
   game polygon.
9. On later visits, cached geometry is restored without downloading the same tile again.

The cache belongs to the browser profile. Clearing site data, private browsing, or
switching browsers may remove or isolate it. Previously cached geometry can be
displayed offline; new cells require an internet connection.

## Reliability and provider policy

Overpass is a shared best-effort public service. The browser requests data slowly,
sequentially, and pauses when rate-limited. Browser CORS policy or provider outages
may prevent new data from loading; the rest of the game remains usable. The game
must not hammer the service or rotate endpoints to bypass a rate limit.

For larger future extraction needs, a separately prepared regional OSM extract may
be considered. Do not introduce cloud infrastructure unless the project later has
a real requirement for it.

## Developer-only preparation tools

The Python scripts in `scripts/` are retained for offline bulk preparation,
dataset experiments, and tests. They are not part of the published phone runtime.

## OSM attribution and licensing

Display **© OpenStreetMap contributors** with a link to
https://www.openstreetmap.org/copyright wherever road data is shown. OSM data is
available under the Open Database License (ODbL) 1.0. Review attribution and
database-sharing requirements before distributing derived databases or extracts.
