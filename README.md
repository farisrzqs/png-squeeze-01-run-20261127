# png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/farisrzqs/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/farisrzqs/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Entry for the make.fun bounty ["Squeeze screenshots into the smallest PNG, 27 November 2026"](https://make.fun/bounty/png-squeeze-01-run-20261127)
(`png-squeeze-01-run-20261127`): each 1280×720 RGBA screenshot is rewritten as the smallest lossless PNG
the program can find — every pixel's red, green, blue and alpha decode exactly, a fully transparent
pixel's colour included.

## How it works

`main.ts` (Node 22, no dependencies beyond the built-in `node:zlib`) per image:

1. Decodes the stored input PNG to RGBA with its own decoder.
2. Analyses the pixels: all-opaque? all-grey? at most 256 colours? one fully transparent colour?
3. Builds every exact representation: palette (three deterministic orderings) when the image has at
   most 256 colours, grey / grey+alpha, RGB / RGBA, and the tRNS-key forms when they hold the image
   exactly.
4. Screens each form against filter choices (unfiltered, per-row fewest-pairs) with zlib level 6.
5. For the best forms, chooses each row's filter by brute force: every filter's row is deflated after
   the rows written before it and the smallest is kept.
6. Compresses the winner with zlib level 9 and with an own optimal-parsing deflate (LZ77 hash chains
   with match inheritance, dynamic-programming parse under iterated Huffman costs, length-limited
   Huffman by package-merge, per-block dynamic/fixed choice) and keeps the smallest stream overall.

Deterministic by construction: no clock, no randomness, no environment reads; the search budgets are
fixed functions of the input size, so two runs on the same set write byte-identical files.

## Run

Node 22 runs the TypeScript as-is:

    node main.ts

Reads `/input/<id>/image.png`, writes `/output/<id>/image.png` (outside a container,
`MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` stand in for the mounts).

## License

MIT — see `LICENSE`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
