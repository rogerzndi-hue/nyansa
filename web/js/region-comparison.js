import { h } from "./dom.js";

const SCORE_WINDOW_DAYS = 30;
const scoreNumber = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 1 });
const trendNumber = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 1, signDisplay: "exceptZero" });
const confidenceLabels = { low: "Faible · données insuffisantes", medium: "Moyenne", high: "Élevée" };

function observedPublishers(country, coverage, demo) {
  if (demo) return "Non mesuré en démo";
  if (coverage === undefined) return "Chargement…";
  if (coverage?.window_days !== SCORE_WINDOW_DAYS) return "Indisponible";
  const count = coverage.country_media?.[country.iso3]?.publishers_observed;
  if (!Number.isInteger(count) || count < 0) return "Indisponible";
  return count > 0 ? scoreNumber.format(count) : "Aucun observé";
}

export function renderRegionComparison(target, { risk, region, regionLabel, coverage, demo = false, onSelectCountry }) {
  const title = h("h2", {}, "Comparer les pays");
  if (!region) {
    target.replaceChildren(title, h("p", { class: "muted" }, "Sélectionnez une région pour comparer ses pays."));
    return;
  }

  const rows = risk.filter((country) => country.region === region).sort((a, b) =>
    Number(b.event_count > 0) - Number(a.event_count > 0)
    || b.score - a.score
    || a.country_name.localeCompare(b.country_name, "fr"));
  if (!rows.length) {
    target.replaceChildren(title, h("p", { class: "muted" }, "Aucun pays disponible pour cette région."));
    return;
  }

  const previousFocus = target.contains(document.activeElement) ? document.activeElement : undefined;
  const activeCountry = previousFocus?.dataset.compareCountry;
  const wasTableFocused = previousFocus?.classList.contains("comparison-scroll");
  const headings = ["Pays", "Score global / 100", "Écart (pts)", "Confiance", "Éditeurs médias observés"];
  const table = h("table", { id: "region-comparison-table" },
    h("thead", {}, h("tr", {}, headings.map((label) => h("th", { scope: "col" }, label)))),
    h("tbody", {}, rows.map((country) => {
      const hasEvents = country.event_count > 0;
      return h("tr", {},
        h("th", { scope: "row" },
          h("button", { type: "button", class: "country-button", "data-compare-country": country.iso3,
            "aria-label": `Ouvrir la fiche pays de ${country.country_name}`,
            onclick: () => onSelectCountry(country.iso3) }, country.country_name)),
        h("td", {}, hasEvents ? scoreNumber.format(country.score) : "Aucun événement"),
        h("td", {}, hasEvents ? trendNumber.format(country.trend_30d) : "Non calculé"),
        h("td", {}, hasEvents ? confidenceLabels[country.confidence] ?? "Indisponible" : "Données insuffisantes"),
        h("td", {}, observedPublishers(country, coverage, demo)));
    })));
  const scroller = h("div", { class: "table-wrap comparison-scroll", tabindex: 0, role: "region",
    "aria-label": "Tableau de comparaison des pays" }, table);

  target.replaceChildren(
    title,
    h("p", { class: "muted small" },
      `${regionLabel ?? region} · ${SCORE_WINDOW_DAYS} derniers jours. L’écart compare le score au score calculé il y a ${SCORE_WINDOW_DAYS} jours.`),
    scroller);
  if (activeCountry) {
    [...table.querySelectorAll("[data-compare-country]")]
      .find((button) => button.dataset.compareCountry === activeCountry)?.focus({ preventScroll: true });
  } else if (wasTableFocused) {
    scroller.focus({ preventScroll: true });
  }
}
