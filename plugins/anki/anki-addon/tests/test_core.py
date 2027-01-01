import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from osler_anki.core import (  # noqa: E402
    MODELS,
    merge_ankiconnect_config,
    model_field_mismatch,
    normalize_origin,
    remove_origins,
)


class OriginTests(unittest.TestCase):
    def test_https_origin_normalized(self):
        self.assertEqual(normalize_origin("osler.example.com/"), ("https://osler.example.com", None))
        self.assertEqual(normalize_origin("https://Osler.Example.com:8443"),
                         ("https://osler.example.com:8443", None))

    def test_wildcard_refused(self):
        with self.assertRaises(ValueError):
            normalize_origin("*")
        with self.assertRaises(ValueError):
            normalize_origin("https://*.example.com")

    def test_http_non_localhost_refused_localhost_warned(self):
        with self.assertRaises(ValueError):
            normalize_origin("http://osler.example.com")
        origin, warning = normalize_origin("http://localhost:3000")
        self.assertEqual(origin, "http://localhost:3000")
        self.assertEqual(warning, "localhost-http")

    def test_path_and_credentials_refused(self):
        with self.assertRaises(ValueError):
            normalize_origin("https://osler.example.com/app")
        with self.assertRaises(ValueError):
            normalize_origin("https://user:pass@osler.example.com")

    def test_browser_canonical_origin(self):
        # AnkiConnect compares the browser Origin header exactly, and the
        # browser omits a scheme's default port.
        self.assertEqual(normalize_origin("https://osler.example.com:443"),
                         ("https://osler.example.com", None))
        self.assertEqual(normalize_origin("https://osler.example.com:0443/"),
                         ("https://osler.example.com", None))
        self.assertEqual(normalize_origin("http://localhost:80"),
                         ("http://localhost", "localhost-http"))
        self.assertEqual(normalize_origin("//osler.example.com"),
                         ("https://osler.example.com", None))
        self.assertEqual(normalize_origin("http://[::1]:3000"),
                         ("http://[::1]:3000", "localhost-http"))
        self.assertEqual(normalize_origin("http://127.0.0.2:3000"),
                         ("http://127.0.0.2:3000", "localhost-http"))

    def test_ambiguous_or_invalid_origins_refused(self):
        for value in (
            "https://osler.example.com:0",
            "https://osler.example.com:99999",
            "https://osler.example.com:abc",
            "https://osler..example.com",
            "https://-osler.example.com",
            "https://osler-.example.com",
            "https://999.999.999.999",
            "http://0177.0.0.1:3000",
            "http://2130706433:3000",
            "https://osler.example.com\n.evil.example",
            "https://osler.example.com\t.evil.example",
            "https://osler.example.com\\@evil.example",
            "https://osler.example.com?",
            "https://osler.example.com#",
            "https://@osler.example.com",
        ):
            with self.subTest(value=value), self.assertRaises(ValueError):
                normalize_origin(value)


class ConfigMergeTests(unittest.TestCase):
    def test_merge_preserves_settings_and_origins(self):
        config = {"webBindPort": 8765, "webCorsOriginList": ["https://other.example.com"]}
        merged, added, wildcard = merge_ankiconnect_config(config, ["https://osler.example.com"])
        self.assertEqual(merged["webBindPort"], 8765)
        self.assertEqual(merged["webCorsOriginList"],
                         ["https://other.example.com", "https://osler.example.com"])
        self.assertEqual(added, ["https://osler.example.com"])
        self.assertFalse(wildcard)

    def test_wildcard_reported_and_removable_never_added(self):
        merged, _added, wildcard = merge_ankiconnect_config(
            {"webCorsOriginList": ["*"]}, ["https://osler.example.com"], remove_wildcard=True)
        self.assertTrue(wildcard)
        self.assertNotIn("*", merged["webCorsOriginList"])

    def test_remove_origins(self):
        merged = remove_origins(
            {"webCorsOriginList": ["https://a.example.com", "https://b.example.com"]},
            ["https://a.example.com"])
        self.assertEqual(merged["webCorsOriginList"], ["https://b.example.com"])

    def test_merge_and_remove_canonicalize_equivalent_origins(self):
        merged, added, _wildcard = merge_ankiconnect_config(
            {"webCorsOriginList": ["https://osler.example.com:443", "file://"]},
            ["https://osler.example.com"])
        self.assertEqual(merged["webCorsOriginList"],
                         ["https://osler.example.com", "file://"])
        self.assertEqual(added, [])

        removed = remove_origins(
            {"webCorsOriginList": ["https://osler.example.com:443", "https://b.example.com"]},
            ["https://osler.example.com"])
        self.assertEqual(removed["webCorsOriginList"], ["https://b.example.com"])


class ModelTests(unittest.TestCase):
    def test_frozen_field_order(self):
        by_name = {m["name"]: m for m in MODELS}
        self.assertEqual(by_name["Osler MCQ"]["fields"][-2:], ["OslerIdentity", "OslerHash"])
        self.assertEqual(by_name["Osler Written"]["fields"][0], "Question")
        self.assertEqual(by_name["Osler Basic"]["fields"], ["Front", "Back"])
        self.assertEqual(by_name["Osler Cloze"]["fields"], ["Text", "Extra"])
        ids = [m["id"] for m in MODELS]
        self.assertEqual(len(ids), len(set(ids)))

    def test_mismatch_detected(self):
        mcq = next(m for m in MODELS if m["name"] == "Osler MCQ")
        self.assertFalse(model_field_mismatch(mcq["fields"], mcq))
        self.assertTrue(model_field_mismatch(["Question"], mcq))


if __name__ == "__main__":
    unittest.main()
