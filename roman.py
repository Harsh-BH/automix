"""Hindi and Punjabi in English letters, the way people type them on a phone: 'तूने प्यार से' -> 'Tune pyaar se'."""
import re
import unicodedata

CONSONANTS = dict(zip("कखगघङचछजझञटठडढणतथदधनपफबभमयरलळवशषसह", (
    "k kh g gh n ch chh j jh n t th d dh n t th d dh n p ph b bh m y r l l v sh sh s h").split()))
DOTTED = {"क": "q", "ख": "kh", "ग": "g", "ज": "z", "ड": "d", "ढ": "dh", "फ": "f", "स": "sh", "ल": "l"}  # with a dot below
VOWELS = dict(zip("अआइईउऊऋएऐओऔऑऍ", "a aa i ee u oo ri e ai o au o e".split()))
SIGNS = dict(zip("ािीुूृेैोौॉॅ", "aa i ee u oo ri e ai o au o e".split()))
WORDS = {"हम": "hum", "वह": "woh", "तूने": "tune", "मैंने": "maine", "मैने": "maine", "क्यूँ": "kyun", "क्यूं": "kyun", "क्यों": "kyun", "यूँ": "yun", "यूं": "yun", "चंडीगढ़": "chandigarh"}


def word(text):
    # said as tainu, not tainoon, and rehndi, not rahindi
    text = re.sub("(?<=[ਕ-ਹ])ਹਿ", "ਹ੍", re.sub("ੂੰ$", "ੂ", text))
    # Punjabi letters sit 0x100 above the Hindi ones; ੰ is its other nasal sign, ੱ doubles the next letter, ੜ is ड़
    text = "".join({"ੰ": "ं", "ੱ": "ੱ", "ੜ": "ड़"}.get(c) or (chr(ord(c) - 0x100) if "\u0a00" <= c <= "\u0a7f" else c) for c in text).replace("ज्ञ", "ग्य")
    if text in WORDS:
        return WORDS[text]
    out, double = [], False  # syllables: [consonant, vowel, nasal]; "" is no vowel, "@" the unwritten a, "-" a doubled letter
    for c in unicodedata.normalize("NFD", text):
        if c in CONSONANTS:
            if double:
                out.append([CONSONANTS[c][0], "-", ""])
            out.append([CONSONANTS[c], "@", ""])
            last, double = c, False
        elif c in VOWELS:
            out.append(["", VOWELS[c], ""])
        elif c == "ੱ":
            double = True
        elif out and c == "़":
            out[-1][0] = DOTTED.get(last, out[-1][0])
        elif out and c in SIGNS:
            out[-1][1] = SIGNS[c]
        elif out and c == "्":
            out[-1][1] = ""
        elif out and c in "ंँ":
            out[-1][2] = c
    n = len(out)
    for i in range(n - 1, 0, -1):  # the unwritten a is silent at the end, and between a syllable and the next one
        (_, before, nasal), (c, v, own) = out[i - 1], out[i]
        if v != "@" or own:
            continue
        if i == n - 1:
            silent = not (c in ("r", "y", "v") and before == "" or c == "y" and before == "i")  # mantra, priya
        else:
            silent = before and not (nasal and len(before) < 2) and out[i + 1][0] and out[i + 1][1]
        if silent:
            out[i][1] = ""
    if n > 1 and out[0][1] == "@" and not out[0][2] and out[1][:2] == ["h", ""]:
        out[0][1] = "e"  # keh, rehna, pehle
    said = ""
    for i, (c, v, nasal) in enumerate(out):
        end, before = i == n - 1, out[i - 1][1] if i else ""
        if c == "v" and v in ("@", "aa", "o", "au"):
            c = "w"
        if end and (c or i) and (not nasal or v == "ee"):
            v = {"aa": "a", "ee": "i", "oo": "u"}.get(v, v)  # tera, teri, tu
        if not c and v == "oo" and i or not end and v == "ee" and not out[i + 1][0]:
            v = {"oo": "u", "ee": "i"}[v]  # jaaunga, kudiye
        if end and nasal and v == "e":
            v = "ei"  # mein, aankhein
        if not c and before and (v == "e" and before != "u" or before == "@" or before in ("i", "e") and v[0] == "a"):
            c = "y"  # aaye, gayi, kiya
        near = out[i + 1][0][:1] if not end else ""
        said += c + v.replace("@", "a").replace("-", "") + (("m" if nasal == "ं" and near and near in "pbm" else "n") if nasal else "")
    return said.replace("vh", "wh").replace("chchh", "chh").replace("chch", "cch")


def roman(line):
    """The line in English letters, or None if it is already."""
    out = re.sub(r"[\u0900-\u0963\u0970-\u097f\u0a00-\u0a65\u0a70-\u0a7f]+", lambda m: word(m[0]), line)
    if out == line:
        return None
    out = re.sub(r"[०-९੦-੯]", lambda m: str(int(m[0])), out).replace("।", "")
    return out[:1].upper() + out[1:]
