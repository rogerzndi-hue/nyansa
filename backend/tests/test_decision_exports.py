import io
import unittest
import zipfile
from datetime import datetime, timezone

from nyansa.deliverables.builder import build_report, parse_params
from nyansa.deliverables.catalog import DECISION_LABELS
from nyansa.deliverables.render import render_docx, render_html, watermark
from nyansa.deliverables.report import ReportStore
from nyansa.store import InMemoryStore


NOW = datetime(2026, 12, 8, 12, tzinfo=timezone.utc)


def report_for(language="fr", template_id="executive_brief"):
    params = parse_params({
        "template_id": template_id,
        "language": language,
        "analyst": "Analyste de recette",
        "organization": "Organisation de recette",
    })
    built = build_report(InMemoryStore(), params, NOW, demo=True)
    return ReportStore().create(built, "auteur", "analyst")


def long_description(start, end):
    filler = "Revue documentaire par le groupe de travail. " * 20
    return start + filler[: 499 - len(start) - len(end)] + " " + end


DECISION = {
    "proposal": long_description("Option de recette <A> & groupe. ", "Fin de la proposition."),
    "owner": "Équipe de recette",
    "due_date": "2026-12-16",
    "impact_if_deferred": long_description("Impact attendu en recette. ", "Fin de la conséquence."),
}


class DecisionExportsTest(unittest.TestCase):
    def test_html_and_docx_show_decision_before_supporting_sections(self):
        for language in ("fr", "en"):
            with self.subTest(language=language):
                report = report_for(language)
                report["meta"]["decision"] = DECISION
                labels = DECISION_LABELS[language]

                html = render_html(report)
                self.assertIn('class="decision"', html)
                self.assertLess(html.index(labels["heading"]), html.index(report["sections"][0]["title"]))
                self.assertIn("&lt;A&gt; &amp; groupe", html)
                self.assertIn("Fin de la proposition.", html)
                self.assertIn("Fin de la conséquence.", html)

                with zipfile.ZipFile(io.BytesIO(render_docx(report))) as archive:
                    xml = archive.read("word/document.xml").decode("utf-8")
                self.assertLess(xml.index(labels["heading"]), xml.index(report["sections"][0]["title"]))
                self.assertIn("&lt;A&gt; &amp; groupe", xml)
                self.assertIn("Fin de la proposition.", xml)
                self.assertIn("Fin de la conséquence.", xml)
                for key in ("proposal", "owner", "due_date", "impact_if_deferred"):
                    self.assertIn(labels[key], html)
                    self.assertIn(labels[key], xml)
                for key in ("owner", "due_date"):
                    self.assertIn(DECISION[key], html)
                    self.assertIn(DECISION[key], xml)

    def test_pdf_keeps_500_character_decision_fields_on_first_page(self):
        try:
            import pypdf
            import reportlab  # noqa: F401
        except ImportError:
            self.skipTest("pypdf ou reportlab absent")
        from nyansa.deliverables.pdf import render_pdf

        self.assertEqual(len(DECISION["proposal"]), 500)
        self.assertEqual(len(DECISION["impact_if_deferred"]), 500)
        for language in ("fr", "en"):
            with self.subTest(language=language):
                report = report_for(language)
                report["meta"]["decision"] = DECISION
                reader = pypdf.PdfReader(io.BytesIO(render_pdf(report)))
                first = reader.pages[0].extract_text()
                labels = DECISION_LABELS[language]
                self.assertIn(labels["heading"], first)
                self.assertIn(labels["impact_if_deferred"], first)
                self.assertIn(DECISION["due_date"], first)
                self.assertIn("Fin de la proposition.", first)
                self.assertIn("Fin de la conséquence.", first)

    def test_legacy_executive_cover_has_no_empty_decision_summary(self):
        report = report_for()
        report["meta"].pop("decision")
        self.assertNotIn('class="decision"', render_html(report))

    def test_archived_draft_keeps_unvalidated_watermark(self):
        report = report_for()
        report["status"] = "archived"
        self.assertIn("NON VALIDÉ", watermark(report))
        report["validated_at"] = "2026-12-08T12:00:00Z"
        self.assertNotIn("NON VALIDÉ", watermark(report))
