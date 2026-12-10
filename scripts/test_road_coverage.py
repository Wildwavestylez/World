import unittest

from validate_road_coverage import validate


def sample():
    return {
        "schemaVersion": 3,
        "strategy": "browser-on-demand-osm-tiles",
        "coordinateSystem": "WGS84",
        "tileGrid": {"degrees": 0.02, "idFormat": "lat{lat_index}_lon{lon_index}"},
        "requestPolicy": {
            "clientSideSequentialRequests": True,
            "minimumRequestGapSeconds": 10,
            "maxNewTilesPerScan": 8,
            "respectRetryAfter": True
        },
        "roadData": {
            "segmentLengthMeters": 200,
            "source": "OpenStreetMap via Overpass API",
            "stableSegmentId": "osm:{way_id}:{segment_index}"
        },
        "storage": {
            "catalog": "IndexedDB",
            "serverRequired": False,
            "desktopHelperRequired": False,
            "playerSaveDataSeparate": True
        }
    }


class RoadCoverageConfigTests(unittest.TestCase):
    def test_valid_mobile_config(self):
        self.assertEqual(validate(sample()), [])

    def test_rejects_server_side_strategy(self):
        data = sample()
        data["strategy"] = "server-queue-cloud-storage"
        self.assertTrue(any("strategy" in error for error in validate(data)))

    def test_rejects_large_tile_size(self):
        data = sample()
        data["tileGrid"]["degrees"] = 5
        self.assertTrue(any("tileGrid.degrees" in error for error in validate(data)))

    def test_requires_sequential_browser_requests(self):
        data = sample()
        data["requestPolicy"]["clientSideSequentialRequests"] = False
        self.assertTrue(any("sequential" in error for error in validate(data)))

    def test_requires_respect_for_rate_limits(self):
        data = sample()
        data["requestPolicy"]["respectRetryAfter"] = False
        self.assertTrue(any("respectRetryAfter" in error for error in validate(data)))

    def test_rejects_required_desktop_helper(self):
        data = sample()
        data["storage"]["desktopHelperRequired"] = True
        self.assertTrue(any("desktopHelperRequired" in error for error in validate(data)))

    def test_keeps_player_saves_separate(self):
        data = sample()
        data["storage"]["playerSaveDataSeparate"] = False
        self.assertTrue(any("player save data" in error for error in validate(data)))


if __name__ == "__main__":
    unittest.main()
