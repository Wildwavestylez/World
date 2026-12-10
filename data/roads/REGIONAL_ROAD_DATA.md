# On-demand road data coverage

## Goal

World must not require a predefined list of cities, districts, regions, or countries.
Road coverage grows automatically from the geographic area the player actually opens
and explores. A player may travel continuously from Příbram through South Bohemia to
Passau; the same mechanism works everywhere without manually defining those places.

## Core model: geographic tiles, not named regions

The game viewport (plus a small configurable prefetch margin) is converted into
geographic grid-cell IDs. The grid is an internal storage and request mechanism only.
It does not represent administrative regions and must never require a curated list
of named areas.

Initial grid size is configured in `coverage.json` (0.1° × 0.1°). This is a starting
value to benchmark, not a permanent constraint. The grid may later be changed to a
Web Mercator tile scheme or another cell size if performance tests justify it.

## Runtime request flow

1. The game calculates the cells intersecting the visible map and its prefetch ring.
2. It asks the road-data service for the status of those cell IDs in one batched request.
3. Cells already published are returned from persistent storage/cache.
4. Missing cells are enqueued server-side. The client never calls Overpass directly.
5. The queue deduplicates identical in-flight cell requests, limits concurrency, and
   respects provider rate limits and Retry-After.
6. A worker obtains OSM road geometry for the missing cell, validates the response,
   clips/assigns geometry consistently, splits it into approximately 200 m segments,
   and deduplicates stable OSM segment IDs.
7. The completed cell is written to persistent storage and then marked available in
   the tile index. Publication is atomic: incomplete data is never exposed as ready.
8. The game receives the ready tile and caches it locally. Revisiting the same place
   does not trigger another source download.

## Tile boundaries and road continuity

A road can cross multiple cells. The downloader must request a small geometry buffer
around cell boundaries or retrieve complete OSM ways intersecting the cell, then
assign each output segment deterministically to one canonical cell (for example by
segment midpoint). Adjacent cells must share stable segment IDs and must not create
duplicate repairable road segments. Routing must be able to fetch neighboring cells
when a route crosses a cell boundary.

## Persistence and data separation

- The tile index stores cell ID, status, source snapshot/update time, segment count,
  checksum, storage key, and error/retry metadata.
- Raw provider responses are cached server-side to support safe retries.
- Published road geometry is stored independently from player state. Player repair
  condition, repair timestamps, vehicles, garages, money, and saves remain in the
  existing game save system.
- Prefer object storage (for example R2 or equivalent) for immutable compressed tile
  files and a small database for the tile index and download queue. Do not use the
  Git repository or a force-replaced branch as the runtime tile store.
- A failed download or validation leaves the cell missing/retryable and must not
  overwrite an already published valid cell.

## Provider and reliability policy

Overpass is a possible initial source, but it is a shared best-effort service, not a
guaranteed production backend. The server worker must enforce low concurrency,
request batching, backoff, caching, and provider terms. If usage grows or public
instances continue to fail, replace the upstream source with regional extracts or
a licensed/dedicated OSM data provider without changing the game-facing tile API.
Never let every client independently query public Overpass instances.

## Game-facing service contract (planned)

- `POST /api/roads/tiles/status`: accepts a bounded list of cell IDs and returns
  each cell as `ready`, `queued`, `downloading`, or `missing`.
- `POST /api/roads/tiles/request`: enqueues missing cells idempotently; returns
  current statuses. It must enforce per-user/IP and global quotas.
- `GET /api/roads/tiles/{cellId}`: serves a published compressed NDJSON tile,
  with checksum/version metadata and cache headers.
- Optional server-sent events or polling can notify clients when queued cells become
  ready. The first implementation can use bounded polling.

These are design contracts, not deployed endpoints. Authentication, quotas, storage
provider, and backend runtime must be selected and tested before enabling requests
from the live game.

## Validation and rollout

1. Implement grid math and unit tests independently of the game.
2. Implement server-side tile index, queue, and atomic publication.
3. Test one small cell in a staging environment; verify retry, duplicate request,
   boundary continuity, and persistent reload.
4. Add viewport detection and a local client cache behind a feature flag.
5. Expand gradually; monitor provider errors, queue depth, tile sizes, and cost.
6. Only then enable the feature in the live game.

## Existing bulk workflow

The existing manual country-wide workflow remains isolated for experiments and
fallbacks. It must not publish over the on-demand tile store or replace the runtime
catalog. No live game code or player saves are changed by this design groundwork.

## Attribution and licensing

Display **© OpenStreetMap contributors** with a link to
https://www.openstreetmap.org/copyright wherever the road data is shown. OSM data is
available under the Open Database License (ODbL) 1.0. Review attribution and database
sharing requirements before distributing derived databases or extracts.
