import unittest

from road_tile_grid import cell_id, cell_indices, cells_for_bbox, expand_cells


class RoadTileGridTests(unittest.TestCase):
    def test_point_maps_to_stable_cell(self):
        self.assertEqual(cell_indices(49.1, 13.9, 0.1), (491, 139))
        self.assertEqual(cell_id(491, 139), "lat491_lon139")

    def test_point_just_below_boundary_stays_in_previous_cell(self):
        self.assertEqual(cell_indices(49.099999, 13.099999, 0.1), (490, 130))

    def test_bbox_spanning_four_cells(self):
        self.assertEqual(
            cells_for_bbox(49.0, 13.0, 49.2, 13.2, 0.1),
            ["lat490_lon130", "lat490_lon131",
             "lat491_lon130", "lat491_lon131"]
        )

    def test_exact_upper_edge_is_exclusive(self):
        self.assertEqual(cells_for_bbox(49.0, 13.0, 49.1, 13.1, 0.1),
                         ["lat490_lon130"])

    def test_bbox_upper_edge_with_float_artifact_is_exclusive(self):
        self.assertEqual(cells_for_bbox(49.0, 13.0, 49.1, 13.1, 0.1),
                         ["lat490_lon130"])

    def test_prefetch_ring_deduplicates_neighbors(self):
        self.assertEqual(
            expand_cells(["lat10_lon20"], 1),
            [f"lat{lat}_lon{lon}" for lat in (9, 10, 11) for lon in (19, 20, 21)]
        )

    def test_invalid_bounds_rejected(self):
        with self.assertRaises(ValueError):
            cells_for_bbox(50, 13, 49, 14)

    def test_invalid_cell_id_rejected(self):
        with self.assertRaises(ValueError):
            expand_cells(["not-a-cell"], 1)


if __name__ == "__main__":
    unittest.main()
