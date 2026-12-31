import os
import tempfile
import unittest
from unittest.mock import patch

_IMPORT_DB_PATH = os.path.join(
    tempfile.gettempdir(), f"caddo911-geocoding-tests-{os.getpid()}.db"
)
os.environ["CADDO911_DB_PATH"] = _IMPORT_DB_PATH
import app


def tearDownModule():
    for suffix in ("", "-shm", "-wal"):
        try:
            os.remove(_IMPORT_DB_PATH + suffix)
        except FileNotFoundError:
            pass


class FakeLocation:
    def __init__(self, address, latitude, longitude, *, address_type, score=100.0, attributes=None):
        self.address = address
        self.latitude = latitude
        self.longitude = longitude
        raw_attributes = {
            "Addr_type": address_type,
            "Score": score,
            "Match_addr": address,
        }
        raw_attributes.update(attributes or {})
        self.raw = {
            "address": address,
            "score": score,
            "attributes": raw_attributes,
        }


class FakeArcGIS:
    def __init__(self, results):
        self.results = results
        self.calls = []

    def geocode(self, query, **kwargs):
        self.calls.append((query, kwargs))
        return self.results.get(query, [])


class FakeOSM:
    def geocode(self, query, **kwargs):
        return None


class FailingArcGIS:
    def geocode(self, query, **kwargs):
        raise TimeoutError("provider unavailable")


class GeocodingTests(unittest.TestCase):
    def test_cove_abbreviation_validates_celebration_intersection(self):
        query = "CELEBRATION & N CRESCENT COVE, Shreveport, Caddo Parish, LA"
        fake = FakeArcGIS({query: [FakeLocation(
            "Celebration Cv & N Crescent Cv, Shreveport, Louisiana, 71105",
            32.469373705084, -93.690419659806,
            address_type="StreetInt", score=96.95,
        )]})
        app.geolocator_arcgis = fake
        result = app.geocode_address(
            "CELEBRATION", "DEAD END & N CRESCENT COVE", "SHV", source="caddo",
        )
        self.assertEqual("street+cross", result["quality"])
        self.assertAlmostEqual(32.469373705084, result["lat"])
        self.assertFalse(any("DEAD END" in q for q, _ in fake.calls))
        self.assertFalse(app._road_name_matches("N CRESCENT COVE", "S Crescent Cv"))
        self.assertFalse(app._road_name_matches("CELEBRATION", "Crescent Cv"))

    def setUp(self):
        self.original_arcgis = app.geolocator_arcgis
        self.original_osm = app.geolocator_osm
        app.geocode_cache.clear()
        app.geocode_intersection_cache.clear()
        app.geolocator_osm = FakeOSM()

    def tearDown(self):
        app.geolocator_arcgis = self.original_arcgis
        app.geolocator_osm = self.original_osm
        app.geocode_cache.clear()
        app.geocode_intersection_cache.clear()

    def test_two_cross_streets_use_named_street_segment_midpoint(self):
        jump_query = (
            "E BERT KOUNS INDUSTRIAL & JUMP RUN, "
            "Shreveport, Caddo Parish, LA"
        )
        youree_query = (
            "E BERT KOUNS INDUSTRIAL & YOUREE DR, "
            "Shreveport, Caddo Parish, LA"
        )
        fake = FakeArcGIS({
            jump_query: [FakeLocation(
                "E Bert Kouns Industrial Loop & Jump Run Dr, Shreveport, Louisiana, 71105",
                32.429491017214,
                -93.716106002087,
                address_type="StreetInt",
                score=99.6,
            )],
            youree_query: [FakeLocation(
                "E Bert Kouns Industrial Loop & Youree Dr, Shreveport, Louisiana, 71105",
                32.431747006453,
                -93.711973975278,
                address_type="StreetInt",
                score=100.0,
            )],
        })
        app.geolocator_arcgis = fake

        result = app.geocode_address(
            "E BERT KOUNS INDUSTRIAL",
            "JUMP RUN & YOUREE DR",
            "SHV",
            source="caddo",
        )

        self.assertEqual("street-segment", result["quality"])
        self.assertAlmostEqual(32.4306190118335, result["lat"], places=8)
        self.assertAlmostEqual(-93.7140399886825, result["lng"], places=8)
        called_queries = [query for query, _ in fake.calls]
        self.assertIn(jump_query, called_queries)
        self.assertIn(youree_query, called_queries)
        self.assertNotIn(
            "JUMP RUN & YOUREE DR, Shreveport, Caddo Parish, LA",
            called_queries,
        )

    def test_fuzzy_street_name_is_not_accepted_as_an_intersection(self):
        fuzzy_query = "JUMP RUN & YOUREE DR, Shreveport, Caddo Parish, LA"
        fake = FakeArcGIS({
            fuzzy_query: [FakeLocation(
                "Youree Dr, Shreveport, Louisiana, 71105",
                32.455029276747,
                -93.722094241535,
                address_type="StreetName",
                score=93.55,
            )],
        })
        app.geolocator_arcgis = fake

        result = app.geocode_address(
            "E BERT KOUNS INDUSTRIAL",
            "JUMP RUN & YOUREE DR",
            "SHV",
            source="caddo",
        )

        self.assertEqual("unresolved", result["quality"])
        self.assertIsNone(result["lat"])
        self.assertIsNone(result["lng"])
        self.assertTrue(result["provider_responded"])

    def test_freeway_interchange_is_placed_without_asking_the_address_service(self):
        app.geolocator_arcgis = FailingArcGIS()

        both_crosses = app.geocode_address("", "INTERSTATE 20 E & INTERSTATE 49 N", "SHV", source="caddo")
        self.assertEqual("approximate-interchange", both_crosses["quality"])
        self.assertAlmostEqual(32.49386, both_crosses["lat"])
        self.assertAlmostEqual(-93.75739, both_crosses["lng"])

        # Either direction of travel, either order, and the street field all count.
        other_way = app.geocode_address("", "INTERSTATE 49 S & INTERSTATE 20 W", "SHV", source="caddo")
        self.assertEqual((both_crosses["lat"], both_crosses["lng"]), (other_way["lat"], other_way["lng"]))
        loop = app.geocode_address("TERRY BRADSHAW PASSWAY", "WALKER RD & DEAD END", "SHV", source="caddo")
        self.assertAlmostEqual(32.41720, loop["lat"])
        bert_kouns = app.geocode_address("E BERT KOUNS INDUSTRIAL", "TERRY BRADSHAW PASSWAY E", "SHV", source="caddo")
        self.assertAlmostEqual(32.41146, bert_kouns["lat"])
        # As the Caddo feed wrote them in December 2026.
        for cross_streets, lat in [
            ("INTERSTATE 220 E & INTERSTATE 49 N", 32.54741),
            ("LA HWY 2 & INTERSTATE 49 S", 32.89705),
            ("KINGSTON RD & TERRY BRADSHAW PASSWAY W", 32.41774),
            ("E FLOURNOY LUCAS RD & TERRY BRADSHAW PASSWAY E", 32.40070),
        ]:
            with self.subTest(cross_streets=cross_streets):
                self.assertAlmostEqual(lat, app.geocode_address("", cross_streets, "SHV", source="caddo")["lat"])

    def test_freeway_list_does_not_guess_for_other_roads_or_places(self):
        app.geolocator_arcgis = FailingArcGIS()

        # I-20 meets I-220 at both ends, so it is not on the list.
        self.assertEqual("unresolved", app.geocode_address("", "INTERSTATE 20 E & INTERSTATE 220", "SHV", source="caddo")["quality"])
        self.assertEqual("unresolved", app.geocode_address("", "INTERSTATE 49 N & MURPHY ST", "SHV", source="caddo")["quality"])
        # The list is for Caddo only.
        self.assertIsNone(app._find_known_crossing("batonrouge", "INTERSTATE 20", ["INTERSTATE 49"]))

    def test_stored_calls_at_freeway_crossings_get_a_spot_once(self):
        rows = [
            # source, street, cross streets, latitude, longitude, active
            ("caddo", "", "INTERSTATE 20 E & INTERSTATE 49 N", None, None, 0),
            ("caddo", "WALKER @ TERRY BRADSHAW PASSWAY W & DEAD END", "", None, None, 0),
            ("caddo", "", "INTERSTATE 20 E & INTERSTATE 220", None, None, 0),  # two crossings: left alone
            ("caddo", "", "INTERSTATE 49 N & MURPHY ST", None, None, 0),       # not a crossing
            ("batonrouge", "", "INTERSTATE 20 E & INTERSTATE 49 N", None, None, 0),  # not Caddo
            ("caddo", "", "INTERSTATE 20 E & INTERSTATE 49 N", 32.5, -93.7, 0),      # already has a spot
        ]
        original_db_path = app.DB_PATH
        try:
            with tempfile.TemporaryDirectory() as tmp_dir:
                app.DB_PATH = os.path.join(tmp_dir, "caddo911.db")
                app.init_db()
                conn = app.db_connect()
                conn.executemany(
                    "INSERT INTO incidents (hash, source, street, cross_streets, latitude, longitude, is_active, "
                    "geocode_source, geocode_quality) VALUES (?, ?, ?, ?, ?, ?, ?, 'unresolved', 'unresolved')",
                    [(f"h{i}", *row) for i, row in enumerate(rows)],
                )
                conn.commit()

                self.assertEqual(2, app.place_stored_calls_at_known_crossings())
                self.assertEqual(0, app.place_stored_calls_at_known_crossings())

                got = conn.execute(
                    "SELECT latitude, longitude, geocode_quality FROM incidents ORDER BY id"
                ).fetchall()
                conn.close()
        finally:
            app.DB_PATH = original_db_path

        self.assertEqual((32.49386, -93.75739, "approximate-interchange"), got[0])
        self.assertEqual((32.41720, -93.81480, "approximate-interchange"), got[1])
        self.assertEqual([(None, None, "unresolved")] * 3, got[2:5])
        self.assertEqual((32.5, -93.7, "unresolved"), got[5])

    def test_provider_outage_is_not_cached_as_a_confirmed_unresolved_result(self):
        app.geolocator_arcgis = FailingArcGIS()

        result = app.geocode_address(
            "E BERT KOUNS INDUSTRIAL",
            "JUMP RUN & YOUREE DR",
            "SHV",
            source="caddo",
        )

        self.assertEqual("unresolved", result["quality"])
        self.assertFalse(result["provider_responded"])
        self.assertEqual({}, app.geocode_cache)

    def test_cross_pair_is_used_when_street_field_is_a_place_label(self):
        cross_query = (
            "CEDARWOOD LN & EASTWOOD DR, Shreveport, Caddo Parish, LA"
        )
        fake = FakeArcGIS({
            cross_query: [FakeLocation(
                "Cedarwood Ln & Eastwood Dr, Shreveport, Louisiana, 71105",
                32.47818,
                -93.704673,
                address_type="StreetInt",
            )],
        })
        app.geolocator_arcgis = fake

        result = app.geocode_address(
            "EASTLAKE",
            "CEDARWOOD LN & EASTWOOD DR",
            "SHV",
            source="caddo",
        )

        self.assertEqual("intersection-2", result["quality"])
        self.assertAlmostEqual(32.47818, result["lat"])
        self.assertAlmostEqual(-93.704673, result["lng"])

    def test_one_cross_street_requires_a_real_named_street_intersection(self):
        query = "YOUREE & E 70TH ST, Shreveport, Caddo Parish, LA"
        fake = FakeArcGIS({
            query: [FakeLocation(
                "Youree Dr & E 70th St, Shreveport, Louisiana, 71105",
                32.443362019231,
                -93.722291595173,
                address_type="StreetInt",
            )],
        })
        app.geolocator_arcgis = fake

        result = app.geocode_address(
            "YOUREE",
            "E 70TH ST",
            "SHV",
            source="caddo",
        )

        self.assertEqual("street+cross", result["quality"])
        self.assertAlmostEqual(32.443362019231, result["lat"])

    def test_numbered_regional_address_is_geocoded_before_cross_street(self):
        query = (
            "3142 AMBASSADOR CAFFERY PKWY, "
            "Lafayette, Lafayette Parish, LA"
        )
        fake = FakeArcGIS({
            query: [FakeLocation(
                "3142 Ambassador Caffery Pkwy, Lafayette, Louisiana, 70506",
                30.187287703244,
                -92.078523185141,
                address_type="PointAddress",
                attributes={
                    "AddNum": "3142",
                    "StName": "Ambassador Caffery",
                    "StType": "Pkwy",
                    "City": "Lafayette",
                    "Subregion": "Lafayette Parish",
                },
            )],
        })
        app.geolocator_arcgis = fake

        result = app.geocode_address(
            "3142 AMBASSADOR CAFFERY PKWY",
            "CURRAN PKWY",
            "LAFAYETTE",
            source="lafayette",
        )

        self.assertEqual("address", result["quality"])
        self.assertAlmostEqual(30.187287703244, result["lat"])
        self.assertEqual(query, fake.calls[0][0])

    def test_baton_rouge_address_range_uses_validated_endpoint_midpoint(self):
        start_query = (
            "6601 KLEINPETER RD, Baton Rouge, East Baton Rouge Parish, LA"
        )
        end_query = (
            "6799 KLEINPETER RD, Baton Rouge, East Baton Rouge Parish, LA"
        )
        fake = FakeArcGIS({
            start_query: [FakeLocation(
                "6601 Kleinpeter Rd, Baton Rouge, Louisiana, 70811",
                30.552636059355,
                -91.123734240595,
                address_type="StreetAddress",
                attributes={
                    "AddNum": "6601",
                    "StName": "Kleinpeter",
                    "StType": "Rd",
                },
            )],
            end_query: [FakeLocation(
                "6799 Kleinpeter Rd, Baton Rouge, Louisiana, 70811",
                30.552702440564,
                -91.121762512005,
                address_type="StreetAddress",
                attributes={
                    "AddNum": "6799",
                    "StName": "Kleinpeter",
                    "StType": "Rd",
                },
            )],
        })
        app.geolocator_arcgis = fake

        result = app.geocode_address(
            "6601 - 6799 KLEINPETER RD",
            "SAINT CLAUDE AVE / SAINT PETER AVE",
            "Baton Rouge",
            source="batonrouge",
        )

        self.assertEqual("approximate-address-range", result["quality"])
        self.assertAlmostEqual(30.5526692499595, result["lat"], places=8)
        self.assertAlmostEqual(-91.1227483763, result["lng"], places=8)
        self.assertEqual([start_query, end_query], [call[0] for call in fake.calls])

    def test_baton_rouge_route_reference_and_corridor_label_are_normalized(self):
        sherwood_query = (
            "W INTERSTATE 12 HWY & SHERWOOD FOREST, "
            "Baton Rouge, East Baton Rouge Parish, LA"
        )
        drusilla_query = (
            "W INTERSTATE 12 HWY & DRUSILLA LN, "
            "Baton Rouge, East Baton Rouge Parish, LA"
        )
        route_attributes = {
            "StPreDir1": "W",
            "StPreType1": "Interstate",
            "StName1": "12",
            "StType1": "Hwy",
        }
        fake = FakeArcGIS({
            sherwood_query: [FakeLocation(
                "W Interstate 12 Hwy & S Sherwood Forest Blvd, Baton Rouge, LA",
                30.4302279886,
                -91.056553018771,
                address_type="StreetInt",
                attributes={
                    **route_attributes,
                    "StPreDir2": "S",
                    "StName2": "Sherwood Forest",
                    "StType2": "Blvd",
                },
            )],
            drusilla_query: [FakeLocation(
                "W Interstate 12 Hwy & Drusilla Ln, Baton Rouge, LA",
                30.41786350795,
                -91.089580315673,
                address_type="StreetInt",
                attributes={
                    **route_attributes,
                    "StName2": "Drusilla",
                    "StType2": "Ln",
                },
            )],
        })
        app.geolocator_arcgis = fake

        result = app.geocode_address(
            "281 W INTERSTATE 12 HWY",
            "SHERWOOD FOREST / DRUSILLA-JEFFERSON",
            "Baton Rouge",
            source="batonrouge",
        )

        self.assertEqual("street-segment", result["quality"])
        self.assertAlmostEqual(30.424045748275, result["lat"], places=8)
        self.assertAlmostEqual(-91.073066667222, result["lng"], places=8)
        self.assertEqual(
            [sherwood_query, drusilla_query],
            [call[0] for call in fake.calls],
        )

    def test_arcgis_caddo_metadata_allows_valid_near_edge_intersection(self):
        query = (
            "MAYFAIR & HEATHERWOOD DR, "
            "Shreveport, Caddo Parish, LA"
        )
        fake = FakeArcGIS({
            query: [FakeLocation(
                "Mayfair Dr & Heatherwood Dr, Shreveport, Louisiana, 71107",
                32.543521990321,
                -93.75450903259,
                address_type="StreetInt",
                score=99.8,
                attributes={
                    "StName1": "Mayfair",
                    "StType1": "Dr",
                    "StName2": "Heatherwood",
                    "StType2": "Dr",
                    "City": "Shreveport",
                    "Subregion": "Caddo Parish",
                },
            )],
        })
        app.geolocator_arcgis = fake

        result = app.geocode_address(
            "MAYFAIR",
            "HEATHERWOOD DR & GRAYSTONE DR",
            "SHV",
            source="caddo",
        )

        self.assertEqual("street+cross", result["quality"])
        self.assertAlmostEqual(32.543521990321, result["lat"])

    def test_northern_caddo_intersection_is_inside_source_bounds(self):
        query = "COMMUNITY & CHRISTIAN ST, Caddo Parish, LA"
        fake = FakeArcGIS({
            query: [FakeLocation(
                "Community St & Christian St, Hosston, Louisiana, 71043",
                32.902640985745,
                -93.88339998847,
                address_type="StreetInt",
                score=99.74,
                attributes={
                    "StName1": "Community",
                    "StType1": "St",
                    "StName2": "Christian",
                    "StType2": "St",
                    "City": "Hosston",
                    "Subregion": "Caddo Parish",
                },
            )],
        })
        app.geolocator_arcgis = fake

        result = app.geocode_address(
            "COMMUNITY",
            "CHRISTIAN ST & DEAD END",
            "CADD",
            source="caddo",
        )

        self.assertEqual("street+cross", result["quality"])
        self.assertAlmostEqual(32.902640985745, result["lat"])

    def test_cad_road_discriminator_is_removed_before_geocoding(self):
        query = (
            "N MARKET ST & NELSON ST, "
            "Shreveport, Caddo Parish, LA"
        )
        fake = FakeArcGIS({
            query: [FakeLocation(
                "N Market St & Nelson St, Shreveport, Louisiana, 71107",
                32.54413500081,
                -93.77602202528,
                address_type="StreetInt",
                score=100.0,
                attributes={
                    "StPreDir1": "N",
                    "StName1": "Market",
                    "StType1": "St",
                    "StName2": "Nelson",
                    "StType2": "St",
                    "City": "Shreveport",
                    "Subregion": "Caddo Parish",
                },
            )],
        })
        app.geolocator_arcgis = fake

        result = app.geocode_address(
            "",
            "N MARKET ST & NELSON ST 1",
            "SHV",
            source="caddo",
        )

        self.assertEqual("intersection-2", result["quality"])
        self.assertAlmostEqual(32.54413500081, result["lat"])
        self.assertEqual(query, fake.calls[0][0])
        self.assertEqual("HWY 1", app._strip_cad_road_discriminator("HWY 1"))

    def test_road_matching_respects_conflicting_directions(self):
        self.assertTrue(app._road_name_matches(
            "E BERT KOUNS INDUSTRIAL",
            "E Bert Kouns Industrial Loop",
        ))
        self.assertFalse(app._road_name_matches(
            "E BERT KOUNS INDUSTRIAL",
            "W Bert Kouns Industrial Loop",
        ))
        self.assertTrue(app._road_name_matches("ST VINCENT AV", "Saint Vincent Avenue"))

    def test_road_matching_accepts_caddo_cad_spellings_of_real_intersections(self):
        # Each pair comes from a Caddo call that ArcGIS matched exactly
        # (StreetInt, score 96-99.8) but the comparison rejected.
        for requested, returned in [
            ("SIOUX TR", "Sioux Trl"),                    # CAD writes TR for Trail
            ("NAVAHO TR", "Navaho Trl"),
            ("CIRCLE", "Circle Dr"),                      # the name is a road-type word
            ("HILRY HUCKABY III", "Hilry Huckaby Dr"),    # generational suffix
            ("TOM RIDGE", "Tom Rdg"),                     # abbreviated name word
        ]:
            with self.subTest(requested=requested):
                self.assertTrue(app._road_name_matches(requested, returned))

    def test_road_matching_stays_strict_about_different_roads(self):
        for requested, returned in [
            ("OAK RIDGE DR", "Oak Dr"),        # Ridge is part of the name here
            ("CIRCLE", "Crescent Cv"),
            ("LOOP", "Circle Dr"),
            ("HUCKABY", "Hilry Huckaby Dr"),
            ("SIOUX TR", "Navaho Trl"),
            ("LA LAURIE", "Laurie Ln"),        # La may be part of the name
        ]:
            with self.subTest(requested=requested):
                self.assertFalse(app._road_name_matches(requested, returned))

    def test_trail_segment_resolves_from_cad_abbreviations(self):
        sioux = "TECUMSEH & SIOUX TR, Shreveport, Caddo Parish, LA"
        navaho = "TECUMSEH & NAVAHO TR, Shreveport, Caddo Parish, LA"
        fake = FakeArcGIS({
            sioux: [FakeLocation("Tecumseh Trl & Sioux Trl, Shreveport, Louisiana, 71107",
                                 32.5600, -93.7700, address_type="StreetInt", score=99.8)],
            navaho: [FakeLocation("Tecumseh Trl & Navaho Trl, Shreveport, Louisiana, 71107",
                                  32.5610, -93.7710, address_type="StreetInt", score=99.8)],
        })
        app.geolocator_arcgis = fake
        result = app.geocode_address("TECUMSEH", "SIOUX TR & NAVAHO TR", "SHV", source="caddo")
        self.assertEqual("street-segment", result["quality"])
        self.assertAlmostEqual(32.5605, result["lat"])

    def test_stale_active_row_self_heals_to_current_geocoder_version(self):
        jump_query = (
            "E BERT KOUNS INDUSTRIAL & JUMP RUN, "
            "Shreveport, Caddo Parish, LA"
        )
        youree_query = (
            "E BERT KOUNS INDUSTRIAL & YOUREE DR, "
            "Shreveport, Caddo Parish, LA"
        )
        app.geolocator_arcgis = FakeArcGIS({
            jump_query: [FakeLocation(
                "E Bert Kouns Industrial Loop & Jump Run Dr, Shreveport, Louisiana, 71105",
                32.429491017214,
                -93.716106002087,
                address_type="StreetInt",
            )],
            youree_query: [FakeLocation(
                "E Bert Kouns Industrial Loop & Youree Dr, Shreveport, Louisiana, 71105",
                32.431747006453,
                -93.711973975278,
                address_type="StreetInt",
            )],
        })
        incident = {
            "source": "caddo",
            "agency": "SPD",
            "time": "1513",
            "units": 1,
            "description": "THEFT",
            "street": "E BERT KOUNS INDUSTRIAL",
            "cross_streets": "JUMP RUN & YOUREE DR",
            "municipality": "SHV",
        }

        original_db_path = app.DB_PATH
        try:
            with tempfile.TemporaryDirectory() as tmp_dir:
                app.DB_PATH = os.path.join(tmp_dir, "caddo911.db")
                app.init_db()
                incident_hash = app.hash_incident(incident)
                conn = app.db_connect()
                conn.execute(
                    """INSERT INTO incidents (
                        hash, agency, time, units, description, street,
                        cross_streets, municipality, source, latitude, longitude,
                        first_seen, last_seen, is_active, geocode_source,
                        geocode_quality, geocode_query, geocoded_at, geocode_version
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        incident_hash, "SPD", "1513", 1, "THEFT",
                        "E BERT KOUNS INDUSTRIAL", "JUMP RUN & YOUREE DR",
                        "SHV", "caddo", 32.455029276747, -93.722094241535,
                        "2026-07-17T20:17:34+00:00", "2026-07-17T20:17:34+00:00",
                        1, "arcgis", "intersection-2", "JUMP RUN & YOUREE DR",
                        "2026-07-17T20:17:34+00:00", 1,
                    ),
                )
                conn.commit()
                conn.close()

                app.process_incidents([dict(incident)], source="caddo")

                conn = app.db_connect(row_factory=True)
                row = conn.execute(
                    "SELECT latitude, longitude, geocode_quality, geocode_version "
                    "FROM incidents WHERE hash = ?",
                    (incident_hash,),
                ).fetchone()
                conn.close()
                self.assertAlmostEqual(32.4306190118335, row["latitude"], places=8)
                self.assertAlmostEqual(-93.7140399886825, row["longitude"], places=8)
                self.assertEqual("street-segment", row["geocode_quality"])
                self.assertEqual(app.GEOCODER_VERSION, row["geocode_version"])
        finally:
            app.DB_PATH = original_db_path

    def test_existing_incident_refreshes_mutable_unit_count(self):
        incident = {
            "source": "caddo",
            "agency": "SPD",
            "time": "1950",
            "units": 1,
            "description": "ASSAULT & BATTERY",
            "street": "MAYFAIR",
            "cross_streets": "HEATHERWOOD DR & GRAYSTONE DR",
            "municipality": "SHV",
        }

        original_db_path = app.DB_PATH
        try:
            with tempfile.TemporaryDirectory() as tmp_dir:
                app.DB_PATH = os.path.join(tmp_dir, "caddo911.db")
                app.init_db()
                incident_hash = app.hash_incident(incident)
                conn = app.db_connect()
                conn.execute(
                    """INSERT INTO incidents (
                        hash, agency, time, units, description, street,
                        cross_streets, municipality, source, latitude, longitude,
                        first_seen, last_seen, is_active, geocode_source,
                        geocode_quality, geocode_version
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        incident_hash, "SPD", "1950", 2, "ASSAULT & BATTERY",
                        "MAYFAIR", "HEATHERWOOD DR & GRAYSTONE DR", "SHV",
                        "caddo", 32.543521990321, -93.75450903259,
                        "2026-07-18T00:52:24+00:00", "2026-07-18T00:52:24+00:00",
                        1, "arcgis", "street+cross", app.GEOCODER_VERSION,
                    ),
                )
                conn.commit()
                conn.close()

                app.process_incidents([dict(incident)], source="caddo")

                conn = app.db_connect(row_factory=True)
                row = conn.execute(
                    "SELECT units FROM incidents WHERE hash = ?",
                    (incident_hash,),
                ).fetchone()
                conn.close()
                self.assertEqual(1, row["units"])
        finally:
            app.DB_PATH = original_db_path

    def test_baton_rouge_published_point_replaces_same_version_fallback(self):
        incident = {
            "source": "batonrouge",
            "agency": "LAW",
            "time": "0701",
            "units": 1,
            "description": "TRAFFIC CONGESTION BLOCKAGE",
            "street": "281 W INTERSTATE 12 HWY",
            "cross_streets": "SHERWOOD FOREST / DRUSILLA-JEFFERSON",
            "municipality": "Baton Rouge",
            "location_is_approximate": True,
        }

        original_db_path = app.DB_PATH
        try:
            with tempfile.TemporaryDirectory() as tmp_dir:
                app.DB_PATH = os.path.join(tmp_dir, "louisiana911.db")
                app.init_db()
                with patch.object(app, "geocode_address", return_value={
                    "lat": 30.424045748275,
                    "lng": -91.073066667222,
                    "source": "arcgis",
                    "quality": "street-segment",
                    "query": "validated corridor midpoint",
                    "provider_responded": True,
                }):
                    app.process_incidents([dict(incident)], source="batonrouge")

                published = dict(incident)
                published.update({
                    "latitude": 30.42394156754017,
                    "longitude": -91.07529920339584,
                    "coordinates_published": True,
                })
                with patch.object(
                    app,
                    "geocode_address",
                    side_effect=AssertionError("published point should bypass geocoding"),
                ) as geocode_mock:
                    app.process_incidents([published], source="batonrouge")
                    geocode_mock.assert_not_called()

                conn = app.db_connect(row_factory=True)
                row = conn.execute(
                    "SELECT latitude, longitude, geocode_source, geocode_quality "
                    "FROM incidents WHERE hash = ?",
                    (app.hash_incident(incident),),
                ).fetchone()
                conn.close()

                self.assertAlmostEqual(30.42394156754017, row["latitude"])
                self.assertAlmostEqual(-91.07529920339584, row["longitude"])
                self.assertEqual("source-feed", row["geocode_source"])
                self.assertEqual("approximate-published", row["geocode_quality"])
        finally:
            app.DB_PATH = original_db_path

    def test_new_orleans_zero_point_uses_public_block_location(self):
        incident = {
            "source": "neworleans",
            "source_id": "G0000126",
            "agency": "NOPD",
            "time": "1200",
            "units": 0,
            "description": "DISTURBANCE (OTHER)",
            "street": "035XX General De Gaulle Dr",
            "cross_streets": "",
            "municipality": "New Orleans",
            "latitude": 29.9511,
            "longitude": -90.0715,
            "coordinates_published": True,
            "occurred_at": "2026-07-17T17:00:00+00:00",
            "is_active": True,
        }

        original_db_path = app.DB_PATH
        try:
            with tempfile.TemporaryDirectory() as tmp_dir:
                app.DB_PATH = os.path.join(tmp_dir, "louisiana911.db")
                app.init_db()
                app.process_incidents([dict(incident)], source="neworleans")

                zero_point = dict(incident)
                zero_point.update({
                    "description": "MEDICAL",
                    "latitude": None,
                    "longitude": None,
                    "coordinates_published": False,
                })
                with patch.object(app, "geocode_address", return_value={
                    "lat": 29.9234,
                    "lng": -90.0123,
                    "source": "arcgis",
                    "quality": "address",
                    "query": "3500 General De Gaulle Dr, New Orleans, LA",
                    "provider_responded": True,
                }) as geocode_mock:
                    app.process_incidents([zero_point], source="neworleans")
                    geocode_mock.assert_called_once_with(
                        "3500 General De Gaulle Dr",
                        None,
                        "New Orleans",
                        source="neworleans",
                    )

                # A normal refresh should reuse the validated approximation
                # instead of making the same provider request every 15 minutes.
                with patch.object(
                    app,
                    "geocode_address",
                    side_effect=AssertionError("cached approximation should be reused"),
                ) as cached_geocode_mock:
                    app.process_incidents([zero_point], source="neworleans")
                    cached_geocode_mock.assert_not_called()

                conn = app.db_connect(row_factory=True)
                row = conn.execute(
                    "SELECT description, latitude, longitude, geocode_source, geocode_quality "
                    "FROM incidents WHERE hash = ?",
                    (app.hash_incident(incident),),
                ).fetchone()
                conn.close()

                self.assertEqual("MEDICAL", row["description"])
                self.assertAlmostEqual(29.9234, row["latitude"])
                self.assertAlmostEqual(-90.0123, row["longitude"])
                self.assertEqual("arcgis", row["geocode_source"])
                self.assertEqual("approximate-address", row["geocode_quality"])
        finally:
            app.DB_PATH = original_db_path

    def test_new_orleans_public_intersection_is_split_for_fallback_geocoding(self):
        incident = {
            "street": "French St & Vicksburg St",
            "cross_streets": "",
            "municipality": "New Orleans",
            "latitude": None,
            "longitude": None,
        }
        with patch.object(app, "geocode_address", return_value={
            "lat": 30.0027,
            "lng": -90.1070,
            "source": "arcgis",
            "quality": "street+cross",
            "query": "French St & Vicksburg St, New Orleans, LA",
            "provider_responded": True,
        }) as geocode_mock:
            result = app._incident_geocode_result(incident, "neworleans")

        geocode_mock.assert_called_once_with(
            "French St",
            "Vicksburg St",
            "New Orleans",
            source="neworleans",
        )
        self.assertEqual("approximate-street+cross", result["quality"])
        self.assertEqual(
            "Approximate from public NOPD block/intersection label",
            result["query"],
        )

    def test_new_orleans_public_block_notation_is_normalized_only_for_geocoding(self):
        street, cross, explicitly_approximate = app._new_orleans_public_location_parts({
            "street": "091XX Blk Belfast St",
            "cross_streets": "",
        })
        self.assertEqual("9100 Belfast St", street)
        self.assertIsNone(cross)
        self.assertFalse(explicitly_approximate)

        street, cross, _ = app._new_orleans_public_location_parts({
            "street": "046XX Chef Mentuer Hwy",
            "cross_streets": "",
        })
        self.assertEqual("4600 Chef Menteur Hwy", street)
        self.assertIsNone(cross)

        street, cross, _ = app._new_orleans_public_location_parts({
            "street": "US90B E After Earhart Onramp",
            "cross_streets": "",
        })
        self.assertEqual("US 90 BUS E", street)
        self.assertEqual("Earhart Blvd", cross)

    def test_new_orleans_unusable_public_label_clears_stale_point(self):
        incident = {
            "source": "neworleans",
            "source_id": "G0000226",
            "agency": "NOPD",
            "time": "1200",
            "units": 0,
            "description": "SENSITIVE CALL TYPE",
            "street": "REDACTED BLOCK",
            "cross_streets": "",
            "municipality": "New Orleans",
            "latitude": 29.9511,
            "longitude": -90.0715,
            "occurred_at": "2026-07-17T17:00:00+00:00",
            "is_active": True,
        }

        original_db_path = app.DB_PATH
        try:
            with tempfile.TemporaryDirectory() as tmp_dir:
                app.DB_PATH = os.path.join(tmp_dir, "louisiana911.db")
                app.init_db()
                app.process_incidents([dict(incident)], source="neworleans")

                unavailable = dict(incident)
                unavailable["latitude"] = None
                unavailable["longitude"] = None
                app.process_incidents([unavailable], source="neworleans")

                conn = app.db_connect(row_factory=True)
                row = conn.execute(
                    "SELECT latitude, longitude, geocode_source, geocode_quality "
                    "FROM incidents WHERE hash = ?",
                    (app.hash_incident(incident),),
                ).fetchone()
                conn.close()

                self.assertIsNone(row["latitude"])
                self.assertIsNone(row["longitude"])
                self.assertEqual("source-feed-unmapped", row["geocode_source"])
                self.assertEqual("location-unavailable", row["geocode_quality"])
        finally:
            app.DB_PATH = original_db_path


if __name__ == "__main__":
    unittest.main()
