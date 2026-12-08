import { strict as assert } from "node:assert";
import { test } from "node:test";
import { automaticCheckTime, groupAlerts } from "./alert-review.js";

function notice(id, urls, overrides = {}) {
  return {
    id, event_id: id, country: "MOZ", domain: "SEC", status: "new", level: "high",
    event_time: "2026-12-08T08:00:00Z", created_at: "2026-12-08T09:00:00Z",
    published_sources_verified: true,
    sources: urls.map((url) => ({ channel: "media", url })), ...overrides,
  };
}

const [a, b, c, d] = ["a", "b", "c", "d"].map((id) => `https://archive.example/${id}`);

test("le même événement garde ses signalements même après acquittement", () => {
  const first = notice("first", [], { status: "ack", level: "critical" });
  const later = notice("later", [], { event_id: first.event_id });
  const result = groupAlerts([first, later]);
  assert.equal(result.length, 1);
  assert.equal(result[0].primary.id, "later");
  assert.equal(result[0].open, 1);
  assert.equal(result[0].notices.length, 2);
});

test("deux liens médias communs rapprochent des signalements vérifiés de même zone et thème", () => {
  const first = notice("first", [a, b]);
  const later = notice("later", [a, `${b}#page`, c], { level: "critical" });
  const result = groupAlerts([first, later]);
  assert.deepEqual(result.map(({ primary, open }) => [primary.id, open]), [["later", 2]]);
});

test("un lien répété, un autre thème ou pays, un rapport ancien ou une preuve non vérifiée ne suffisent pas", () => {
  const first = notice("first", [a, b]);
  for (const later of [
    notice("later", [a, a, c]),
    notice("later", [a, b], { domain: "GEO" }),
    notice("later", [a, b], { country: "KEN" }),
    notice("later", [a, b], { event_time: "2026-12-05T08:00:00Z" }),
    notice("later", [a, b], { published_sources_verified: false }),
    notice("later", [], { sources: [{ channel: "social", url: a }, { channel: "social", url: b }] }),
  ]) assert.equal(groupAlerts([first, later]).length, 2);
});

test("le partage partiel entre groupes ne propage pas un rapprochement", () => {
  const result = groupAlerts([
    notice("first", [a, b]),
    notice("pivot", [a, b, c, d], { created_at: "2026-12-08T10:00:00Z" }),
    notice("last", [c, d], { created_at: "2026-12-08T11:00:00Z" }),
  ]);
  assert.equal(result.length, 2);
  assert.deepEqual(result.map(({ notices }) => notices.map(({ id }) => id)), [["last", "pivot"], ["first"]]);
});

test("l’horodatage qualifie uniquement le recoupement automatisé enregistré", () => {
  assert.match(automaticCheckTime(notice("verified", [])), /09:00.*UTC/);
  assert.equal(automaticCheckTime(notice("unknown", [], { published_sources_verified: false })), null);
  assert.equal(automaticCheckTime(notice("invalid", [], { created_at: "" })), null);
});
