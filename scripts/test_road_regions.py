import unittest

from validate_road_regions import validate


def sample():
    return {
        "schemaVersion": 1,
        "regions": [{
            "id": "ckyne",
            "name": "Čkyňsko",
            "country": "CZE",
            "status": "planned",
            "priority": 1,
            "extent": {
                "type": "bbox",
                "bbox": [49.0, 13.0, 49.2, 13.4],
                "status": "provisional"
            }
        }]
    }


class RegionCatalogTests(unittest.TestCase):
    def test_valid_provisional_region(self):
        self.assertEqual(validate(sample()), [])

    def test_duplicate_ids_are_rejected(self):
        data = sample()
        data["regions"].append(dict(data["regions"][0], priority=2))
        self.assertTrue(any("duplicate region id" in e for e in validate(data)))

    def test_reversed_bbox_is_rejected(self):
        data = sample()
        data["regions"][0]["extent"]["bbox"] = [49.2, 13.0, 49.0, 13.4]
        self.assertTrue(any("coordinates" in e for e in validate(data)))

    def test_published_region_requires_confirmed_extent(self):
        data = sample()
        data["regions"][0]["status"] = "published"
        self.assertTrue(any("must be confirmed" in e for e in validate(data)))

    def test_unpublished_planned_region_may_have_no_extent(self):
        data = sample()
        data["regions"][0]["extent"] = None
        self.assertEqual(validate(data), [])


if __name__ == "__main__":
    unittest.main()
