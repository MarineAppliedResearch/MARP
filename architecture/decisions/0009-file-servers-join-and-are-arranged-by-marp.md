# ADR-0009 — File servers join MARP by themselves, and MARP arranges files over several

- **Status:** accepted
- **Date:** 2026-12-29
- **Scope:** marp-api, marp-file-server
- **Refs:** MarineAppliedResearch/MARP#40
- **Extends:** [ADR-0008](0008-marp-has-its-own-file-server.md)

## Context

One file server is one disk and one machine. When either runs out, a second is needed: for more
room, or to do more work. And there may be more than one MARP, in more than one place.

## Decision

- **A file server joins as a GPU worker does.** It is given MARP's address, joins with no code,
  is given a credential of its own, and phones home every few seconds. Nothing is stored on it,
  and MARP does not connect to it, until an administrator uses it. Phoning can be turned off.
- **For each kind of file an administrator picks the servers, and spread or mirror.** Spread is
  each file on one of them. Mirror is each file on all of them. A server can be emptied onto the
  others.
- **MARP keeps no list of which server has a file.** It asks them. A list of half a million
  files would be one more thing to be wrong. What it writes down is only what a server missed
  while it was away, and until that is put right the server is not believed about those files.
- **Each MARP has an area of its own on a file server,** with its own key, limits and files. Two
  MARPs share the disk and nothing else. The first to be joined manages the server.
- **Each side remembers the other's certificate,** as a GPU worker does, because both may be at
  bare IP addresses.
- **The key is sealed in the database** with a secret kept on the machine. A copy of the
  database loaded somewhere else cannot reach, or delete, the first one's files.

## Considered and not chosen

- **Letting SeaweedFS spread and copy files between machines.** Its parts would have to reach
  each other across the network, with their own security to run, and each file server would stop
  being whole in itself.
- **Two MARPs sharing files.** Neither could delete anything without knowing what the other
  still uses.

## Consequences

- With several servers in use, storing a spread file first asks each whether it has it.
- While one is away, a spread file only it has cannot be fetched, and MARP says so. It is not
  reported as missing.
- Losing the secret (`storage/file-servers.secret` in marp-api) means the file servers have to
  join again.
