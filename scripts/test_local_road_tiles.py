import gzip
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

from local_road_tiles import cell_bbox, init_db, make_query, save_cell


class LocalRoadTileTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.db_path = Path(self.temp.name) / "roads.sqlite"
        self.connection = init_db(self.db_path)
        self.addCleanup(self.connection.close)

    def test_cell_bbox_uses_stable_geographic_indices(self):
        bbox = cell_bbox("lat491_lon139", 0.1)
        for actual, expected in zip(bbox, (49.1, 13.9, 49.2, 14.0)):
            self.assertAlmostEqual(actual, expected)

    def test_query_requests_drivable_osm_ways_with_full_geometry(self):
        query = make_query((49.1, 13.9, 49.2, 14.0))
        self.assertIn('["highway"~', query)
        self.assertIn("out geom;", query)
        self.assertIn("(49.10000000,13.90000000,49.20000000,14.00000000)", query)

    def test_save_cell_persists_raw_payload_and_deduplicated_segments(self):
        payload = {
            "elements": [{
                "type": "way",
                "id": 12345,
                "tags": {"highway": "residential", "name": "Test Street"},
                "geometry": [
                    {"lon": 13.9000, "lat": 49.1000},
                    {"lon": 13.9100, "lat": 49.1000},
                ],
            }]
        }
        raw = json.dumps(payload).encode("utf-8")
        bbox = (49.1, 13.9, 49.2, 14.0)

        ways, segments = save_cell(
            self.connection, "lat491_lon139", bbox, payload,
            "https://overpass.example/api/interpreter", raw, 0.1, 200.0
        )
        self.assertEqual(ways, 1)
        self.assertGreater(segments, 0)

        tile = self.connection.execute(
            "SELECT status, way_count, segment_count FROM tiles WHERE cell_id=?",
            ("lat491_lon139",),
        ).fetchone()
        self.assertEqual(tuple(tile), ("ready", 1, segments))

        cached = self.connection.execute(
            "SELECT compressed_payload, sha256 FROM raw_responses WHERE cell_id=?",
            ("lat491_lon139",),
        ).fetchone()
        self.assertEqual(json.loads(gzip.decompress(cached[0])), payload)
        self.assertEqual(len(cached[1]), 64)

        ids = [row[0] for row in self.connection.execute(
            "SELECT segment_id FROM segments ORDER BY segment_id"
        )]
        self.assertEqual(len(ids), len(set(ids)))
        self.assertTrue(all(value.startswith("osm:12345:") for value in ids))

    def test_same_osm_way_is_rebuilt_not_duplicated(self):
        payload = {
            "elements": [{
                "type": "way",
                "id": 77,
                "tags": {"highway": "primary"},
                "geometry": [
                    {"lon": 13.9000, "lat": 49.1000},
                    {"lon": 13.9100, "lat": 49.1000},
                ],
            }]
        }
        raw = json.dumps(payload).encode("utf-8")
        save_cell(self.connection, "lat491_lon139", (49.1, 13.9, 49.2, 14.0),
                  payload, "source-a", raw, 0.1, 200.0)
        first_count = self.connection.execute(
            "SELECT COUNT(*) FROM segments WHERE way_id=77"
        ).fetchone()[0]

        save_cell(self.connection, "lat491_lon140", (49.1, 14.0, 49.2, 14.1),
                  payload, "source-b", raw, 0.1, 200.0)
        second_count = self.connection.execute(
            "SELECT COUNT(*) FROM segments WHERE way_id=77"
        ).fetchone()[0]
        self.assertEqual(first_count, second_count)
        self.assertEqual(
            self.connection.execute("SELECT COUNT(*) FROM ways WHERE way_id=77").fetchone()[0],
            1
        )


if __name__ == "__main__":
    unittest.main()
