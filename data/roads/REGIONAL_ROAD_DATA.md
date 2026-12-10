# Regional road data expansion

The long-term road-data strategy is incremental and region-driven. Do not download
entire countries as the default production workflow. Add one named region at a time,
validate it, publish it, and keep previously published regions intact.

## Initial expansion order

The initial South Bohemian / Šumava sequence is recorded in `regions.json`:

1. Čkyňsko
2. Volyňsko
3. Area around Vlachovo Březí
4. Vimpersko
5. Vacovsko
6. Česticko

The order is a planning sequence, not a claim that the regions have official
administrative boundaries.

## Region definitions

Each region has a stable lowercase ID, display name, country ISO3 code, priority,
status, and a geographic extent. Extents must be reviewed before a production
download. A bounding box is a query envelope, not necessarily the final region
boundary. Where a region shape matters, prefer a curated polygon and clip the
resulting segments to that polygon.

The first Čkyňsko extent is deliberately marked `provisional`. It is only an
initial working envelope around Čkyně and must be confirmed/refined before the
first production download. Future regions have no extent yet; do not infer their
boundaries from their names.

## Incremental publication contract

The regional pipeline must:

- process exactly one requested region per run;
- download only OSM ways intersecting that region's extent;
- split roads into approximately 200 m geometry segments;
- use globally stable OSM-based segment IDs, independent of region ID;
- deduplicate by segment ID when neighboring regions overlap;
- preserve all previously published region files and manifest entries;
- publish a region only after download, parsing, segment validation, and manifest
  checks all pass;
- save partial source downloads so a retry can resume;
- never write player repair state, money, vehicles, garages, or save-game data
  into the static road dataset.

A failed run must not change the published `road-data` branch. A successful run
adds or safely updates only the selected region and retains all other regions.

## Region lifecycle

- `planned`: region is listed but not yet downloaded.
- `downloading`: a workflow run is processing it; this is runtime status, not a
  reason to expose incomplete data to the game.
- `published`: validated geometry is available to the game.
- `needs_update`: optional future state for a region whose OSM snapshot should
  be refreshed.

The published manifest should expose region ID, name, country, extent, update
timestamp, segment count, file list, and source/license metadata. The game should
load only regions/tiles needed around the active play area and cache them locally.

## Relationship to the existing country pipeline

The existing country-wide preparation workflow remains isolated and unchanged
while the regional path is developed. Do not run both publication workflows at
the same time against the `road-data` branch. The regional workflow must merge
with the existing published snapshot rather than replacing it with a partial
regional snapshot.

## OpenStreetMap attribution

Retain visible attribution **© OpenStreetMap contributors** and link to
https://www.openstreetmap.org/copyright wherever the road data is displayed.
OpenStreetMap data is available under the Open Database License (ODbL) 1.0.
Review the ODbL attribution and database-sharing requirements before distributing
a substantially modified database or a public extract.
