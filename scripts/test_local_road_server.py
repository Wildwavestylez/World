import json
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.request import urlopen

from local_road_server import RoadRequestHandler, RoadTileService


class LocalRoadServerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        database = Path(self.temp.name) / "roads.sqlite"
        self.service = RoadTileService(
            database, 0.1, 0, 0, 200,
            ("https://overpass.example/api/interpreter",)
        )
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), RoadRequestHandler)
        self.server.service = self.service
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.base_url = f"http://127.0.0.1:{self.server.server_port}"

    def test_health_endpoint_is_local_and_responds(self):
        with urlopen(self.base_url + "/health", timeout=3) as response:
            payload = json.loads(response.read())
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["service"], "World local road cache")
        self.assertEqual(payload["tileDegrees"], 0.1)
        self.assertEqual(payload["prefetchRing"], 0)
        self.assertFalse(payload["paused"])

    def test_missing_tile_status_is_reported(self):
        statuses = self.service.get_status(["lat491_lon139"])
        self.assertEqual(statuses[0]["status"], "missing")
        self.assertEqual(statuses[0]["cellId"], "lat491_lon139")

    def test_queued_tiles_are_marked_paused_after_rate_limit(self):
        self.service.states["lat491_lon139"] = "queued"
        self.service.paused = True
        statuses = self.service.get_status(["lat491_lon139"])
        self.assertEqual(statuses[0]["status"], "paused")


if __name__ == "__main__":
    unittest.main()
