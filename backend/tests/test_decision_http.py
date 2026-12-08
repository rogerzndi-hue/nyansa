"""Circuit de la fiche de décision sur les deux interfaces HTTP."""

import http.client
from http.server import ThreadingHTTPServer
import json
from threading import Thread

import pytest

from nyansa.devserver import build_store, make_handler

DELIVERABLES = "/api/deliverables"
DECISION_TEMPLATE = {
    "template_id": "executive_brief",
    "analyst": "Awa",
    "organization": "Cellule veille de recette",
    "countries": ["MLI"],
}
DECISION = {
    "proposal": "Revoir les conditions de poursuite de la mission.",
    "owner": "Responsable régional",
    "due_date": "2026-12-15",
    "impact_if_deferred": "La décision de déplacement resterait en attente.",
}


def identity(user, role):
    return {"X-Dev-User": user, "X-Dev-Role": role, "X-Nyansa": "1"}


def fastapi_client(monkeypatch):
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    from fastapi.testclient import TestClient
    from nyansa.api import create_app

    monkeypatch.setenv("NYANSA_AUTH_MODE", "dev")
    monkeypatch.delenv("NYANSA_EDITORIAL_POLICY_ENABLED", raising=False)
    return TestClient(create_app(store=build_store()))


@pytest.fixture(params=["devserver", "fastapi"])
def call(request, monkeypatch):
    if request.param == "fastapi":
        with fastapi_client(monkeypatch) as client:
            def request_api(method, path, payload=None, *, user="awa", role="analyst"):
                response = client.request(method, path, json=payload, headers=identity(user, role))
                data = response.json() if response.headers["content-type"].startswith("application/json") else response.content
                return response.status_code, data

            yield request_api
        return

    with ThreadingHTTPServer(("127.0.0.1", 0), make_handler(build_store())) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()

        def request_api(method, path, payload=None, *, user="awa", role="analyst"):
            connection = http.client.HTTPConnection("127.0.0.1", server.server_address[1], timeout=10)
            try:
                body = json.dumps(payload) if payload is not None else None
                headers = {**identity(user, role), "Content-Type": "application/json"}
                connection.request(method, path, body=body, headers=headers)
                response = connection.getresponse()
                body = response.read()
                data = json.loads(body) if response.headers["content-type"].startswith("application/json") else body
                return response.status, data
            finally:
                connection.close()

        try:
            yield request_api
        finally:
            server.shutdown()
            thread.join()


def generate(call):
    code, report = call("POST", DELIVERABLES, DECISION_TEMPLATE)
    assert code == 201, report
    return f"{DELIVERABLES}/{report['id']}", report


def test_decision_fields_required_and_versioned(call):
    path, report = generate(call)
    assert report["meta"]["decision"] == dict.fromkeys(DECISION, "")
    for section in report["sections"]:
        if section["mode"] == "analyst":
            section["blocks"] = [{"id": "new", "kind": "estimate", "text": "Appréciation de recette."}]

    first_edit = {
        "expected_version": report["version"],
        "sections": report["sections"],
        "meta": {"decision": {"proposal": DECISION["proposal"], "owner": DECISION["owner"]}},
    }
    code, report = call("PUT", path, first_edit)
    assert code == 200, report
    assert report["version"] == first_edit["expected_version"] + 1
    assert report["meta"]["decision"] == first_edit["meta"]["decision"] | {"due_date": "", "impact_if_deferred": ""}
    code, error = call("POST", f"{path}/submit", {})
    assert code == 422 and error["issues"]

    invalid_edit = {"expected_version": report["version"], "meta": {"decision": {"due_date": "2026-02-30"}}}
    assert call("PUT", path, invalid_edit)[0] == 422
    _, after_invalid = call("GET", path)
    assert after_invalid["version"] == report["version"]
    assert after_invalid["meta"]["decision"] == report["meta"]["decision"]

    complete_edit = {
        "expected_version": report["version"],
        "meta": {"decision": {"due_date": DECISION["due_date"], "impact_if_deferred": DECISION["impact_if_deferred"]}},
    }
    code, report = call("PUT", path, complete_edit)
    assert code == 200 and report["meta"]["decision"] == DECISION
    code, changes = call("GET", f"{path}/diff?a={complete_edit['expected_version']}&b={report['version']}")
    assert code == 200
    decision_change = next(change for change in changes if change["key"] == "decision")
    assert decision_change["change"] == "modified"
    assert any(line.startswith("+") and DECISION["due_date"] in line for line in decision_change["lines"])
    assert any(line.startswith("+") and DECISION["impact_if_deferred"] in line for line in decision_change["lines"])
    assert call("POST", f"{path}/submit", {})[1]["status"] == "in_review"


def test_decision_role_separation_and_archiving(call):
    path, report = generate(call)
    executive = {"role": "executive", "user": "direction"}
    validator = {"role": "validator", "user": "bob"}
    listing = f"{DELIVERABLES}?template=executive_brief"
    assert call("GET", path, **executive)[0] == 403
    assert call("GET", f"{path}/export.html", **executive)[0] == 403
    assert report["id"] not in {row["id"] for row in call("GET", listing, **executive)[1]}

    for section in report["sections"]:
        if section["mode"] == "analyst":
            section["na"] = True
    update = {"expected_version": report["version"], "meta": {"decision": DECISION}, "sections": report["sections"]}
    assert call("PUT", path, update, **executive)[0] == 403
    assert call("PUT", path, update, **validator)[0] == 403
    assert call("PUT", path, update)[0] == 200
    assert call("POST", f"{path}/submit", {})[1]["status"] == "in_review"
    assert call("GET", path, **executive)[0] == 403
    assert call("POST", f"{path}/validate", {}, **executive)[0] == 403
    assert call("POST", f"{path}/validate", {}, role="validator", user="awa")[0] == 403

    code, validated = call("POST", f"{path}/validate", {}, **validator)
    assert code == 200 and validated["status"] == "validated" and validated["validated_by"] == "bob"
    code, visible = call("GET", path, **executive)
    assert code == 200 and visible["meta"]["decision"] == DECISION
    assert call("GET", f"{path}/export.html", **executive)[0] == 200
    assert call("PUT", path, {**update, "expected_version": validated["version"]}, **executive)[0] == 403
    assert call("POST", f"{path}/archive", {}, **executive)[0] == 403

    assert call("POST", f"{path}/archive", {}, **validator)[1]["status"] == "archived"
    assert call("GET", path, **executive)[0] == 200
    unvalidated, draft = generate(call)
    assert call("POST", f"{unvalidated}/archive", {})[1]["status"] == "archived"
    assert call("GET", unvalidated, **executive)[0] == 403
    assert call("GET", f"{unvalidated}/export.html", **executive)[0] == 403
    assert draft["id"] not in {row["id"] for row in call("GET", listing, **executive)[1]}


def test_fastapi_public_mode_keeps_decision_records_private(monkeypatch):
    analyst = identity("awa", "analyst")
    with fastapi_client(monkeypatch) as client:
        response = client.post(DELIVERABLES, json=DECISION_TEMPLATE, headers=analyst)
        assert response.status_code == 201, response.text
        report = response.json()
        linked = f"{DELIVERABLES}/{report['id']}"
        update = {"expected_version": report["version"], "meta": {"decision": DECISION}}
        response = client.put(linked, json=update, headers=analyst)
        assert response.status_code == 200, response.text
        before = response.json()

        monkeypatch.setenv("NYANSA_AUTH_MODE", "public")
        assert client.get(DELIVERABLES).status_code == 200
        assert report["id"] not in {row["id"] for row in client.get(DELIVERABLES).json()}
        for path in (linked, f"{linked}/versions", f"{linked}/check", f"{linked}/export.html"):
            assert client.get(path, headers=identity("awa", "admin")).status_code == 404
        hidden_update = {"expected_version": before["version"], "meta": {"decision": {"owner": "Autre responsable"}}}
        assert client.put(linked, json=hidden_update).status_code == 404
        for action in ("archive", "duplicate"):
            assert client.post(f"{linked}/{action}", json={}).status_code == 404

        response = client.post(DELIVERABLES, json=DECISION_TEMPLATE)
        assert response.status_code == 201, response.text
        legacy = response.json()
        assert "decision" not in legacy["meta"]
        assert client.get(f"{DELIVERABLES}/{legacy['id']}").status_code == 200

        monkeypatch.setenv("NYANSA_AUTH_MODE", "dev")
        after = client.get(linked, headers=analyst).json()
        assert (after["status"], after["version"], after["meta"]["decision"]) == ("draft", before["version"], DECISION)
