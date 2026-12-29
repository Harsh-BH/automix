"""uv run --no-project python test_hooks.py"""
import tempfile
from pathlib import Path

import hooks


def test_lyrics_are_read_and_empty_lines_kept():
    assert hooks.read_lrc("[ar: x]\n[00:09.50] one\n[01:02.00]\n[01:05]two") == [[9.5, "one"], [62.0, ""], [65.0, "two"]]


def test_only_the_same_recording_counts():
    found = [{"d": None}, {"d": 180}, {"d": 201.5}, {"d": 200.4}]
    assert hooks.closest(found, 200, lambda x: x["d"]) == {"d": 200.4}
    assert hooks.closest(found, 230, lambda x: x["d"]) is None


def test_lyrics_have_to_fit_the_singing():
    sung = lambda at: 20 <= at < 100
    lines = lambda a, b: [[float(k), "la"] for k in range(a, b, 2)]
    half, full, late = lines(60, 100), lines(20, 100), lines(50, 130)
    assert hooks.fitting([(None, full), (200, []), (200, half), (202, full), (201, late), (240, lines(20, 99))], 200, sung) == full
    assert hooks.fitting([(200, []), (200, late)], 200, sung) == late
    assert hooks.fitting([], 200, sung) == []


def test_the_title_is_heard_in_any_script():
    for title, line in (("Kala Chashma", "तेंनू काला चश्मा, जचदां ऐ"), ("Lak 28 Kudi Da", "ਲੱਕ 28 ਕੁੜੀ ਦਾ"), ("Koi Mil Gaya", "कोई मिल गया"),
                        ("Desi Girl", "My देसी girl"), ("Pungi", "pyaar ki pungi baja kar"), ("Chandigarh Mein", "दिला दूँ घर चंडीगढ़ में")):
        assert hooks.says(hooks.sound(line), hooks.sound(title)), (title, hooks.sound(line), hooks.sound(title))
    assert not hooks.says(hooks.sound("Dekha tumko jab se"), hooks.sound("You Are My Soniya"))
    w = hooks.weigh("Desi Girl", [[1, "hello"], [3, "my desi girl"], [5, "who is it"], [7, ""], [9, "who is it"]])
    assert [x[:2] for x in w] == [(1, 3), (3, 5), (5, 7), (9, 17)] and w[1][2] > w[2][2] > w[0][2] == 0


def test_offline_is_not_remembered_but_no_match_is():
    calls = []

    def offline(title, secs):
        calls.append("heat")
        raise OSError

    def nothing(*song):
        calls.append("lines")
        return []

    was = hooks.replayed, hooks.lyrics
    hooks.replayed, hooks.lyrics = offline, nothing
    try:
        with tempfile.TemporaryDirectory() as d:
            for _ in range(2):
                assert hooks.famous("x", 200, Path(d) / "hook.json", None) == {"lines": []}
    finally:
        hooks.replayed, hooks.lyrics = was
    assert calls == ["heat", "lines", "heat"]


def test_a_broken_file_is_replaced_and_a_good_one_left_alone():
    was = hooks.replayed, hooks.lyrics
    hooks.replayed, hooks.lyrics = lambda *_: [[1, 0.5]], lambda *_: []
    try:
        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / "hook.json"
            f.write_text("")  # an app closed while writing it
            assert hooks.famous("x", 200, f, None) == {"heat": [[1, 0.5]], "lines": []}
            before = f.stat()
            assert hooks.famous("x", 200, f, None) == {"heat": [[1, 0.5]], "lines": []}
            assert (f.stat().st_ino, f.stat().st_mtime_ns) == (before.st_ino, before.st_mtime_ns)
            assert [p.name for p in Path(d).iterdir()] == ["hook.json"]
    finally:
        hooks.replayed, hooks.lyrics = was


if __name__ == "__main__":
    for name, f in list(globals().items()):
        if name.startswith("test_"):
            f()
            print("ok", name)
