"""Conservation des documents collectés entre deux lancements (mode réel).

Les champs bruts sont enregistrés et le pays, le thème et les événements sont
recalculés au chargement avec les règles à jour. L'identifiant documentaire
et les métadonnées éditoriales des références sont conservés.
Les textes de réseaux sociaux sont déjà anonymisés par le runner.
Rétention : 30 jours. Fichier en écriture atomique, droits 0600.
"""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .models import DocumentEditorialMetadata, RawDocument, Source
from .persistence import atomic_write_json
from .pipeline import process_document
from .store_protocol import StoreProtocol

RETENTION = timedelta(days=30)


def _iso(value: datetime | None) -> str | None:
    return value.astimezone(timezone.utc).isoformat() if value else None


def _parse(value: object) -> datetime | None:
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _restore_editorial_metadata(
    row: dict, source: Source
) -> DocumentEditorialMetadata:
    """Restaure les valeurs editoriales et leur provenance."""
    fields = {"reliability", "publisher_id", "social"}
    allowed = {
        "collected",
        "archived",
        "fallback_missing",
        "fallback_invalid",
    }

    provenance = row.get("editorial_provenance", {})

    if "editorial_provenance" in row:
        if (
            not isinstance(provenance, dict)
            or set(provenance) != fields
            or any(
                not isinstance(value, str) or value not in allowed
                for value in provenance.values()
            )
        ):
            raise ValueError("Provenance editoriale invalide")

    def resolve(name, default, valid):
        if name not in row:
            return default, "fallback_missing"

        value = row[name]

        if not valid(value):
            return default, "fallback_invalid"

        return value, provenance.get(name, "archived")

    reliability, reliability_origin = resolve(
        "reliability",
        source.default_reliability,
        lambda value: (
            isinstance(value, str)
            and value in ("A", "B", "C", "D", "E", "F")
        ),
    )

    publisher_id, publisher_origin = resolve(
        "publisher_id",
        source.publisher_id,
        lambda value: value is None or isinstance(value, str),
    )

    social, social_origin = resolve(
        "social",
        source.channel == "social",
        lambda value: isinstance(value, bool),
    )

    return DocumentEditorialMetadata(
        reliability=reliability,
        publisher_id=publisher_id,
        social=social,
        reliability_provenance=reliability_origin,
        publisher_id_provenance=publisher_origin,
        social_provenance=social_origin,
    )


class DocumentArchive:
    def __init__(self, path: str | Path) -> None:
        self.path = Path(path)

    def save(self, store: StoreProtocol, now: datetime | None = None) -> int:
        now = now or datetime.now(timezone.utc)
        limit = now - RETENTION

        rows = []
        for doc in store.documents():
            if (doc.published_at or doc.fetched_at) < limit:
                continue

            metadata = doc.editorial_metadata

            if metadata is None:
                # Compatibilite avec un magasin sans capture documentaire.
                ref = store.source_ref(doc)
                metadata = DocumentEditorialMetadata(
                    reliability=ref.reliability,
                    publisher_id=ref.publisher_id,
                    social=ref.social,
                    reliability_provenance="fallback_missing",
                    publisher_id_provenance="fallback_missing",
                    social_provenance="fallback_missing",
                )
            rows.append({
                "document_id": doc.id,
                "source_id": doc.source_id,
                "title": doc.title,
                "text": doc.text,
                "url": doc.url,
                "published_at": _iso(doc.published_at),
                "fetched_at": _iso(doc.fetched_at),
                "reliability": metadata.reliability,
                "publisher_id": metadata.publisher_id,
                "social": metadata.social,
                "editorial_provenance": {
                    "reliability": metadata.reliability_provenance,
                    "publisher_id": metadata.publisher_id_provenance,
                    "social": metadata.social_provenance,
                },
            })

        self.path.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_json(self.path, rows)
        return len(rows)

    def load(self, store: StoreProtocol, now: datetime | None = None) -> int:
        """Recharge les documents récents ; une archive absente est un cas normal.

        Les anciens formats sans métadonnées éditoriales restent acceptés.
        Une archive illisible ou de structure incorrecte déclenche une erreur.
        Toute erreur du pipeline restaure intégralement le magasin.
        """
        now = now or datetime.now(timezone.utc)
        limit = now - RETENTION

        try:
            content = self.path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return 0

        rows = json.loads(content)
        if not isinstance(rows, list):
            raise ValueError(
                f"Archive invalide : une liste JSON est attendue dans {self.path}"
            )

        docs: list[RawDocument] = []

        for r in rows:
            if not isinstance(r, dict):
                continue

            source_id = r.get("source_id")
            if not isinstance(source_id, str):
                continue

            source = store.get_source(source_id)
            if source is None:
                continue

            fetched = _parse(r.get("fetched_at"))
            published = _parse(r.get("published_at"))
            title = r.get("title")
            if (
                fetched is None
                or not isinstance(title, str)
                or not title
                or (published or fetched) < limit
            ):
                continue

            document_id = r.get("document_id")
            doc_kwargs = {
                "source_id": source_id,
                "title": title,
                "text": str(r.get("text") or ""),
                "fetched_at": fetched,
                "url": r.get("url") if isinstance(r.get("url"), str) else None,
                "published_at": published,
            }
            if isinstance(document_id, str) and document_id:
                doc_kwargs["id"] = document_id

            doc_kwargs["editorial_metadata"] = (
                _restore_editorial_metadata(r, source)
            )

            doc = RawDocument(**doc_kwargs)
            docs.append(doc)

        docs.sort(key=lambda d: d.published_at or d.fetched_at)

        with store.transaction():
            for doc in docs:
                process_document(
                    store, doc, within_transaction=True
                )

        return len(docs)
