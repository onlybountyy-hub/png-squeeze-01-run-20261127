# png-squeeze-01-run-20261127
[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/onlybountyy-hub/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/onlybountyy-hub/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

One program, `main.ts` (Node 22, built-ins only), that losslessly re-encodes
eight 1280x720 RGBA screenshots as the smallest PNGs it can, inside 60 s
for the whole set, deterministically.

How it wins bytes over the fixed-Paeth house baseline:

- Colour-model detection per image from the pixels themselves: grey
  (type 0/4), at most 256 distinct colours (indexed type 3 + PLTE, tRNS
  truncated to the last non-opaque entry), otherwise truecolour
  (type 2/6). Palettes are sorted by frequency desc, then RGBA value.
  No pixel is ever changed, including fully-transparent RGB.
- Filtering: a fixed trial list (whole-image None/Sub/Up/Avg/Paeth,
  per-row MSAD and per-row zero-count) with zlib strategies
  Z_DEFAULT_STRATEGY and Z_FILTERED, keeping the smallest by actual
  deflate — on screenshots, whole-image None usually beats per-row
  MSAD, because filtering breaks the byte runs LZ77 matches best.
- zlib level 9, windowBits 15, memLevel 8; one IDAT chunk, one zlib
  stream; chunks IHDR/PLTE/tRNS/IDAT/IEND only, bit depth 8,
  non-interlaced, CRC32 on every chunk.

Practice set (kit): score 701,120 — all 8 instances exact — vs the
house baseline fixed-paeth 1.0.0 at 420,399. Runs in ~16 s locally.

Run:

```
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

It writes `/output/<id>/image.png` for each instance under the input dir.
