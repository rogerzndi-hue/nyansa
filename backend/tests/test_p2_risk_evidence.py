from datetime import datetime, timezone
import unittest

from nyansa import services
from nyansa.models import Source
from nyansa.store import InMemoryStore
from nyansa.taxonomy import Domain


AS_OF = datetime(2026, 10, 14, tzinfo=timezone.utc)


class RiskEvidenceTest(unittest.TestCase):
    def setUp(self):
        self.store = InMemoryStore()
        self.store.add_source(Source(
            "recette", "Média de recette", "rss", "B",
            url="https://example.test/flux", publisher_id="media-recette",
        ))

    def ingest(self, url):
        result = services.ingest_manual(
            self.store,
            title="Exemple fictif : inondations au Kenya",
            text="Inondations et déplacements de population au Kenya.",
            source_id="recette",
            url=url,
            published_at=AS_OF,
        )
        self.assertEqual(result.status, "routed")
        return result.event_id

    def test_global_contribution_has_sources_even_outside_the_events_filter(self):
        event_id = self.ingest("https://example.test/article")
        self.assertEqual(self.store.events(country="KEN", domain=Domain.GOV), [])

        risk = services.risk_for_country(self.store, "KEN", AS_OF)
        (contribution,) = services.risk_to_dict(risk, self.store)["contributions"]
        self.assertEqual(contribution["event_id"], event_id)
        self.assertEqual(contribution["sources"], [{
            "source_id": "recette",
            "source_name": "Média de recette",
            "channel": "media",
            "reliability": "B",
            "url": "https://example.test/article",
            "media_publisher": "media-recette",
        }])
        (event,) = self.store.events(country="KEN")
        self.assertEqual(services.event_to_dict(event, self.store)["media_publisher_count"], 1)

    def test_unavailable_evidence_keeps_an_explicit_state(self):
        self.ingest("ftp://example.test/article")
        risk = services.risk_for_country(self.store, "KEN", AS_OF)
        (with_store,) = services.risk_to_dict(risk, self.store)["contributions"]
        (without_store,) = services.risk_to_dict(risk)["contributions"]
        self.assertIsNone(with_store["sources"][0]["url"])
        self.assertEqual(without_store["sources"], [])

    def test_publisher_count_ignores_conflicting_attributions_and_repeated_links(self):
        sources = [
            {"media_publisher": "media-a", "url": "https://example.test/partage"},
            {"media_publisher": "media-b", "url": "https://example.test/partage"},
            {"media_publisher": "media-a", "url": "https://example.test/article-a"},
            {"media_publisher": "media-a", "url": "https://example.test/article-a"},
            {"media_publisher": "media-c", "url": "ftp://example.test/article-c"},
            {"media_publisher": "media-d", "url": None},
            {"media_publisher": None, "url": "https://example.test/sans-editeur"},
        ]
        self.assertEqual(services.linked_media_publisher_count(sources[:2]), 0)
        self.assertEqual(services.linked_media_publisher_count(sources), 1)
        sources.append({"media_publisher": "media-b", "url": "https://example.test/article-b"})
        self.assertEqual(services.linked_media_publisher_count(sources), 2)
