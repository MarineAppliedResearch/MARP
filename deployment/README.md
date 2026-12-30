# MARP Deployment

How MARP's services go onto real machines. The file server is the first one written up here. The API's own release steps are in `docs/release/README.md` in `MARP_API`.

## What runs where

| Machine | What it runs | Needs |
| --- | --- | --- |
| MARP | `MARP_API` and PostgreSQL. With no file server set up, one of its own as well | |
| Files | `marp-file-server` | Node 22 or later, Windows or Linux, and a large disk. A second disk for copies of the originals |
| Video | `marp-jellyfin` | |
| GPU workers | `marp-inference-worker` | An NVIDIA GPU |

In development they can all share one computer.

## The file server

### 1. Before you start

- **Port 3100** open from the MARP machine to this one, and MARP's own port open the other way. Not to the internet, unless browsers are to fetch files from it directly.
- **A certificate** only if browsers are to do that. Otherwise the file server makes its own, and MARP remembers it.
- An IP address and port is enough for either. Neither needs a name.

### 2. On the file server's machine

```bash
git clone --branch master https://github.com/MarineAppliedResearch/MARP.git && cd MARP
sh scripts/marp.sh clone marp-file-server
sh scripts/marp.sh files setup \
  --marp-url https://192.0.2.10:3000 \
  --host 0.0.0.0 \
  --data /mnt/files/marp \
  --copies /mnt/second-disk/marp-copies
```

On Windows it is `.\scripts\marp.ps1 files ...` with the same options, on one line.

That is all there is to do on this machine. Windows or Linux asks you once to allow it. From then on the file server starts with the computer without anybody signed in, starts again if it stops, and updates itself from MARP. On Windows it also lets others through the firewall to its port.

`clone` takes the `develop` branch; for production, check out the version you mean to run.

**Make the copies folder yourself first.** The file server never makes it, so that when that disk is unplugged nothing is written in its place.

### 3. On MARP's admin page

It has joined by itself, as a GPU worker does, and shows under **File storage** as **Waiting**. Choose **Use**. MARP checks that it can reach it, and new files go there from then on. If one shows up that should not be there, choose **Remove**.

There is no key to carry across. The file server hands MARP one when it joins, and MARP keeps it sealed.

The files MARP already has go to it by themselves, in the background. That section says how far each kind is.

### 4. Check it

- MARP's admin page, under **File storage**, says **Running**, with the free space you expect.
- The Dive map draws, and the tile count on that page goes up as you look around somewhere new.
- `marp files status` on the file server's machine shows second copies being made, and no warning that they are on the same disk.

### More than one

Set up another the same way, on another machine or another disk, and choose **Use**. Then, for each kind of file under **Where files are kept**, tick its servers and choose:

- **Spread:** each file is on one of them. This is for more room. New files go to each by how much room it has.
- **Mirror:** each file is on all of them. They share the work, and any one can be away. One that was is brought up to date when it is back.

This can be changed at any time. Files move in the background and can be used all the while. To take a server away, choose **Empty**, wait for it to say so, then **Remove**.

### More than one MARP

A file server can work for several MARPs. Each keeps its own files there, with its own limits, and none can see another's. On the file server's machine:

```bash
sh scripts/marp.sh files marps add https://192.0.2.20:3000
```

Or from the admin page of the MARP it joined first, under **Settings**. Somebody at the other MARP then chooses **Use**. The same place has a switch for each MARP that says whether the file server phones it.

### Going back

**Empty** the last file server, and its files go to MARP's own, which runs beside the API when there is no other. Make sure that machine has room for them first. Then **Remove** it.

### Updating it

Nothing to do. MARP carries a whole copy of the file server, so updating MARP updates them. Each fetches the newer version from MARP, checks it, and changes to it in a few seconds, one file server at a time. What is asked of it meanwhile waits. If the new version does not work there, it goes back to the one it had, and MARP's admin page says **Update failed** and why.

This needs MARP to be reached by https when it is on another machine. `MARP_FILES_UPDATES=no` in the file server's `.env` turns it off.

### Looking after it

- **Problems show on MARP's admin page,** under **File storage**: not answering, a disk that is nearly full, an update that failed.
- **Backups:** second copies cover the files that cannot be made again. `npm run copies -- check` reads every copy and says whether it is good. Run it now and then.
- **A lost disk:** set it up again, then `npm run copies -- restore` and `npm run copies -- adopt`. The file server's README has the details.
- **Its logs** are `server.log` and `keeper.log` in the data folder.

## MARP itself

On its machine, once it runs:

```bash
cd MARP_API && npm run service -- install
```

It then starts with the computer too, and again whenever it ends. `DB_START_COMMAND` in its `.env` starts a database that does not start by itself. After an update, `npm run service -- restart`. Its log is `storage/logs/marp.log`.

## What is not written up yet

The API, the database, the video server and the GPU workers, as one deployment.
