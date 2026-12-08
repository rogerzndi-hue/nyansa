"""Les alertes du mode réel reposent sur des preuves récentes et indépendantes."""

import json
from datetime import datetime, timedelta, timezone

import pytest

from nyansa.alerts import AlertCenter, Rule
from nyansa.archive import DocumentArchive
from nyansa.models import RawDocument, Source
from nyansa.pipeline import process_document
from nyansa.store import InMemoryStore


NOW = datetime(2026, 12, 8, 12, tzinfo=timezone.utc)
RULE = Rule(id="evidence", name="Règle de recette", min_level="high")


def add_reports(store, second_publisher="media-b", second_date=NOW - timedelta(hours=1)):
    for outlet, publisher, published_at in [
        ("media-a", "media-a", NOW - timedelta(hours=2)),
        ("media-b", second_publisher, second_date),
    ]:
        store.add_source(Source(
            outlet, outlet, "rss", "B",
            url=f"https://{outlet}.example.test/rss",
            publisher_id=publisher,
        ))
        result = process_document(store, RawDocument(
            outlet, "Attaque terroriste meurtrière à Bamako au Mali",
            f"Le reportage de {outlet} cite plusieurs témoignages.",
            url=f"https://{outlet}.example.test/actualite/1",
            fetched_at=NOW - timedelta(minutes=1), published_at=published_at,
        ))
        assert result.status == "routed"


def verified_center() -> AlertCenter:
    return AlertCenter([RULE], external=False, verified_only=True)


def test_two_independent_recent_publications_create_single_verified_alert():
    store = InMemoryStore()
    add_reports(store)
    center = verified_center()
    (alert,) = center.collect(store, NOW)
    assert alert["published_sources_verified"] is True
    assert alert["validation_version"] == 2
    assert len(alert["sources"]) == 2
    assert center.collect(store, NOW) == []


@pytest.mark.parametrize(
    ("publisher", "published_at"),
    [("media-a", NOW), ("media-b", None), ("media-b", NOW - timedelta(hours=49))],
)
def test_shared_publishers_and_missing_or_old_dates_do_not_alert(publisher, published_at):
    store = InMemoryStore()
    add_reports(store, publisher, published_at)
    assert verified_center().collect(store, NOW) == []


def test_archive_without_publisher_provenance_does_not_supply_verified_evidence(tmp_path):
    store = InMemoryStore()
    add_reports(store)
    archive = DocumentArchive(tmp_path / "documents.json")
    assert archive.save(store, NOW) == 2
    restored = InMemoryStore()
    for source in store.sources():
        restored.add_source(source)

    assert archive.load(restored, NOW) == 2
    assert len(verified_center().collect(restored, NOW)) == 1

    historical = InMemoryStore()
    for source in store.sources():
        historical.add_source(source)
    rows = json.loads(archive.path.read_text(encoding="utf-8"))
    rows[1].pop("publisher_id")
    archive.path.write_text(json.dumps(rows), encoding="utf-8")
    assert archive.load(historical, NOW) == 2
    assert verified_center().collect(historical, NOW) == []


def test_live_manual_ingest_cannot_claim_an_rss_identity(monkeypatch):
    from fastapi.testclient import TestClient

    from nyansa.api import create_app

    monkeypatch.setenv("NYANSA_AUTH_MODE", "public")
    store = InMemoryStore()
    store.add_source(Source("rss-source", "Un média", "rss", "B", publisher_id="media-a"))
    app = create_app(store=store)
    app.state.demo = False
    with TestClient(app) as client:
        response = client.post("/ingest/manual", json={
            "source_id": "rss-source",
            "title": "Publication de test",
            "text": "Texte de test",
        })
    assert response.status_code == 422
    assert not store.documents()
