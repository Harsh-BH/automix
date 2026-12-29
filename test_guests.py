"""Guests can only list titles and ask: over real HTTP, from two "phones" (127.0.0.2 and 127.0.0.3)."""
import json
from http.client import HTTPConnection

import guests as g

SONGS = [(c * 16, f"Song {c}") for c in "abcdef"]
a, b, c, d, e, f = (i for i, _ in SONGS)


def test_guests_can_only_list_and_ask():
    g.network, g.PORT = lambda: ("127.0.0.1", "Party Wi-Fi"), 0
    party = g.Guests(lambda: SONGS)
    assert party.tell({"played": [a], "now": "x"}) == {"url": "", "wifi": "", "wishes": []}  # closed: nothing listens, nothing is kept
    url = party.tell({"open": True})["url"]
    host = url.removeprefix("http://")

    def call(method, path, body=None, phone=2, headers={}):
        link = HTTPConnection(host, timeout=5, source_address=(f"127.0.0.{phone}", 0))
        link.request(method, path, body if body is None or isinstance(body, bytes) else json.dumps(body), headers)
        r = link.getresponse()
        text = r.read()
        return r.status, json.loads(text) if "json" in r.headers["Content-Type"] else text

    ask = lambda i, phone=2, name="": call("POST", "/ask", {"id": i, "name": name}, phone)
    state = lambda i, phone=2: next(s for s in call("GET", "/songs", phone=phone)[1]["songs"] if s["id"] == i)
    waiting = lambda: [(w["id"], w["names"]) for w in party.tell({})["wishes"] if w["state"] == "waiting"]

    # the pages are there, and nothing else is
    assert b"Ask for a song" in call("GET", "/")[1] and all(call("GET", p)[0] == 200 for p in ("/ask.js", "/style.css"))
    for method, path in [("GET", "/ui.js"), ("GET", "/../server.py"), ("GET", f"/audio/{a}"), ("POST", "/plan"), ("POST", "/add"), ("POST", "/guests")]:
        assert call(method, path, {} if method == "POST" else None)[0] == 404, path
    for headers in ({"Host": "evil.example"}, {"Origin": "http://evil.example"}):
        assert call("POST", "/ask", {"id": a}, headers=headers)[0] == 403
    for bad in (b"", b"{", b"[]", b"5", b'{"id": []}', b'{"id": "nope"}', b"x" * 1001):
        assert call("POST", "/ask", bad)[0] == 400, bad
    assert waiting() == []

    # two phones want the same song: one wish, two names; asking twice changes nothing
    assert ask(a, 2, "  Pri\nya\u202e \x07")[0] == 200 and ask(a, 2, "Priya")[0] == 200 and ask(a, 3, "x" * 99)[0] == 200
    assert waiting() == [(a, ["Priya", "x" * 24])]
    assert state(a)["mine"] and state(a)["asked"] == 2 and not state(b)["mine"]

    # three waiting per phone, and an answer makes room
    assert ask(b)[0] == ask(c)[0] == 200 and ask(d)[0] == 400 and ask(d, 3)[0] == 200
    party.tell({"answer": b, "state": "no"})
    assert ask(e)[0] == 200 and state(b)["state"] == "no" and ask(b, 3)[0] == 400
    party.tell({"answer": a, "state": "yes"})
    party.tell({"answer": c, "state": "banana"})
    assert state(a)["state"] == "yes" and state(c)["state"] == "waiting"

    # what has played can't be asked for, and leaves the DJ's list
    party.tell({"played": [a, c, f], "now": "Song a"})
    assert state(a)["state"] == state(f)["state"] == "played" and ask(f)[0] == 400
    assert [w["id"] for w in party.tell({})["wishes"]] == [b, d, e] and call("GET", "/songs")[1]["now"] == "Song a"

    party.tell({"open": False})
    try:
        call("GET", "/")
        assert False, "still open"
    except ConnectionRefusedError:
        pass
    assert party.tell({"open": True})["wishes"] == []
    party.close()


if __name__ == "__main__":
    test_guests_can_only_list_and_ask()
    print("ok test_guests_can_only_list_and_ask")
