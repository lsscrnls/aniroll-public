# Tests and tools

Run everything from the repository root. Node 24 is what production and CI use. Docker is needed for the API and browser checks.

| Check | Command | Needs | Time |
|---|---|---|---|
| Unit | `sh tools/unit/run.sh` | Node | ~1 s |
| Types | `bash tools/types/check.sh` | Node, npm (installs TypeScript into `tools/types/node_modules` on first run) | ~4 s |
| API | see below | Docker | ~35 s |
| Browser | see below | Docker | ~1 min per group, ~5 min for all on 3 cores |

## Unit
`sh tools/unit/run.sh` runs `node --test` with a fixed time zone. It covers pure logic only (no DOM, pages or player). `setup.mjs` stubs browser globals for modules loaded in Node.

## Types
`bash tools/types/check.sh` checks a copy of `js/` with TypeScript. Only files whose first line is `// @ts-check` are reported, so start new modules with it. It is a weak check (`strict` is off).

## API tests
They start a mock AniList on port 3099 and a fresh copy of `api/server.js` on port 3001, plus parity, relay, format and storage checks.

```
docker run --rm --cpus 2 --memory 2g -v "$PWD":/work:ro -w /work node:24-alpine \
  sh -c "apk add -q bash && bash tools/api-test/run.sh" > /tmp/api.out 2>&1
grep -E '^FAIL' -A1 /tmp/api.out; grep -c '^PASS' /tmp/api.out
```

- Exit code 0 means all passed. The count of `PASS` lines grows with new checks (194 at the time of writing).
- Trap: if something already listens on port 3001 or 3099 (a running API, an old mock), the script stops with "port ... is in use". On a machine that runs the live API, use Docker as above, which has its own network.
- Directly with `bash tools/api-test/run.sh` only when both ports are free.
- Change the Jellyfin matcher in `js/jellyfin.js` and `api/server.js` together; `matchparity.js` fails otherwise.

## Browser checks (Playwright in Docker)
`bash tools/e2e/run.sh [all | group ...]` mounts the working copy and runs `tools/e2e/run.js` in `mcr.microsoft.com/playwright:v1.63.0-noble`. Everything is mocked (AniList, Jellyfin, `/api/`), nothing reaches a live service.

- No argument: groups chosen from `git diff` (everything when unsure). `all`: every group. Groups: `main party discover player seats misc private`.
- `private` only exists in the full repository, not in the public mirror.
- Limit CPU on a shared machine (`run.sh` itself sets no limit):

```
docker run --rm --cpus 3 --memory 6g -e E2E_WORKERS=3 -e E2E_ONLY=misc,seats -v "$PWD":/work \
  mcr.microsoft.com/playwright:v1.63.0-noble sh -c "cp -r /work/tools/e2e /tmp/e2e && cd /tmp/e2e && npm ci --silent && sed -i \"s#path.join(__dirname, '..', '..')#'/work'#\" run.js jellyfin-mock.js && node run.js" > /tmp/e2e.out 2>&1
grep -E '^FAIL' -A1 /tmp/e2e.out; grep -c '^PASS' /tmp/e2e.out
```

  Leave out `E2E_ONLY` to run all groups.
- `E2E_WORKERS=n` sets parallel groups (default: up to 8, by core count). `E2E_ONLY=a,b` filters groups. `E2E_SHOT=out.png` makes a few checks write screenshots (`-e E2E_SHOT=...`, the path is inside the container, so use a path under `/work`).
- Always read results with `grep -E '^FAIL' -A1`, never with `tail`.
- Trap: the `player` group is timing-sensitive and can fail on a single check when the machine is busy. Repeat once with fewer workers; a check that is red every time is a real finding.
- Measured: `E2E_ONLY=misc` with 2 workers, 24 PASS, ~50 s; all groups with 3 workers, ~5 min.

## Other tools
- `python3 tools/serve.py [port]` serves the site on `127.0.0.1` (default 3000) without caching. No `/api/`, no dotfiles or `.md` files. Open `http://localhost:<port>/`.
- `tools/m3/preview.sh [dark|light] [page ...]` takes screenshots with the demo account in Docker into `tools/m3/out/<theme>-<page>.png` (~20 s for one page). Options via environment: `DESIGN`, `STYLES`, `EXTRA`.
- `bash scripts/deploy.sh --dry-run [--api]` runs the deploy checks and uploads nothing. It needs Docker for the API tests.

## CI
`.github/workflows/checks.yml` runs the unit, type, syntax and API checks on every push to master and on pull requests. The browser job is started by hand from the Actions tab.

## Before a commit
- [ ] `git status`: only intended files; no data files, `.env`, logs or build output; `git diff` contains no tokens, keys or addresses.
- [ ] `sh tools/unit/run.sh` passes.
- [ ] `bash tools/types/check.sh` passes (new modules start with `// @ts-check`).
- [ ] `node --check` for changed `js/` files (as `.mjs`, they are modules) and `api/*.js`.
- [ ] Changed `api/` or the Jellyfin matcher: API tests in Docker pass.
- [ ] Browser checks for the affected groups pass; all groups before a release. New behaviour gets a check; avoid new fixed waits.
- [ ] No `?h=` / `?v=` versions written by hand (`deploy.sh` stamps them and refuses otherwise).
- [ ] New browser module: wired into `index.html`/router, no inline scripts or handlers (CSP), text escaped, reduced motion respected.
- [ ] UI text in English, neutral, no emojis; dropdowns through `js/select.js`.
- [ ] A new `api/*.js` file is listed in the Dockerfile and in both lists in `scripts/deploy.sh`.
- [ ] Release: What's new entry in `js/whatsnew.js`, then `node scripts/changelog.js`.
- [ ] Docs updated when behaviour or operations change; commit message in English.
