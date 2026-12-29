"""Where a song's famous part is, looked up by its name: YouTube's "most replayed" curve and timed lyrics from lrclib.net.
Only the song's name is sent. No match, or no internet, is fine: automix then goes by the sound alone."""
import json
import os
import re
import subprocess
import threading
import unicodedata
import urllib.parse
import urllib.request
from collections import Counter
from difflib import SequenceMatcher

SEARCH = ["uvx", "yt-dlp", "--ignore-config", "-q", "--no-warnings", "--skip-download", "-J"]
# Hindi consonants from U+0915 as the sound they make; Punjabi has the same table 0x100 higher
LETTERS = dict(zip([*range(0x915, 0x929), *range(0x92A, 0x931), 0x932, 0x933, *range(0x935, 0x939)],
                   "kkggnccjjnttddnttddn" "ppbbmyr" "ll" "vsss"))
NEAR = 2.5  # seconds two copies of a song may differ in length and still be the same recording


def read_lrc(text):
    """'[01:02.50] words' lines as [seconds, words]."""
    return [[int(m[1]) * 60 + float(m[2]), m[3].strip()] for m in re.finditer(r"^\[(\d+):(\d+(?:\.\d+)?)\](.*)$", text, re.M)]


def closest(found, secs, length):
    """The result whose length is nearest to the song's, if it can be the same recording."""
    near = [x for x in found if length(x) and abs(length(x) - secs) <= NEAR]
    return min(near, key=lambda x: abs(length(x) - secs), default=None)


def replayed(title, secs):
    r = subprocess.run([*SEARCH, "--", f"ytsearch6:{title} song"], capture_output=True, text=True, timeout=90,
                       stdin=subprocess.DEVNULL)
    if not r.stdout.strip():
        raise OSError("YouTube did not answer")
    v = closest([e for e in json.loads(r.stdout).get("entries") or [] if e and e.get("heatmap")], secs, lambda e: e.get("duration"))
    return [[p["start_time"], p["value"]] for p in v["heatmap"]] if v else []


def fitting(found, secs, sung):
    """The lyrics of this recording out of [(seconds, lines)]: the most lines shown while somebody sings. Some have a chorus
    missing or are timed for another version. sung(second) says if anyone sings."""
    # ponytail: only picks the best one there is; quiet rap fits so badly that another song's words can't be told from it
    fit = lambda lines: sum(1 if sung(at) else -3 for at, words in lines if words)
    return max((lines for d, lines in found if lines and d and abs(d - secs) <= NEAR), key=fit, default=[])


def lyrics(title, secs, sung):
    url = "https://lrclib.net/api/search?" + urllib.parse.urlencode({"q": title})
    with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "automix"}), timeout=20) as r:
        return fitting([(x.get("duration"), read_lrc(x["syncedLyrics"])) for x in json.load(r) if x.get("syncedLyrics")], secs, sung)


def sound(text):
    """Words as bare consonants, so that 'Kala Chashma' and its Hindi spelling come out the same."""
    text = "".join(LETTERS.get(ord(c), LETTERS.get(ord(c) - 0x100, c)) for c in unicodedata.normalize("NFD", text.lower()))
    text = "".join(c for c in text if c.isascii() or c.isspace())
    words = [re.sub(r"[^a-z0-9]|(?<=aa)n$|(?<=ei)n$", "", w).replace("sh", "s") for w in text.split()]  # a nasal, not an n
    words = [re.sub(r"[aeiouyh]|(?<=.)n(?=[^aeiouyhn])", "", w).translate(str.maketrans("wzqf", "vjkp")) for w in words]
    return " ".join(re.sub(r"(.)\1+", r"\1", w) for w in words if w)


def says(line, title):
    """Does this line (as sound) say the title?"""
    if len(title.replace(" ", "")) < 4:
        return f" {title} " in f" {line} "
    line, title = line.replace(" ", ""), title.replace(" ", "")
    parts = [b for b in SequenceMatcher(None, line, title, False).get_matching_blocks() if b.size]
    return bool(parts) and sum(b.size for b in parts) >= 0.7 * len(title) \
        and parts[-1].a + parts[-1].size - parts[0].a <= 1.7 * len(title)


def weigh(title, lines):
    """[(start, end, how famous 0-1)] of every sung line: the lines that say the title or keep coming back."""
    title = re.sub(r"\(.*?\)|\b(the|song|title|track|from)\b", " ", title, flags=re.I)
    title, said = sound(title), [sound(words) for _, words in lines]
    times, out = Counter(x for x in said if x), []
    for (start, words), x, (end, _) in zip(lines, said, lines[1:] + [[1e9, ""]]):
        if words:
            back = min(times[x] - 1, 4) / 4 if x else 0
            out.append((start, min(end, start + 8), 0.6 * (bool(title) and says(x, title)) + 0.4 * back))
    return out


def save(path, data):
    """Write json so that nobody, not even after a crash or a full disk, ever finds half a file."""
    part = path.with_name(f"{path.name}.{os.getpid()}-{threading.get_ident()}")
    try:
        part.write_text(json.dumps(data))
        os.replace(part, path)
    finally:
        part.unlink(missing_ok=True)


def famous(title, secs, store, sung):
    """{"heat": [[seconds, 0-1]], "lines": [[seconds, words]]}, remembered in the file `store`."""
    try:
        known = json.loads(store.read_text())
    except (FileNotFoundError, ValueError):  # new, or cut off by an older version
        known = {}
    had = len(known)
    for key, look in (("heat", replayed), ("lines", lambda *song: lyrics(*song, sung))):
        if key not in known:
            try:
                known[key] = look(title, secs)
            except (OSError, ValueError, subprocess.SubprocessError):
                pass  # offline: ask again next time
    if len(known) > had:
        save(store, known)
    return known
