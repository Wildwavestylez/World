import unittest

from validate_road_coverage import validate


def sample():
    return {
        "schemaVersion": 2,
        "strategy": "local-on-demand-geographic-tiles",
        "coordinateSystem": "WGS84",
        "tileGrid": {"degrees": 0.1, "idFormat": "lat{lat_index}_lon{lon_index}"},
        "requestPolicy": {
            "prefetchRing": 1,
            "maxConcurrentDownloads": 1,
            "maxCellsPerRun": 100,
            "deduplicateInFlightRequests": True,
            "retryTemporaryErrors": True,
            "respectRetryAfter": True
        },
        "roadData": {
            "segmentLengthMeters": 200,
            "source": "OpenStreetMap",
            "stableSegmentId": "osm:{way_id}:{segment_index}"
        },
        "storage": {
            "catalog": "local-sqlite",
            "rawSourceCache": "compressed-in-sqlite",
            "playerSaveDataSeparate": True
        }
    }


class RoadCoverageConfigTests(unittest.TestCase):
    def test_valid_config(self):
        self.assertEqual(validate(sample()), [])

    def test_rejects_server_side_strategy(self):
        data = sample()
        data["strategy"] = "server-queue-cloud-storage"
        self.assertTrue(any("strategy" in error for error in validate(data)))

    def test_rejects_large_tile_size(self):
        data = sample()
        data["tileGrid"]["degrees"] = 5
        self.assertTrue(any("tileGrid.degrees" in error for error in validate(data)))

    def test_requires_request_deduplication(self):
        data = sample()
        data["requestPolicy"]["deduplicateInFlightRequests"] = False
        self.assertTrue(any("deduplicateInFlightRequests" in error for error in validate(data)))

    def test_requires_sequential_local_downloads(self):
        data = sample()
        data["requestPolicy"]["maxConcurrentDownloads"] = 2
        self.assertTrue(any("maxConcurrentDownloads" in error for error in validate(data)))

    def test_keeps_player_saves_separate(self):
        data = sample()
        data["storage"]["playerSaveDataSeparate"] = False
        self.assertTrue(any("player save data" in error for error in validate(data)))


if __name__ == "__main__":
    unittest.main()
