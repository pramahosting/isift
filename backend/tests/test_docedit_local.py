"""Sign & Edit "On this device": the server hears only the page count and what was done."""
from tests.test_room_access import client, login, signed_up   # noqa: F401  (fixtures)
from tests.test_entitlements import basic_user

def test_local_mode_keeps_the_plan_limits(client, monkeypatch):
    bh = basic_user(client, monkeypatch)
    say = lambda **body: client.post("/api/v1/docedit/local", json=body, headers=bh)
    assert say(action="open", pages=5, count=True).status_code == 200
    assert say(action="open", pages=6, count=True).status_code == 403
    assert say(action="edit", ref="abc").status_code == 200
    assert say(action="sign").status_code == 200
    assert say(action="nonsense").status_code == 400

def test_local_mode_needs_sign_in(client):
    assert client.post("/api/v1/docedit/local", json={"action": "sign"}).status_code in (401, 403)
