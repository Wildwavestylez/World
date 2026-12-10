# Road data for World

This directory defines the source configuration and preparation workflow for the
road-maintenance layer. The initial coverage is Czechia (CZE), Germany (DEU), and
Austria (AUT); additional countries can be added in `countries.json` without
changing the downloader or segmenter.

## Runtime coverage strategy

The intended game runtime is **on-demand geographic tile loading**, not a predefined
country or named-region rollout. See [REGIONAL_ROAD_DATA.md](REGIONAL_ROAD_DATA.md)
and [coverage.json](coverage.json). The game requests only grid cells intersecting
its current viewport plus a small prefetch ring; a server-side queue obtains missing
OSM geometry and stores validated tiles persistently. The 0.5° country workflow
below is retained only as a manual bulk-preparation experiment/fallback and is not
the runtime tile service.

## Design

- Overpass API is used only by the manual data-preparation workflow, never by the
  running game.
- The downloader requests country-clipped 0.5° tiles and caches each raw response
  outside the repository. Completed tiles are skipped on subsequent runs, so
  interrupted downloads can be resumed.
- Country boundaries are selected by their OSM `ISO3166-1` tag and admin level 2.
- Included road classes are motorway and motorway_link, trunk and trunk_link,
  primary and primary_link, secondary and secondary_link, tertiary and
  tertiary_link, unclassified, residential, living_street, and road. Paths,
  tracks, cycleways, footways, bridleways, and service roads are omitted, keeping
  the layer focused on the drivable network.
- The preparation step deduplicates OSM ways with SQLite, splits each way into
  approximately 200 m segments, and assigns each segment to the tile containing
  its midpoint.
- Output is deterministic gzip-compressed NDJSON. Each segment has a stable key
  in the form `osm:ISO3:way-id:segment-index`.
- Road geometry is separate from player maintenance state. Red/orange/green
  status, repair timestamps, vehicles, garages, and money must remain in the
  game's save data and must never be written into these static source tiles.

## Initial countries and adding more

Edit `countries.json` and add a country entry containing:

- `name`: display name
- `iso3166_1`: two-letter ISO code used by the OSM country boundary relation
- `folder`: short lowercase output folder
- `bbox`: `[south, west, north, east]` in WGS84 degrees

The bounding box only limits which tiles are requested; the OSM country area filter
keeps ways inside the selected country. Then run the workflow with the added ISO3
code. Keep tile size at 0.5° initially; smaller tiles can be selected for countries
or regions where Overpass responses become too large.

## Local preparation

Python 3.10+ and `requests` are required for downloading. The preparation step uses
only the Python standard library.

```bash
python -m pip install requests
python scripts/download_road_data.py --countries CZE DEU AUT
python scripts/prepare_road_data.py --countries CZE DEU AUT
python -m unittest discover -s scripts -p 'test_*.py'
```

Defaults keep raw Overpass responses and the SQLite staging database in
`../road-source`, outside the repository. Prepared files are written to
`road-output/`.

The downloader is deliberately sequential and pauses between requests. It uses
multiple global Overpass instances in failover order, retries temporary server
errors, and respects HTTP 429 Retry-After responses rather than bypassing rate
limits. Completed tiles are cached and reused. GitHub Actions saves the partial
cache even when a run fails, so a later run can resume instead of starting over.
Do not increase concurrency or remove the delay to force faster bulk downloads.
Public Overpass instances are best-effort shared services; for recurring large-scale
production extraction, prefer regional OSM extracts or a dedicated provider.

## GitHub Actions

`.github/workflows/prepare-road-data.yml` is manual-only. It downloads and
prepares the selected countries, then publishes the manifest and compressed tiles
to the `road-data` branch. The workflow does not modify `main` or the game.
GitHub Actions caches raw Overpass tiles between runs, including interrupted runs,
allowing later runs to reuse already downloaded tiles instead of querying them again.

The `road-data` branch is a complete static data snapshot: each workflow run
replaces its contents with the countries selected for that run. When adding a
country, include all countries that should remain published in the same
`countries` input (for example, `CZE DEU AUT FRA`), not just the newly added
country. The Actions cache can reuse previously downloaded raw tiles, so including
existing countries does not necessarily mean querying Overpass again.

A future game loader can fetch the manifest and only the geographic tiles
intersecting the visible map or active game area. The existing game has not yet
been connected to this dataset; this preparation is intentionally isolated until
the format and coverage are verified.

## Attribution and licensing

The source is OpenStreetMap. Retain the visible attribution
**© OpenStreetMap contributors** and link to
https://www.openstreetmap.org/copyright wherever the road data is displayed.
OpenStreetMap data is available under the Open Database License (ODbL) 1.0.
Review the ODbL attribution and database-sharing requirements before distributing
a substantially modified database or a public extract.

## Safety checks before the first full run

1. Start with one country and inspect the raw tile count and Overpass response sizes.
2. Confirm that country-area queries return valid results for all three ISO codes.
3. Check that no tile is truncated or missing its `elements` array.
4. Compare the segment count and compressed size with expectations before adding
   more countries.
5. Keep the original raw cache until the prepared output has been validated.
