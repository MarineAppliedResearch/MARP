# MARP Deployment

How MARP's services go onto real machines. The file server is the first one written up here. The API's own release steps are in `docs/release/README.md` in `MARP_API`.

## What runs where

| Machine | What it runs | Needs |
| --- | --- | --- |
| MARP | `MARP_API` and PostgreSQL | |
| Files | `marp-file-server` | Node 22 or later, Windows or Linux, and a large disk. A second disk for copies of the originals |
| Video | `marp-jellyfin` | |
| GPU workers | `marp-inference-worker` | An NVIDIA GPU |

In development they can all share one computer.

## The file server

### 1. Before you start

- **A certificate** for the name browsers and GPU workers will use for it. It will not listen on the network without one.
- **Port 3100** open to the MARP machine and the GPU workers. Not to the internet, unless browsers are to fetch files from it directly.
- **MARP** must answer `GET /api/v2/auth/principal`, which came in with file server support. The file server asks it who somebody is.

### 2. On the file server's machine

```bash
git clone --branch master https://github.com/MarineAppliedResearch/MARP.git && cd MARP
sh scripts/marp.sh clone marp-file-server
sh scripts/marp.sh files setup \
  --marp-url https://marp.example.org \
  --host 0.0.0.0 --cert /path/to/cert.pem --cert-key /path/to/key.pem \
  --data /mnt/files/marp \
  --copies /mnt/second-disk/marp-copies
sh scripts/marp.sh files service install      # with sudo; on Windows, as an administrator
sh scripts/marp.sh files status
```

On Windows it is `.\scripts\marp.ps1 files ...` with the same options, on one line.

`service install` starts it now and with the computer, and starts it again if it stops. `clone` takes the `develop` branch; for production, check out the version you mean to run.

**Make the copies folder yourself first.** The file server never makes it, so that when that disk is unplugged nothing is written in its place.

### 3. On the MARP machine

`files setup` made a key, in `marp-file-server/.env` on the file server's machine. Add both of these to `MARP_API/.env`, and restart the API:

```bash
MARP_FILES_URL=https://files.example.org:3100
MARP_FILES_KEY=<the same key>
```

The key lets its holder store and delete every file. Move it the way you would a password, not by e-mail or chat.

Then copy over the map tiles MARP already has. It checks each one, leaves the originals, and can be run again:

```bash
cd MARP_API && node scripts/copy-map-tiles-to-file-server.js
```

### 4. Check it

- MARP's admin page, under **File storage**, says **Running**, with the free space you expect.
- The Dive map draws, and the tile count on that page goes up as you look around somewhere new.
- `marp files status` on the file server's machine shows second copies being made, and no warning that they are on the same disk.

### Going back

Take the two `MARP_FILES_` lines out of `MARP_API/.env` and restart the API. MARP keeps files on its own disk again. The file server's files are untouched. Map tiles are fetched again as people look at them.

### Updating it

```bash
cd marp-file-server && git pull
npm run engine:install          # does nothing when the engine has not changed
```

Then stop it, and the service starts the new version: `sudo systemctl restart marp-file-server` on Linux, `marp files down` on Windows, where it is back within a minute. While it is down, maps still draw.

### Looking after it

- **Backups:** second copies cover the files that cannot be made again. `npm run copies -- check` reads every copy and says whether it is good. Run it now and then.
- **A lost disk:** set it up again, then `npm run copies -- restore` and `npm run copies -- adopt`. The file server's README has the details.
- **Its log** is `server.log` in the data folder.

## What is not written up yet

The API, the database, the video server and the GPU workers, as one deployment.
