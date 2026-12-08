import { api } from "./api.js";
import { clear, h, svgEl } from "./dom.js";
import { LEVELS, levelOf } from "./levels.js";
import { ATTRIBUTION } from "./mercator.js";
import { createMap } from "./map.js";
import { BORDERS_ATTRIBUTION, loadBordersProgressive } from "./borders.js";

const EV_PAGE = 40;
const EVENT_LIMIT = 500;
const state = { alerts: [], alertsExternal: false, showAcked: false, risk: [], events: [], meta: null, region: "", country: "", domain: "", channel: "", evLimit: EV_PAGE, sig: "", selected: null, byIso: {}, mode: "sat", map: null, borders: undefined, tileNote: null, eventsPending: false, eventsError: false };
let eventRequest = 0;
let coverageSignature = "";
let sourceRefresh;
const $ = (id) => document.getElementById(id);
const fmtDate = (iso) => new Date(iso).toLocaleDateString("fr-FR", { day: "2-digit", month: "short" });

const scoreOf = (r) => (state.domain ? r.domain_scores[state.domain] ?? 0 : r.score);
const visible = (r) => !state.region || r.region === state.region;
const isSocial = (src) => src.channel === "social";
/** Canal d'un événement : "media", "social" (réseaux sociaux seuls : non confirmé) ou "mixed". */
function channelOf(e) {
  const srcs = e.sources ?? [];
  const social = srcs.filter(isSocial).length;
  return social === 0 ? "media" : social === srcs.length ? "social" : "mixed";
}
const inScope = (e) => (!state.region || e.region === state.region) && (!state.country || e.country === state.country)
  && (!state.domain || e.domain === state.domain)
  && (!state.channel || (state.channel === "social" ? channelOf(e) !== "media" : channelOf(e) !== "social"));
const shortName = (name) => { const n = String(name ?? "").split(" (")[0]; return n.length > 22 ? n.slice(0, 21) + "…" : n; };

/** Un bouton par source : article (médias) ou publication (réseaux sociaux). Liens filtrés http/https côté serveur. */
function sourceLinks(sources) {
  const links = (sources ?? []).filter((s) => s.url);
  if (!links.length) return h("span", { class: "muted", title: "Pas de lien disponible" }, "–");
  return h("span", { class: "links" }, links.map((s) => {
    const social = isSocial(s);
    const verb = social ? "Voir la publication" : "Lire l'article";
    const label = links.length > 1 ? shortName(s.source_name) : social ? "Post" : "Lire";
    return h("a", {
      class: social ? "btn btn-social" : "btn", href: s.url, target: "_blank", rel: "noopener noreferrer",
      title: `${verb} — ${s.source_name ?? s.source_id}${social ? " (non vérifiée)" : ""}`,
      "aria-label": `${verb} : ${s.source_name ?? s.source_id}`,
    }, `${label} ↗`);
  }));
}
const CHANNEL_TAGS = {
  social: ["tag warn", "Réseaux sociaux seuls · non confirmé"],
  mixed: ["tag", "Médias + réseaux sociaux"],
};
const channelTag = (e) => { const t = CHANNEL_TAGS[channelOf(e)]; return t ? h("span", { class: t[0] }, t[1]) : null; };

const fmtDateTime = (iso) => new Date(iso).toLocaleString("fr-FR", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });

function renderAlerts() {
  const open = state.alerts.filter((a) => a.status === "new");
  const rank = { critical: 3, high: 2, moderate: 1, low: 0 };
  const shown = state.alerts.filter((a) => state.showAcked || a.status === "new")
    .sort((a, b) => (a.status === "new") !== (b.status === "new") ? (a.status === "new" ? -1 : 1)
      : rank[b.level] - rank[a.level] || b.created_at.localeCompare(a.created_at)) // à traiter d'abord, puis gravité, puis récence
    .slice(0, 30);
  $("al-sub").textContent = `· ${open.length} à traiter`;
  const list = $("al-list");
  clear(list);
  if (!shown.length) list.append(h("li", { class: "muted" }, state.meta.demo
    ? "Alertes réelles indisponibles en démonstration."
    : !state.alertsData ? "Le service d’alertes est momentanément indisponible."
      : "Aucune alerte réelle répondant aux critères de vérification."));
  for (const a of shown) {
    const unconfirmed = a.verification === "unconfirmed_social";
    list.append(h("li", { class: `al-item lv-${a.level}${a.status === "ack" ? " ack" : ""}` },
      badge(a.level, a.level_label),
      h("div", {},
        h("div", { class: "al-title" }, `${a.country_name} — ${a.title}`),
        h("div", { class: "muted small" }, `${a.domain_label} · publiée ${fmtDateTime(a.event_time)} · détectée ${fmtDateTime(a.created_at)}`),
        a.reason === "escalation" ? h("span", { class: "tag warn" }, "Escalade : niveau relevé") : null,
        h("span", { class: unconfirmed ? "tag warn" : "tag" }, a.verification_label)),
      h("div", { class: "al-act" },
        sourceLinks(a.sources.map((s) => ({ ...s, source_name: s.name }))),
        h("a", { class: "muted small", href: a.map_url, target: "_blank", rel: "noopener noreferrer", title: "Recherche du pays sur OpenStreetMap : localisation approximative" }, "Carte ↗"),
        a.status === "new"
          ? h("button", { type: "button", class: "btn ack", onclick: (e) => ackAlert(a.id, e.currentTarget) }, "Acquitter")
          : h("span", { class: "muted small" }, `Acquittée par ${a.acked_by}`))));
  }
  $("al-note").textContent = state.meta.demo ? "" :
    "Une alerte exige deux éditeurs distincts et des articles datés des 48 dernières heures."
    + (state.alertsExternal ? " Des notifications externes peuvent être envoyées selon les règles." : "");
}

async function ackAlert(id, button) {
  button.disabled = true;
  try {
    const done = await api.ackAlert(id);
    state.alerts = state.alerts.map((a) => (a.id === done.id ? done : a));
    renderAlerts();
  } catch (err) {
    button.disabled = false;
    button.title = err.message;
    button.textContent = "Échec : réessayer";
  }
}

async function renderRules() {
  const ul = $("al-rules-list");
  try {
    const rules = await api.alertRules();
    clear(ul);
    for (const r of rules) {
      const crit = [`niveau ≥ ${r.min_level}`, r.region && `région ${r.region}`, r.countries.length && `pays ${r.countries.join(", ")}`,
        r.domains.length && `thèmes ${r.domains.join(", ")}`, r.keywords.length && `mots-clés ${r.keywords.join(", ")}`,
        r.include_social ? "réseaux sociaux inclus (non confirmés)" : "médias seulement",
        r.webhook_host && `webhook ${r.webhook_host}`, r.emails && `${r.emails} e-mail(s)`, r.quiet_hours && `silence ${r.quiet_hours}`].filter(Boolean);
      ul.append(h("li", {}, h("b", {}, r.name), r.active ? "" : " (inactive)", " : ", crit.join(" ; ")));
    }
  } catch { /* règles non disponibles : l'onglet reste vide */ }
}

const badge = (level, label) => h("span", { class: `badge lv-${level}` }, label);

function renderFilters() {
  const region = $("f-region"), country = $("f-country"), domain = $("f-domain");
  region.append(h("option", { value: "" }, "Toute l'Afrique"));
  for (const [k, v] of Object.entries(state.meta.regions)) region.append(h("option", { value: k }, v));
  domain.append(h("option", { value: "" }, "Tous les thèmes"));
  for (const [k, v] of Object.entries(state.meta.domains)) domain.append(h("option", { value: k }, v));
  country.append(h("option", { value: "" }, "Tous les pays"));
  for (const row of [...state.risk].sort((a, b) => a.country_name.localeCompare(b.country_name, "fr"))) {
    country.append(h("option", { value: row.iso3 }, row.country_name));
  }
  region.addEventListener("change", () => {
    state.region = region.value;
    if (state.region && state.country && state.byIso[state.country].region !== state.region) {
      state.country = country.value = "";
    }
    changeEventScope();
  });
  country.addEventListener("change", () => {
    state.country = country.value;
    if (state.country) {
      state.selected = state.country;
      if (state.region && state.byIso[state.country].region !== state.region) state.region = region.value = "";
    }
    changeEventScope();
  });
  domain.addEventListener("change", () => { state.domain = domain.value; changeEventScope(); });
  const channel = $("f-channel");
  for (const [k, v] of [["", "Toutes les sources"], ["media", "Médias"], ["social", "Réseaux sociaux"]]) channel.append(h("option", { value: k }, v));
  channel.addEventListener("change", () => { state.channel = channel.value; render(); });
}

function changeEventScope() {
  state.events = [];
  state.evLimit = EV_PAGE;
  state.eventsPending = true;
  state.eventsError = false;
  render();
  refreshEvents();
}

function renderKpis() {
  const rows = state.risk.filter((row) => visible(row) && (!state.country || row.iso3 === state.country));
  const withEvents = rows.filter((r) => r.event_count > 0).length;
  const evs = state.events.filter(inScope);
  const critical = evs.filter((e) => e.level === "critical" || e.level === "high").length;
  const top = [...rows].filter((r) => r.event_count > 0).sort((a, b) => scoreOf(b) - scoreOf(a))[0];
  const kpi = (value, label) => h("div", { class: "kpi" }, h("b", {}, String(value)), h("span", { class: "muted" }, label));
  clear($("kpis"));
  $("kpis").append(
    kpi(rows.length, "pays dans la sélection"),
    kpi(state.eventsPending ? "…" : evs.length, "événements chargés"),
    kpi(state.eventsPending ? "…" : critical, "élevés ou critiques dans la sélection"),
    kpi(`${withEvents}/${rows.length}`, "pays avec données"),
    kpi(top ? top.country_name : "–", "score le plus haut"),
  );
}

async function renderCoverage() {
  const target = $("coverage");
  if (state.meta.demo) {
    target.replaceChildren(h("p", { class: "muted" }, "La couverture réelle s’affiche lorsque la collecte est active."));
    return;
  }
  try {
    const data = await api.coverage();
    const byCountry = data.country_media;
    if (!byCountry) throw new Error("Couverture détaillée indisponible");
    const signature = JSON.stringify([byCountry, data.last_collected_at]);
    if (signature === coverageSignature) return;
    coverageSignature = signature;
    const observedFor = ({ iso3 }) => byCountry[iso3]?.publishers_observed ?? 0;
    const countries = [...state.risk].sort((a, b) => observedFor(a) - observedFor(b)
      || a.country_name.localeCompare(b.country_name, "fr"));
    const observed = countries.filter(({ iso3 }) => byCountry[iso3]?.publishers_observed > 0).length;
    const multiple = countries.filter(({ iso3 }) => byCountry[iso3]?.publishers_observed > 1).length;
    const targeted = countries.filter(({ iso3 }) => byCountry[iso3]?.feeds_configured > 0).length;
    $("coverage-window").textContent = `· ${data.window_days} derniers jours`;
    const open = target.querySelector("details")?.open ?? false;
    const header = ["Pays", "Flux ciblés configurés", "Flux avec articles datés conservés", "Éditeurs observés dans ce pays"];
    const rows = countries.map(({ iso3, country_name }) => h("tr", {},
      h("th", { scope: "row" }, country_name),
      h("td", {}, String(byCountry[iso3]?.feeds_configured ?? 0)),
      h("td", {}, String(byCountry[iso3]?.feeds_with_articles ?? 0)),
      h("td", {}, String(byCountry[iso3]?.publishers_observed ?? 0))));
    target.replaceChildren(
      h("p", {}, h("strong", {}, `${observed}/${countries.length}`), " pays avec au moins un article exploité et daté",
        ` · ${multiple} avec au moins deux éditeurs observés · ${targeted} ciblés par un flux configuré`),
      h("p", { class: "muted small" }, "Le pays ciblé par un flux peut différer du pays où se déroule l’événement. Deux éditeurs observés peuvent avoir traité des événements différents."),
      data.last_collected_at ? h("p", { class: "muted small" }, `Derniers articles en base collectés le ${fmtDateTime(data.last_collected_at)}.`) : null,
      h("details", { open }, h("summary", {}, "Voir la couverture des pays"),
        h("div", { class: "table-wrap coverage-countries" },
          h("table", {}, h("thead", {}, h("tr", {}, header.map((label) => h("th", { scope: "col" }, label)))),
            h("tbody", {}, rows)))));
  } catch {
    if (!coverageSignature) target.textContent = "Couverture momentanément indisponible.";
  }
}

function renderLegend() {
  clear($("legend"));
  for (const l of LEVELS) $("legend").append(h("li", {}, h("i", { class: `lv-${l.key}` }), l.label));
  $("legend").append(h("li", {}, h("i", { class: "lv-none" }), "Aucune donnée"));
}

function renderMap() {
  const svg = $("map");
  const sat = state.mode === "sat";
  for (const [id, on] of [["mode-sat", sat], ["mode-map", !sat]]) $(id).setAttribute("aria-pressed", String(on));
  const tip = document.querySelector(".tip") || document.body.appendChild(h("div", { class: "tip", hidden: true }));
  state.map ??= createMap(svg, {
    onSelect: (iso) => select(iso),
    onNote: (msg) => { state.tileNote = msg; updateNote(); },
    tip,
    basemap: state.mode,
  });
  state.map.setBasemap(state.mode);
  if (state.borders) state.map.setBorders(state.borders);
  state.map.update(state.risk.map((r) => {
    const score = scoreOf(r);
    const label = r.event_count ? Math.round(score) : "aucune donnée";
    return { iso3: r.iso3, name: r.country_name, level: r.event_count ? levelOf(score) : "none", visible: visible(r),
      selected: state.selected === r.iso3, aria: `${r.country_name} : ${label}`, tip: `${r.country_name} · ${label}` };
  }));
  $("map-sub").textContent = state.domain ? `· ${state.meta.domains[state.domain]}` : "· score global";
  updateNote();
}

function updateNote() {
  const sat = state.mode === "sat";
  const parts = [];
  if (sat) parts.push(state.tileNote ?? ATTRIBUTION);
  parts.push(state.borders ? BORDERS_ATTRIBUTION : state.borders === null
    ? "Frontières indisponibles (réseau ?) : un point par pays est affiché à la place."
    : "Chargement des frontières…");
  $("map-note").textContent = parts.join(" · ");
}

function renderDetail() {
  const el = $("detail");
  clear(el);
  const r = state.byIso[state.selected];
  if (!r) { el.append(h("h2", {}, "Pays"), h("p", { class: "muted" }, "Sélectionnez un pays sur la carte ou dans le classement.")); return; }
  el.append(
    h("h2", {}, r.country_name, " ", badge(r.event_count ? r.level : "none", r.event_count ? r.level_label : "Aucune donnée")),
    h("div", { class: "score" }, String(Math.round(r.score)), h("span", { class: "muted small" }, " / 100 · score global")),
    h("p", { class: "muted small" }, `Tendance 30 j : ${r.trend_30d >= 0 ? "+" : ""}${Math.round(r.trend_30d)} · confiance ${({ low: 'faible', medium: 'moyenne', high: 'élevée' })[r.confidence] ?? r.confidence} · ${r.source_count} source(s), ${r.language_count} langue(s)`),
  );
  for (const [d, label] of Object.entries(state.meta.domains)) {
    const v = r.domain_scores[d] ?? 0;
    el.append(h("div", { class: "row" }, h("span", {}, label), h("div", { class: "bar" }, h("div", { style: `width:${Math.min(v, 100)}%` })), h("span", { class: "muted" }, String(Math.round(v)))));
  }
  if (r.notes.length) el.append(h("ul", { class: "notes" }, r.notes.map((n) => h("li", {}, n))));
  el.append(h("h2", {}, "Contributions au score"));
  if (!r.contributions.length) el.append(h("p", { class: "muted" }, "Aucun événement dans la fenêtre d'analyse."));
  for (const c of r.contributions) {
    const ev = state.events.find((e) => e.id === c.event_id);
    el.append(h("div", { class: "row contrib" }, h("span", {}, c.title), sourceLinks(ev?.sources), h("span", { class: "muted" }, `+${c.points.toFixed(1)}`)));
  }
}

function renderEvents() {
  const evs = state.events.filter(inScope);
  const t = $("events");
  clear(t);
  const shown = evs.slice(0, state.evLimit);
  const columns = ["Date", "Pays", "Événement", "Thème", "Fiabilité et recoupement", "Criticité estimée", "Lire"];
  const rows = shown.map((e) => h("tr", { "data-country": e.country },
    h("td", {}, fmtDate(e.occurred_at)),
    h("td", {}, h("button", { type: "button", class: "country-button" }, state.byIso[e.country]?.country_name ?? e.country)),
    h("td", {}, e.title, channelTag(e), e.evidence?.length ? h("small", { class: "muted evid" }, `Indices : ${e.evidence.join(", ")}`) : null,
      e.summary && e.summary !== e.title ? h("details", { class: "muted small" },
        h("summary", {}, "Résumé"), h("p", {}, e.summary)) : null),
    h("td", {}, state.meta.domains[e.domain], h("small", { class: "muted evid" }, e.event_type_label)),
    h("td", {}, e.admiralty, h("small", { class: "muted evid" },
      e.media_publisher_count > 1 ? `${e.media_publisher_count} éditeurs liés`
        : e.media_publisher_count === 1 ? "Un éditeur lié · à recouper"
          : "Aucun éditeur avec lien")),
    h("td", { title: `Probabilité ${e.probability}/5 × impact ${e.impact}/5` }, badge(e.level, `${e.criticality}/25 ${e.level_label}`)),
    h("td", {}, sourceLinks(e.sources), h("a", { class: "btn btn-flash", href: `deliverables.html?new=flash_alert&country=${encodeURIComponent(e.country)}&start=${encodeURIComponent(String(e.occurred_at).slice(0, 10))}`, title: "Préparer une alerte flash à partir de cet événement" }, "Flash"))));
  if (!rows.length) {
    const message = state.eventsPending ? "Chargement des événements…"
      : state.eventsError ? "Impossible de charger les événements. Réessayez dans un instant."
        : "Aucun événement ne correspond aux filtres.";
    rows.push(h("tr", {}, h("td", { colspan: columns.length, class: "muted" }, message)));
  }
  t.append(
    h("thead", {}, h("tr", {}, columns.map((name) => h("th", { scope: "col" }, name)))),
    h("tbody", {}, rows),
  );
  $("ev-sub").textContent = state.eventsPending || state.eventsError ? ""
    : `· ${shown.length < evs.length ? `${shown.length} sur ${evs.length}` : evs.length}${state.events.length === EVENT_LIMIT ? ` · max. ${EVENT_LIMIT} du serveur` : ""}`;
  const more = $("ev-more-wrap");
  clear(more);
  if (shown.length < evs.length) {
    more.append(h("button", { type: "button", class: "btn more", onclick: () => { state.evLimit += EV_PAGE; renderEvents(); } },
      `Afficher ${Math.min(EV_PAGE, evs.length - shown.length)} de plus`));
  }
}

function renderRanking() {
  const ol = $("ranking");
  clear(ol);
  const rows = state.risk.filter(visible).sort((a, b) => scoreOf(b) - scoreOf(a));
  for (const r of rows) {
    ol.append(h("li", {}, h("button", {
      type: "button", class: "country-button", onclick: () => select(r.iso3, { focus: true }),
    }, h("span", {}, r.country_name),
    badge(r.event_count ? levelOf(scoreOf(r)) : "none", r.event_count ? String(Math.round(scoreOf(r))) : "–"))));
  }
}

const REASON_LABELS = { no_country: "sans pays reconnu", ambiguous_country: "pays ambigu", foreign_focus: "titre sur un pays hors Afrique", stale: "ancien article republié", no_domain: "sans thème reconnu" };
const reasonText = (reasons) => {
  const parts = Object.entries(reasons ?? {}).map(([k, v]) => `${v} ${REASON_LABELS[k] ?? k}`);
  return parts.length ? ` (${parts.join(", ")})` : "";
};

// Cumul en base + dernier cycle : après le 2e cycle tout est « déjà connu », le dernier cycle seul afficherait « 0 rattachés ».
const sourceStatus = (r) => {
  const fresh = r.documents - (r.duplicates ?? 0);
  const parts = [`${r.total ?? r.documents} documents en base (${r.total_routed ?? r.routed} rattachés à un pays/thème, ${r.total_unrouted ?? r.unrouted} à qualifier)`,
    `dernière collecte : ${r.documents} lus, ${fresh} nouveaux`];
  if (r.skipped) parts.push(`${r.skipped} ignorés (sans titre ni texte)`);
  if (!r.documents) parts.push("flux vide : aucun élément renvoyé");
  return parts.join(" ; ") + (fresh > 0 ? reasonText(r.reasons) : "");
};

async function renderUnrouted(el) {
  let items;
  try { items = await api.unrouted(); } catch { return; }
  if (!items.length) return;
  el.append(h("details", {}, h("summary", {}, `Derniers articles à qualifier (10 par source au plus ; ${items.length})`),
    h("ul", {}, items.map((d) => h("li", {}, `[${d.source_id}] ${d.title} — `, h("span", { class: "muted" }, REASON_LABELS[d.reason] ?? d.reason))))));
}

async function renderSources() {
  const el = $("sources");
  let info;
  try { info = await api.sources(); } catch { return; }
  const previous = el.querySelector("details")?.open ?? false;
  clear(el);
  if (!info.sources) { el.append("Mode démonstration : aucune source réelle connectée."); return; }
  const reports = Object.fromEntries(info.reports.map((r) => [r.source_id, r]));
  const feeds = info.sources.filter((source) => source.kind === "rss");
  const active = feeds.filter((source) => source.active);
  const read = active.filter((source) => reports[source.id]?.ok).length;
  const reported = active.filter((source) => reports[source.id]).length;
  const failed = reported - read;
  const dns = active.filter((source) => /\bDNS\b/i.test(reports[source.id]?.error ?? "")).length;
  const failures = failed ? ` · ${failed} en échec${dns ? ` (dont ${dns} DNS)` : ""}` : "";
  el.append(h("details", { open: previous },
    h("summary", {}, `Sources · ${read}/${active.length} flux actifs lus${failures}${reported < active.length ? " · collecte en cours" : ""}`),
    h("ul", {}, feeds.map((s) => {
    const r = reports[s.id];
    const status = !s.active ? "inactive" : !r ? "collecte en cours…"
      : r.ok ? sourceStatus(r)
      : null;
    return h("li", {}, `${s.name} (fiabilité ${s.reliability}${s.channel === "social" ? ", réseau social" : ""}) : `, status ?? h("span", { class: "err" }, `échec — ${r.error}`));
  }))));
  if (active.some(({ id }) => id.startsWith("allafrica-"))) {
    el.append(h("p", { class: "muted" }, "Titres relayés par ", h("a", { href: "https://allafrica.com/", target: "_blank", rel: "noopener" }, "AllAfrica")));
  }
  if (state.meta && !state.meta.demo) await renderUnrouted(el);
  clearTimeout(sourceRefresh);
  if (reported < active.length) sourceRefresh = setTimeout(() => { if (!document.hidden) refreshAll(); }, 15000);
}

async function refreshEvents() {
  const request = ++eventRequest;
  const params = { limit: EVENT_LIMIT };
  if (state.region) params.region = state.region;
  if (state.country) params.country = state.country;
  if (state.domain) params.domain = state.domain;
  try {
    const events = await api.events(params);
    if (request !== eventRequest) return;
    state.events = events;
    state.eventsError = false;
  } catch {
    if (request !== eventRequest) return;
    state.eventsError = true;
  }
  state.eventsPending = false;
  renderKpis();
  renderEvents();
}

async function refreshDashboard() {
  try {
    const [risk, al] = await Promise.all([api.risk(), api.alerts({ limit: 100 }).catch(() => state.alertsData)]);
    const sig = JSON.stringify([risk, al]);
    if (sig !== state.sig) { // rien n'a changé : on évite de reconstruire carte, tableau et classement
      Object.assign(state, { sig, risk, alertsData: al, alerts: state.meta.demo ? [] : al?.alerts ?? [],
        alertsExternal: !!al?.external, byIso: Object.fromEntries(risk.map((r) => [r.iso3, r])) });
      render();
    }
  } catch { /* on garde l'affichage actuel */ }
}

function refreshAll() {
  return Promise.allSettled([refreshDashboard(), refreshEvents(), renderCoverage(), renderSources()]);
}

function setMode(mode) { state.mode = mode; renderMap(); }

function select(iso3, { focus = false } = {}) {
  state.selected = iso3;
  renderMap(); renderDetail(); // le reste (KPI, tableau, classement) ne dépend pas de la sélection
  if (focus && state.map) state.map.focus(iso3);
}
function render() { renderAlerts(); renderKpis(); renderMap(); renderDetail(); renderEvents(); renderRanking(); }

/** Vue partageable : ?region=WEST&domain=SEC#MLI (valeurs inconnues ignorées). */
function applyUrlState() {
  const q = new URLSearchParams(location.search);
  if (q.get("region") in state.meta.regions) { state.region = q.get("region"); $("f-region").value = state.region; }
  if (q.get("domain") in state.meta.domains) { state.domain = q.get("domain"); $("f-domain").value = state.domain; }
  const country = (q.get("country") ?? "").toUpperCase();
  if (state.byIso[country]) {
    state.country = state.selected = $("f-country").value = country;
    if (state.region && state.byIso[country].region !== state.region) state.region = $("f-region").value = "";
  }
  if (["media", "social"].includes(q.get("channel"))) { state.channel = q.get("channel"); $("f-channel").value = state.channel; }
  if (q.get("map") === "map") state.mode = "map";
  const iso = location.hash.slice(1).toUpperCase();
  if (iso in state.byIso) state.selected = iso;
}

async function main() {
  try {
    const [meta, risk] = await Promise.all([api.meta(), api.risk()]);
    const al = meta.demo ? null : await api.alerts({ limit: 100 }).catch(() => null);
    Object.assign(state, { meta, risk, eventsPending: true, alertsData: al, alerts: al?.alerts ?? [],
      alertsExternal: !!al?.external, byIso: Object.fromEntries(risk.map((r) => [r.iso3, r])) });
    const banner = $("demo-banner");
    banner.hidden = false;
    banner.textContent = meta.mode === "live"
      ? "Veille sur sources réelles"
      : "Données fictives de démonstration";
    renderFilters(); applyUrlState(); renderLegend();
    $("events").addEventListener("click", (e) => { // délégation : un seul écouteur ; les liens gardent leur comportement
      const row = e.target.closest("tr[data-country]");
      if (row && !e.target.closest("a, details")) select(row.dataset.country, { focus: true });
    });
    $("mode-sat").addEventListener("click", () => setMode("sat"));
    $("mode-map").addEventListener("click", () => setMode("map"));
    $("zoom-in").addEventListener("click", () => state.map?.zoomBy(1.6));
    $("zoom-out").addEventListener("click", () => state.map?.zoomBy(1 / 1.6));
    $("zoom-reset").addEventListener("click", () => state.map?.reset());
    render();
    loadBordersProgressive((b) => { state.borders = b; state.map?.setBorders(b); updateNote(); }) // 110 m puis 50 m
      .then((level) => { if (!level) { state.borders = null; updateNote(); } });
    await Promise.allSettled([refreshEvents(), renderCoverage(), renderSources()]);
    state.sig = JSON.stringify([risk, al]);
    $("al-all").addEventListener("change", (e) => { state.showAcked = e.target.checked; renderAlerts(); });
    renderRules();
    if (!meta.demo) { // pas de rafraîchissement en arrière-plan : onglet masqué = aucun appel
      setInterval(() => { if (!document.hidden) refreshAll(); }, 60_000);
      document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshAll(); });
    }
  } catch (err) {
    document.querySelector("main").replaceChildren(h("p", { class: "card" }, `Impossible de charger les données : ${err.message}`));
  }
}
main();
