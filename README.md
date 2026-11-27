# png-squeeze

A lossless PNG recompressor for 1280×720 RGBA screenshots, written in pure Node (standard library only) for make.fun's "Squeeze screenshots into the smallest PNG" bounty.

For each screenshot it screens every colour type that can hold the image exactly — palette (up to 256 colours, three palette orders), grey, grey+alpha, RGB, RGBA, and tRNS-keyed variants — filters the rows under three per-row cost models (minimum-sum, byte entropy, distinct byte pairs) plus fixed filters, block-merges the best filter streams 45 rows at a time, and deflates every candidate with zlib level 9, keeping the smallest finished file. The candidate list depends only on the image, never on the clock, so runs are byte-for-byte deterministic.

On the kit's practice set it scores **707,062** (the house scale compressor sits at 666,667 by construction) in about 27 seconds of the 60-second wall.

## Run it

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```
