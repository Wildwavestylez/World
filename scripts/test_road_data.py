import unittest

from prepare_road_data import haversine, split_way, tile_key


class RoadDataGeometryTests(unittest.TestCase):
    def test_long_way_is_split_into_approximately_200m_segments(self):
        parts = list(split_way([[0.0, 0.0], [0.004, 0.0]], 200.0))
        self.assertEqual(len(parts), 3)
        lengths = [length for _, length in parts]
        self.assertAlmostEqual(lengths[0], 200.0, delta=0.1)
        self.assertAlmostEqual(lengths[1], 200.0, delta=0.1)
        self.assertGreater(lengths[2], 40.0)
        self.assertLess(lengths[2], 50.0)
        self.assertTrue(all(length <= 200.1 for length in lengths))

    def test_adjacent_segments_share_their_boundary_point(self):
        parts = list(split_way([[0.0, 0.0], [0.005, 0.0]], 200.0))
        for previous, current in zip(parts, parts[1:]):
            self.assertEqual(previous[0][-1], current[0][0])

    def test_short_way_is_not_discarded(self):
        parts = list(split_way([[0.0, 0.0], [0.0005, 0.0]], 200.0))
        self.assertEqual(len(parts), 1)
        self.assertGreater(parts[0][1], 50.0)
        self.assertLess(parts[0][1], 60.0)

    def test_tile_assignment_handles_negative_longitude(self):
        self.assertEqual(tile_key(-0.1, 49.9, 0.5), (-0.5, 49.5))
        self.assertEqual(tile_key(13.2, 49.9, 0.5), (13.0, 49.5))

    def test_haversine_uses_meter_units(self):
        self.assertGreater(haversine((0.0, 0.0), (0.001, 0.0)), 100.0)
        self.assertLess(haversine((0.0, 0.0), (0.001, 0.0)), 115.0)


if __name__ == "__main__":
    unittest.main()
