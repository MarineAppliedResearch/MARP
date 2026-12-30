---
task: MarineAppliedResearch/MARP#41
repos: [MARP]
status: verifying
needs: []
---

## Goal

A workspace, and a deployment, set up from this repository includes the file server.

## Requirements

- **R1** — The registry, `.gitignore` and the workspace file know `marp-file-server`.
- **R2** — `marp setup` installs it, connects it to marp-api with a shared key, and starts it. A
  failure there does not stop setup. `-NoFiles` leaves it out.
- **R3** — `marp files` sets up, starts, stops and checks it, the same on Windows and Linux, here
  or on a machine of its own.
- **R4** — Running setup again changes no key and no setting somebody chose. The key is never
  printed.
- **R5** — `marp doctor` says whether it is installed, running, and has the same key as MARP.
- **R6** — An agent's working copy never shares a file server's files with another.
- **R7** — The README, contracts, a decision record and a deployment guide describe it.

## Open assumptions

- [x] **A1 · cross-repository · blocking** — answered 2026-12-29: the file server is developed far
  enough for the umbrella to deploy it.
- [ ] **A2 · environment · non-blocking** — an agent's marp-api gets no file server and keeps files
  itself, since it needs none and starting one costs time.

## Not in this change

- `marp db dump` and `load` still copy pictures from marp-api's folder. They change with the
  marp-api work that moves pictures to the file server.
- The brand block's new link reaches the other repositories after this is on `master`, with
  `marp harness sync`.

## Status

- **Gate:** verifying
