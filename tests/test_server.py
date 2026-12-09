import unittest
from unittest.mock import patch

import server


class OSMFallbackTests(unittest.TestCase):
    def test_unreadable_local_pbf_falls_back_to_overpass(self):
        query = "[out:json];way(1,2,3,4);out geom;"
        payload = b'{"elements":[]}'
        with patch.object(server, "osm_pbf_status", return_value={"available": True}), \
                patch.object(server, "extract_pbf_features", side_effect=server.UpstreamError("unexpected EOF")), \
                patch.object(server, "fetch_cached", return_value=(payload, "application/json")) as fetch, \
                patch("sys.stderr"):
            result = server.fetch_osm_features(query)

        self.assertEqual(result, payload)
        self.assertEqual(fetch.call_args.args[0], "overpass|" + query)

    def test_reports_both_sources_when_fallback_fails(self):
        query = "[out:json];way(1,2,3,4);out geom;"
        with patch.object(server, "osm_pbf_status", return_value={"available": True}), \
                patch.object(server, "extract_pbf_features", side_effect=server.UpstreamError("unexpected EOF")), \
                patch.object(server, "fetch_cached", side_effect=server.UpstreamError("upstream busy")), \
                patch("sys.stderr"):
            with self.assertRaisesRegex(server.UpstreamError, "unexpected EOF.*upstream busy"):
                server.fetch_osm_features(query)


if __name__ == "__main__":
    unittest.main()
