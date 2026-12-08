const SEVERITY = { critical: 3, high: 2, moderate: 1, low: 0 };
const MAX_PUBLICATION_GAP = 48 * 60 * 60 * 1000;
const AUTOMATIC_CHECK = new Intl.DateTimeFormat("fr-FR", {
  day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit",
  timeZone: "UTC", timeZoneName: "short",
});

function mediaLinks(alert) {
  const links = new Set();
  for (const source of alert.sources ?? []) {
    if (source.channel !== "media" || !source.url) continue;
    try {
      const url = new URL(source.url);
      if (url.protocol !== "https:" && url.protocol !== "http:") continue;
      url.hash = "";
      links.add(url.href);
    } catch {
      // Une référence sans URL exploitable ne participe pas au rapprochement.
    }
  }
  return links;
}

function sameIncident(left, right) {
  const a = left.alert;
  const b = right.alert;
  if (a.country !== b.country || a.domain !== b.domain) return false;
  if (a.event_id && a.event_id === b.event_id) return true;
  if (!a.published_sources_verified || !b.published_sources_verified) return false;
  const gap = Math.abs(left.publication - right.publication);
  if (!Number.isFinite(gap) || gap > MAX_PUBLICATION_GAP) return false;
  let shared = 0;
  for (const link of left.links) {
    if (right.links.has(link) && ++shared === 2) return true;
  }
  return false;
}

function recentFirst(a, b) {
  return b.created_at.localeCompare(a.created_at);
}

function priorityFirst(a, b) {
  return Number(b.status === "new") - Number(a.status === "new")
    || (SEVERITY[b.level] ?? -1) - (SEVERITY[a.level] ?? -1)
    || recentFirst(a, b);
}

export function groupAlerts(alerts) {
  const groups = [];
  for (const alert of [...alerts].sort(recentFirst)) {
    const item = { alert, links: mediaLinks(alert), publication: Date.parse(alert.event_time) };
    // Un signalement doit correspondre à toutes les entrées pour éviter les fusions par chaînage.
    const existing = groups.find((group) => group.every((other) => sameIncident(item, other)));
    if (existing) existing.push(item);
    else groups.push([item]);
  }
  return groups.map((group) => {
    const notices = group.map(({ alert }) => alert);
    const primary = [...notices].sort(priorityFirst)[0];
    return { primary, notices, open: notices.filter((notice) => notice.status === "new").length };
  }).sort((a, b) => priorityFirst(a.primary, b.primary));
}

export function automaticCheckTime(alert) {
  const time = Date.parse(alert.created_at);
  if (!alert.published_sources_verified || !Number.isFinite(time)) return null;
  return AUTOMATIC_CHECK.format(time);
}

const NEXT_CHECK = {
  SEC: "Demander au référent pays si des équipes, des sites ou des déplacements sont concernés.",
  GEO: "Vérifier avec le référent pays si une annonce ou une restriction modifie les opérations prévues.",
  GOV: "Vérifier avec le référent pays si le calendrier ou la mesure annoncée affecte les activités.",
};

export function nextAlertCheck(domain) {
  return NEXT_CHECK[domain] ?? "Vérifier avec le référent pays quels personnels ou activités pourraient être concernés.";
}
