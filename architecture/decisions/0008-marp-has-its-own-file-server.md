# ADR-0008 — MARP has its own file server, with SeaweedFS inside

- **Status:** accepted
- **Date:** 2026-12-29
- **Scope:** marp-api, marp-inference-worker, marp-file-server
- **Refs:** MarineAppliedResearch/MARP#40, MarineAppliedResearch/MARP#41

## Context

Every large file MARP makes was kept on the API's own disk, beside the database: pictures,
map tiles, datasets, models, raw ROV files. That disk was over 90% full, and a full disk stops
the database. A file and its record were handled apart, and nothing compared them.

## Decision

**A separate server holds the files, and MARP controls it.** MARP says what kinds of file there
are, which are kept for good, and how much room the others get. The file server never reads
MARP's database.

- **Kept for good, or limited, never both.** Only files that can be made again may have a size
  limit. The file server refuses one on anything else, so a wrong setting cannot delete
  originals.
- **MARP's sign-in is its sign-in.** It asks MARP who somebody is. No accounts, and no links
  that expire.
- **MARP passes files on to browsers** for now, at the addresses it always had. Sending them
  straight from the file server is built and off, for when it has a public address.
- **Our own server, with SeaweedFS inside, unchanged.** Storing millions of small files well is
  a solved problem. SeaweedFS was the quickest of those tried, and runs on Windows and Linux.
  Only the file server can reach it, and nothing outside it knows it is there, so it can be
  replaced.
- **Whole in its own repository.** SeaweedFS is committed there, packed, for Windows and Linux.
  Nothing is downloaded to set it up or to start it, so it does not depend on somebody else's
  release still being there. A new version adds about 80 MB to the repository for good.
- **Optional.** Without one, marp-api keeps files itself. While one is down, maps still draw.

## Considered and not chosen

- **Using an existing server directly.** Each speaks S3, so MARP and every GPU worker would
  hold storage passwords, and sign-in, limits and records of what was removed would still be
  ours to write.
- **A fork of SeaweedFS.** We would take on every one of its security fixes by hand.
- **Expiring links.** Somebody signed in to MARP should simply be able to open a file.

## Consequences

- One more service to run in production, with its own certificate, disk and monitoring.
- MARP and the file server share a key. `marp files` makes and checks it and never prints it.
- Two more contracts between repositories, in `architecture/contracts.md`.
