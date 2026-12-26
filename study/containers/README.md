# Study run containers

These are the containers the study runs in (protocol §4, see [plan/study/protocol.md](../../plan/study/protocol.md)). One `Dockerfile` has two targets:

| Image | Target | Contents |
|---|---|---|
| `wouldfail-study-node` | `node` | Node 24.24.0 and 22.24.0 (official tarballs, SHA-256 checked); corepack, which uses the repo's `packageManager` pin; git; make and g++ for native modules |
| `wouldfail-study-py` | `py` | uv 0.13.14 (SHA-256 checked); Python 3.10 to 3.13 as fixed by that uv release; build-essential; Node 24 to run the tool |

**Pinned inputs:**
- Base: `debian:bookworm-slim` by digest.
- Debian packages: from `snapshot.debian.org` at 2026-12-06.
- The user is a non-root `runner`.
- No credentials enter the image or the containers.

**Platform under OD-2:** the study runs on the owner's Mac, so under colima the images are `linux/arm64`. The Dockerfile picks the arm64 Node and uv builds from `TARGETARCH`, each with its own SHA-256. Without containers, `driver.py --runner local` runs the same pinned versions from `study/runner/toolchain.sh`, with offline steps under macOS `sandbox-exec`.

Image digests go into Addendum B. These images have **not been built on the authoring machine (no Docker there)**. Build them under colima on the owner's Mac during the pilot, Dec 21 to 27, if colima is the chosen mode.

## Build (colima on the owner's Mac, from the repo root)

```bash
docker build --platform linux/arm64 --target node -t wouldfail-study-node -f study/containers/Dockerfile .
docker build --platform linux/arm64 --target py   -t wouldfail-study-py   -f study/containers/Dockerfile .
docker image inspect --format '{{index .RepoDigests 0}} {{.Id}}' wouldfail-study-node wouldfail-study-py
```

## One PR, as the protocol runs it

The fetch happens outside the containers, with no token in them. Then:

```bash
IMG=wouldfail-study-node            # or wouldfail-study-py
W=/srv/study/work/<key>; O=/srv/study/out/<key>; T=/srv/study/tool   # T holds the frozen wouldfail tarball
# 1. install: network on, 10 minute cap (exit 10 = protocol drop, printed as "drop: <reason>")
timeout 600 docker run --rm --cpus 4 --memory 14g -v "$W:/work" "$IMG" \
  /opt/study/install.sh /work/repo "<head committer date>"
# 2. runs A, N, B: network off
docker run --rm --network none --cpus 4 --memory 14g -v "$W:/work" -v "$O:/out" -v "$T:/tool:ro" "$IMG" bash -c '
  mkdir -p /tmp/wf && tar -xzf /tool/wouldfail.tgz -C /tmp/wf && cd /work/repo &&
  node /tmp/wf/package/bin/wouldfail.cjs <base>...<head> --format json --seed <prSeed> --budget 900 --concurrency 4 > /out/a.json;
  node /tmp/wf/package/bin/wouldfail.cjs <base>...<head> --format json --seed <prSeed> --budget 900 --concurrency 4 --no-bail > /out/n.json'
# Run B: on the host, make the synthetic commit with study/runner/run_b.py, then run the A command on <base>...<runB>
```

`study/runner/driver.py` does all of this for the whole queue, with control matching, a manifest per PR, and resume from `prs.jsonl`:

```bash
GH_TOKEN=... python3 -I study/runner/driver.py --candidates study/frame/candidates.jsonl --controls study/frame/controls.jsonl \
  --beacon-file beacon-6761846.json --tool /srv/study/tool/wouldfail.tgz \
  --image-node wouldfail-study-node@sha256:... --image-py wouldfail-study-py@sha256:... \
  --work /srv/study/work --results /srv/study/results          # add --dry-run to print the planned order only
```

The GitHub token is used only on the host, for the read-only control matching. It is never passed to `git clone` or to a container.

## Files

| File | What |
|---|---|
| `Dockerfile` | both images |
| `install.sh` | runs inside the container: executes the plan from `study/runner/install_plan.py` (steps, then the first alternative that succeeds) |
