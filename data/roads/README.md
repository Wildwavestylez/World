# Road data for World

The live game uses a **phone-first, browser-only road data loader**. It does not need
Python, a localhost helper, SQLite, a public game server, or a cloud backend.

## Runtime on Android and desktop browsers

Open the published game normally through GitHub Pages:

https://wildwavestylez.github.io/World/

The browser-side `road-loader.js`:

- follows the existing single, growing game polygon;
- requests small 0.02° geographic cache cells from OpenStreetMap through Overpass;
- processes requests sequentially, with a 10-second minimum gap;
- pauses when Overpass rate-limits the client and respects the returned
  `Retry-After` where available;
- stores downloaded tile markers and deduplicated OSM ways in IndexedDB;
- reuses cached road data after the browser is closed and reopened;
- splits ways into approximately 200 m stable segments for rendering.

The IndexedDB database is named `world-road-cache`, with `tiles` and `ways`
stores. It belongs to the browser profile and device. Clearing browser site data,
using private browsing, or switching browsers can remove or separate this cache.
The player's existing game save remains separate in LocalStorage.

The first visit needs an internet connection to fetch roads. Previously cached
roads remain available offline, while new geographic areas need a connection.
Overpass is a shared public service: requests are deliberately slow and best-effort.
If the service is unavailable or blocks browser requests, the game still runs but
new road geometry cannot be downloaded until a later retry.

## Geographic grid versus game territory

The game polygon is the one custom gameplay territory and grows according to the
game's own rules. The 0.02° grid is only a technical download/cache index. It does
not define game polygons, administrative boundaries, municipalities, or progression
areas.

## Road data and segment model

- Source: OpenStreetMap via the Overpass API.
- Initial road classes: motorway, trunk, primary, secondary, tertiary, unclassified,
  residential, living_street, and road, including their `_link` variants.
- Complete OSM ways are deduplicated by global OSM way ID in IndexedDB.
- Ways are split into approximately 200 m segments.
- Stable segment IDs use `osm:{way_id}:{segment_index}`.
- Road geometry is source data. Road condition, maintenance history, work orders,
  vehicles, garages, materials, money, and progression belong in the game save.

## Developer-only data preparation

The Python scripts in `scripts/` remain available for controlled bulk-data
experiments and offline dataset preparation. They are **not required** to run the
published game on a phone and are not called by `road-loader.js`.

The manual country-wide workflow downloads country-clipped tiles, deduplicates ways
in SQLite, splits them into segments, and exports gzip-compressed NDJSON:

```bash
python -m pip install requests
python scripts/download_road_data.py --countries CZE DEU AUT
python scripts/prepare_road_data.py --countries CZE DEU AUT
python -m unittest discover -s scripts -p 'test_*.py'
```

The manual GitHub Actions workflow can publish a static snapshot to the
`road-data` branch. That snapshot is not the live mobile cache.

## Configuration

`coverage.json` documents the browser runtime grid, request policy, segment length,
stable IDs, and IndexedDB storage.

## OSM attribution and licensing

Display **© OpenStreetMap contributors** with a link to
https://www.openstreetmap.org/copyright wherever road data is shown. OpenStreetMap
data is available under the Open Database License (ODbL) 1.0. Review attribution and
database-sharing requirements before distributing derived databases or extracts.
