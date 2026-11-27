# makefun-png-squeeze-v1

[![make.fun bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/cffilham-jpg/makefun-png-squeeze-v1/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/cffilham-jpg/makefun-png-squeeze-v1/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A deterministic, lossless PNG re-encoder for the make.fun screenshot compression bounty. It decodes PNG rows, tests palette and reduced-colour candidates where applicable, and chooses the smallest result among adaptive and Paeth row filters with Node's built-in zlib.

Run with Node 22:

```sh
node main.ts
```

The program reads `MAKEFUN_INPUT_DIR` (default `/input`) and writes matching instance directories under `MAKEFUN_OUTPUT_DIR` (default `/output`).
