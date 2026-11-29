# PNG Squeeze — smallest lossless PNG for screenshots

A single-file Node 22 program (`main.ts`, built-ins only, no installs, no
network) that re-encodes 1280×720 RGBA screenshots losslessly in as few
bytes as it can. Run as `node /bot/main.ts`; it reads
`/input/<id>/image.png` for each instance and writes
`/output/<id>/image.png`, deterministic (two runs are byte-identical), ~20 s
for a set of 8 on one CPU — inside the 60 s wall.

What it does per image:

- **Own PNG decoder** (any accepted colour type → RGBA), then **colour-type
  reduction**: grey images (all R=G=B) become grey / grey+alpha before any
  palette is considered — palette indices ordered by frequency destroy the
  spatial smoothness grey data has, and cost nearly twice the bytes. Images
  with ≤ 256 distinct RGBA colours become palette (type 3, frequency-ordered
  entries, trimmed tRNS); opaque images drop alpha (type 2); the rest stay
  RGBA (type 6).
- **Six filter strategies in one pass** — the five fixed filters (None, Sub,
  Up, Avg, Paeth) plus a per-row minimum-signed-sum adaptive choice. No
  single strategy wins everywhere: on flat and some rich screenshots the raw
  rows (filter None) compress far better than any filtered version, because
  filtering destroys the exact repetitions the LZ77 matcher feeds on. The
  six are ranked by real zlib level 9 size; the best two are then encoded
  with this program's own deflate and the smaller result wins.
- **From-scratch DEFLATE**: hash-chain LZ77 (32K window, 1024-deep chains,
  lazy matching with a cost check against emitting literals), two parsing
  passes (the second re-parsed with the Huffman lengths the first produced),
  128 KiB blocks, dynamic-or-fixed Huffman per block chosen by exact bit
  count, one shared bit stream, zlib wrapper with Adler-32. PNG writer emits
  only IHDR / PLTE / tRNS / IDAT / IEND with correct CRCs.

Practice-set result (kit's scorer, 29 Nov 2026): **score 678,149**
(per-instance 706 / 664 / 658 / 656 / 729 / 665 / 636 / 711; all 8 exact,
all 8 answered). The house baseline fixed-paeth 1.0.0 scores 420,399 on the
same set; the scale compressor's own size is 666.67 points per instance, so
this entry sits just under scale on average. make.fun's reference
(optimal-parsing deflate) earns ~760–790 per instance on these screenshots.

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/kepalababi/png-squeeze-01/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/kepalababi/png-squeeze-01/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
