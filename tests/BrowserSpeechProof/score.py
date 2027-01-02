"""Score complete runs only, using the #651 macro average."""
import json
import re
import statistics
import sys
import unicodedata

import jiwer


def norm(text):
    text = unicodedata.normalize("NFC", text).lower()
    return " ".join(re.sub(r"[^\w\s]", " ", text).split())


with open("clips/refs.json") as source:
    refs = json.load(source)
for name in sys.argv[1:]:
    latency = {length: [] for length in ("5", "10", "20")}
    errors = {"de": [], "en": []}
    seen = set()
    with open(name) as source:
        for line in source:
            if not line.startswith('["'):
                continue
            key, seconds, text = json.loads(line)
            lang, length, _ = key.split("-")
            if key in seen:
                raise ValueError(f"duplicate {key}")
            seen.add(key)
            latency[length].append(seconds)
            error = jiwer.wer(norm(refs[key]["ref"]), norm(text))
            errors[lang].append(round(error, 3))
    if seen != refs.keys() or len(seen) != 12:
        raise ValueError(f"incomplete {name}")
    print(name, *(round(statistics.mean(values), 3)
                  for values in (*latency.values(), *errors.values())))
