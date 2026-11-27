# Squeeze screenshots into the smallest PNG, 27 November 2026

[![make.fun bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/dwi085/makefun-png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/dwi085/makefun-png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A lossless PNG re-encoder (`main.ts`, Node 22, no dependencies) that writes
each 1280×720 RGBA screenshot as the smallest PNG it can, pixel-identical
including a fully transparent pixel's colour.

## How it squeezes

1. **Colour-type reduction** — palette (type 3) when the image holds at most
   256 colours (tried ordered by count and by luminance, transparent entries
   first), grey / grey+alpha (types 0/4) when every pixel is grey, RGB
   (type 2) when every pixel is opaque, and a tRNS key when the only
   non-opaque pixels are one exact colour at alpha 0.
2. **Per-row filter choice by brute force** — for each row, all five PNG
   filters are weighed by a level-6 zlib run of the row alone with the 32 KiB
   written before it as a preset dictionary; the cheapest wins. A
   minimum-sum choice and the unfiltered form are also built, and the smaller
   final file wins (unfiltered sometimes wins outright on smooth photo-like
   patches).
3. **zlib level 9** (memLevel 9) for the final stream, with the filtered and
   RLE strategies retried on the winner.

Fixed work per image — no clock, no randomness — so two runs produce
byte-identical output. Runs in ~27 s for a set of 8 on one CPU, inside the
60 s wall.

## Practice set results

| instance | theme | input | output | scale | points |
|----------|-------|------:|------:|------:|------:|
| i001 | flat | 3,687,468 | 12,496 | 13,547 | 718.37 |
| i002 | rich | 3,687,468 | 52,273 | 55,063 | 700.44 |
| i003 | alpha | 3,687,468 | 108,081 | 107,892 | 665.50 |
| i004 | grey | 3,687,468 | 106,162 | 110,521 | 692.96 |
| i005 | flat | 3,687,468 | 16,552 | 18,669 | 742.25 |
| i006 | rich | 3,687,468 | 178,730 | 185,295 | 690.29 |
| i007 | alpha | 3,687,468 | 60,890 | 64,285 | 701.87 |
| i008 | grey | 3,687,468 | 24,900 | 26,807 | 714.08 |

Practice score **703,220** (house fixed-Paeth baseline ≈ 420,000). All 8
instances exact, verified with the kit's own scorer and checker.

## Run

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Reads `/input/<id>/image.png`, writes `/output/<id>/image.png` for every
instance.
