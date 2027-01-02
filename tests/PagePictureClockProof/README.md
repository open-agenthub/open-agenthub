# PagePictureClockProof

Does a page notice whether a picture found a secret in it? A frame of another site has a synthetic value as its text in half
of the runs, and a text that differs by one character in the others. It notes what holds up its thread or changes its
document, and is asked 1.5 seconds after the picture began.

```bash
cd browser-runtime && npm ci && cd ..
AGENTHUB_TEST_BROWSER_EXECUTABLE=/path/to/chrome node tests/PagePictureClockProof/clock.mjs
```

It prints how well each measure tells the two apart: 50 % is guessing. It fails when one is more than four standard
errors away from that. It is not in the test suite, because it takes five minutes and measures time.

| Variable | Meaning |
|---|---|
| `FULL=1` | a picture of the whole page |
| `REPEAT=400` | so many places that the picture is refused; default 190 |
| `PAIRS=150` | more runs; default 75 |
| `PICTURE=path` | another version of `page-picture.mjs`, kept next to the current one |

Run it also against a version that is known to fail, or a pass means nothing. An earlier draft that changed the page failed
after 40 pairs.

Asking a fixed time after the **end** of the picture is wrong: the answer then contains how long the picture took. Everything
is local, with synthetic values.
