# Local development guide

Building DuckDB-Wasm from source as the `wasm_eh` (base) and `wasm_threads`
bundles, serving a SQL shell for the build, and loading extensions from the
published repositories (`core`, `core_nightly`, `community`) or from unsigned
local checkouts.

## 1. Prerequisites

The build requires:

* Node.js and npm. Node.js 24 is required for the current browser test tooling.
* Yarn Classic. This repository uses a Yarn v1 lockfile.
* Emscripten 6.0.9 or a compatible 6.0.x release, CMake, and ccache.
* Ninja, or pass `GEN=make` to the loadable Make targets.
* Rust (cargo) for `tools/dataprep`, which generates test and benchmark data.
* Python 3 for the staging script and the shell server.
* vcpkg when building the `aws` or `quack` extensions from local checkouts.
* The DuckDB CLI when generating the complete test dataset.

Install Yarn Classic before starting the build:

```shell
npm install --global yarn@1.22.22
yarn --version
```

## 2. Checkout and patches

```shell
git clone https://github.com/duckdb/duckdb-wasm.git
cd duckdb-wasm
git submodule update --init
make apply_patches
```

Apply patches after initializing the submodules. Do not repeat this step when
retrying a build after installing a missing tool. The nanoarrow submodule's
own DuckDB checkout is not used by the Wasm build.

## 3. Version label

The DuckDB version is pinned by `submodules/duckdb`. Extensions are fetched
from `<repository>/<version>/<platform>/<name>.duckdb_extension.wasm`, where
`<version>` is the release tag when the engine is built as a release and the
short commit hash otherwise. The published repositories use the tag for release
commits. For a release-tag checkout, export the tag before every build command:

```shell
export OVERRIDE_GIT_DESCRIBE=$(git -C submodules/duckdb describe --tags --exact-match)
```

Without it the main module reports a development version, looks for extensions
under the commit hash, and finds nothing on `core` or `core_nightly`. Do not
give development code an unrelated release label: when the submodule is not at
a tag, `describe --tags --exact-match` fails and `OVERRIDE_GIT_DESCRIBE` stays
unset, so the hash is used. Check with the `curl` loop in section 5.4 whether a
published repository has a directory for it. Local checkouts always match:
`scripts/stage_local_extensions.py` places them under whatever version and
platform the main module reports.

Check the running engine with:

```sql
PRAGMA version;    -- the OVERRIDE_GIT_DESCRIBE value, or the commit hash
PRAGMA platform;   -- wasm_eh or wasm_threads
```

## 4. Build and serve

`shell/index.html` is a SQL shell for the engine built from this checkout. The
page creates the `AsyncDuckDB` and embeds `@duckdb/duckdb-wasm-shell-mini` from
`packages/duckdb-wasm-shell-mini`, which sends what you type to the database
and prints the result. It runs SQL only and has no dot commands.

| Target | What it does |
| ------ | ------------ |
| `make serve PORT=8081` | Builds, then serves the page with the `wasm_eh` bundle |
| `make serve_threads PORT=8081` | The same with the `wasm_threads` bundle |
| `make shell_check` | Builds, then checks the page with both bundles in headless Chrome |
| `make shell_build` | Builds only |

The build is both Wasm variants with the local extension checkouts of section
5.1, the JavaScript package, and `build/shell/duckdb-browser.mjs`: the package
bundled with `apache-arrow`, so that the page needs no bundler. To include
local checkouts by name:

```shell
make serve EXTENSIONS="httpfs aws quack"
```

`scripts/serve_shell.py` serves on `127.0.0.1` with the HTTP cache off. Every
response carries the two headers that make the page cross-origin isolated,
which the `wasm_threads` bundle needs:

```text
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

The URL selects the rest:

| URL | Bundle | Extensions |
| --- | ------ | ---------- |
| `/` | `wasm_eh` | signed, from the published repositories |
| `/?local-extensions` | `wasm_eh` | unsigned, from `build/extension_repository` (section 5.2) |
| `/?local-extensions&threads` | `wasm_threads` | the same |

The Make targets open the page with `?local-extensions`. An edit of
`shell/index.html` or of `packages/duckdb-wasm-shell-mini/src/shell.js` shows
after a reload. After a rebuild, close old tabs and open a fresh one, so that
an old worker cannot reuse stale modules.

To serve or check an existing build without rebuilding:

```shell
python3 scripts/serve_shell.py --port 8081 --open '/?local-extensions'
node scripts/check_shell.cjs httpfs             # wasm_eh, and LOAD httpfs
node scripts/check_shell.cjs --threads httpfs   # wasm_threads
```

The check starts its own server on a free port. It uses `CHROME_BIN` like the
browser tests of section 6.1.

### 4.1 Partial rebuilds

To rebuild only one main module:

```shell
make build_loadable TARGET=base
make build_loadable TARGET=threads
```

The JavaScript package still needs both variants to bundle the app. The
loadable targets use Ninja by default; pass `GEN=make` to reuse Make builds.
Ninja uses separate directories so it does not invalidate the old Make caches:

```text
build/relsize/{base,threads}-ninja/
build/local_extensions/{httpfs,aws,quack}/{base,threads}-ninja/
```

During the Wasm build, the build script checks for `js-beautify` and installs
it globally with npm if it is missing. The initial
`js-beautify: command not found` message is therefore expected when the tool
is not already installed.

## 5. Extensions

The Wasm extension provider (`lib/src/extension_provider.cc`) resolves every
non-path extension to
`<repository>/<version>/<platform>/<name>.duckdb_extension.wasm`. `http://`
URLs on `*.duckdb.org` are upgraded to `https://`. An explicit `FROM` always
wins over the default repository.

| SQL | Startup config | Fetched from | Signature |
| --- | -------------- | ------------ | --------- |
| `INSTALL AND LOAD aws;` | default | `https://extensions.duckdb.org/<version>/<platform>/aws...` | verified |
| `INSTALL AND LOAD aws;` | local (section 5.2) | `<extensionRepository>/<version>/<platform>/aws...` | skipped |
| `INSTALL AND LOAD aws FROM core_nightly;` | either | `https://nightly-extensions.duckdb.org/<version>/<platform>/aws...` | skipped with the local config, verified otherwise |
| `LOAD aws FROM core_nightly;` | either | same as above | same as above |

### 5.1 Local checkouts

CI and local builds use `scripts/wasm_build_lib.sh`. Name the extensions to
build from local checkouts in `EXTENSIONS`; it accepts `httpfs`, `aws` and
`quack`, and takes each from `${EXTENSIONS_ROOT}/duckdb-<name>`.
`EXTENSIONS_ROOT` is the parent directory of this checkout unless set:

```shell
make serve EXTENSIONS="httpfs aws quack" EXTENSIONS_ROOT="$HOME/work"
```

A checkout variable names any other path and wins over `EXTENSIONS`; unset or
empty variables skip the extension. The paths are examples:

```shell
export DUCKDB_HTTPFS_DIRECTORY="$HOME/work/duckdb-httpfs"
export DUCKDB_AWS_DIRECTORY="$HOME/work/duckdb-aws"
export DUCKDB_QUACK_DIRECTORY="$HOME/work/duckdb-quack"

make serve                                   # or serve_threads, shell_check
make build_loadable build_loadable_threads   # the Wasm variants only
```

Each checkout must contain `CMakeLists.txt` and `extension_config.cmake` and
support Wasm. Invalid paths fail before compilation. Keep checkouts outside the
generated `build/` directory. Extension builds use the main module's DuckDB
sources, version and compiler flags; the threaded variant passes
`-DUSE_WASM_THREADS=ON` so the module imports shared memory like the main
module. Each repo keeps its own dependencies; there is no local
extension config or merged vcpkg manifest.

`aws` and `quack` require vcpkg. `VCPKG_TOOLCHAIN_PATH` defaults to
`$HOME/vcpkg/scripts/buildsystems/vcpkg.cmake`; override it if needed. Base and
threaded dependencies are built separately with matching compiler flags.
`httpfs` does not need vcpkg for Wasm.

Each variant writes to `build/extension_repository`, the directory CI uploads.
Repository paths include the platform:

```text
build/extension_repository/<version>/wasm_eh/<name>.duckdb_extension.wasm
build/extension_repository/<version>/wasm_threads/<name>.duckdb_extension.wasm
```

A module belongs under `<version>/<platform>/`, not directly under
`<version>/`. Renaming a directory does not change a module's metadata; use the
same DuckDB revision, version label, Emscripten toolchain and platform for the
main module and each extension. Unsetting a checkout variable removes its old
generated module for that version and platform. Source checkouts and compiler
caches are not removed.

### 5.2 Unsigned modules

Local builds are unsigned. Enable them only for code you trust, before opening
the database. SQL cannot enable unsigned extensions afterward.

Set `allowUnsignedExtensions: true` in the startup config. It disables
signature checks for every source in that database, including `core_nightly`.
The shell page of section 4 sets it when its URL has `?local-extensions` and
the host is `localhost`, `127.0.0.1` or `[::1]`, and takes extensions from its
own `/extension_repository`. For React apps:

```tsx
<DuckDBProvider config={{ allowUnsignedExtensions: true }}>
```

For the direct JavaScript API:

```ts
await db.open({ allowUnsignedExtensions: true });
```

To make a bare `INSTALL` take the local build, serve
`build/extension_repository` and set `extensionRepository` to its URL.

### 5.3 Loading

With both settings, bare `INSTALL AND LOAD` takes the local build;
`FROM` picks a published repository. Both work in one tab:

```sql
INSTALL AND LOAD httpfs;                  -- local checkout, unsigned
INSTALL AND LOAD aws FROM core_nightly;   -- published nightly build
INSTALL AND LOAD quack FROM core_nightly;
FROM duckdb_extensions() WHERE loaded;
```

An extension loads once per database instance. To compare the local and the
published build of the same extension, use two tabs.

### 5.4 Published availability

Check what a published repository has for your version before relying on it.
`403` from these hosts means the file is not published; `FROM core`, another
repository or a local checkout is the fallback:

```shell
VERSION=${OVERRIDE_GIT_DESCRIBE:-$(git -C submodules/duckdb rev-parse --short=10 HEAD)}
for p in wasm_eh wasm_threads; do for e in httpfs aws quack; do
  printf '%s/%s/%s ' "$VERSION" "$p" "$e"; curl -s -o /dev/null -w '%{http_code}\n' \
    "https://nightly-extensions.duckdb.org/$VERSION/$p/$e.duckdb_extension.wasm"
done; done
```

## 6. Test data

Some browser tests require generated data files. Generate the small university
dataset used by the threads smoke test with:

```shell
./scripts/generate_uni.sh
```

Use `make build/data` to generate all test datasets. The data generator first
uses `DUCKDB_SHELL` when set, then looks for a native DuckDB CLI built in the
DuckDB submodule, and finally falls back to `duckdb` on `PATH`. CMake policy
warnings, Rust deprecation warnings, TypeDoc warnings, and Webpack asset-size
warnings may appear during a successful build; they are non-fatal if the
command exits successfully.

### 6.1 Checking a DuckDB release

After changing `submodules/duckdb`, check both `wasm_eh` (base) and
`wasm_threads`, first with static extensions and then with loadable extensions.
Start with the candidate revision checked out, the patches from section 2
applied, and the test data from this section prepared. Set the version label
as described in section 3; unset `OVERRIDE_GIT_DESCRIBE` for an untagged candidate.
Do not run `git submodule update` after changing the revision until the new
submodule pin is staged or committed, or it can reset DuckDB to the old revision.

Run from the repository root, sequentially without `make -j`. Karma uses
Puppeteer's Chrome by default. On macOS, use installed Chrome if Puppeteer's
cached executable cannot launch:

```shell
export CHROME_BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
"$CHROME_BIN" --version
```

The version command must succeed before running the browser tests. Use `set +e`
in an interactive terminal so a failed command does not exit the shell and close
the tab. The `&&` chains below stop at the first failure without exiting the shell.

Static builds and tests:

```shell
set +e
unset DUCKDB_WASM_LOADABLE_EXTENSIONS
export KARMA_NO_FAIL_FAST=1

make wasm_relperf CORES=6 GEN=ninja &&
make js_tests_release js_tests_browser_threads js_tests_browser_threads_smoke \
    wasm_tests_threads_close_inflight
```

Then rebuild with loadable extensions and repeat the tests:

```shell
make build_loadable build_loadable_threads CORES=6 GEN=ninja &&
make wasm_tests_pthread_glue &&
make js_tests_release js_tests_browser_threads js_tests_browser_threads_smoke \
    wasm_tests_threads_close_inflight
```

Keep `DUCKDB_WASM_LOADABLE_EXTENSIONS` unset while running the test targets:
setting it to `1` makes `js_tests_release` skip Node.js tests and suppress Chrome
failures. The loadable build targets set it only for their build commands.

`js_tests_release` runs the Chrome base and Node.js suites. The other browser
targets run the full threaded suite and the threaded smoke test, rebuilding the
JavaScript release package but not WASM. `wasm_tests_threads_close_inflight`
checks close, reset and open during active threaded queries in Node.js. If a
query finishes before teardown, the test retries with twice the workload, up to
four attempts. Hangs and real errors are not retried; exhausted attempts fail.
`wasm_tests_pthread_glue` checks the generated loadable threaded glue.
Every command must exit successfully. Expect zero Jasmine failures, Chrome
reporting `SUCCESS`, and all six teardown scenarios reporting `ok`. The glue check
reports `Pthread completion handler: current, reused and freed thread checks passed`.
These checks do not run native C++ tests, benchmarks, or linting.

## 7. Troubleshooting

| Failure | Cause | Fix |
| ------- | ----- | --- |
| `duckdb-threads.js: No such file or directory` | Only the base Wasm binding was built. | Run `make build_loadable build_loadable_threads`. |
| `duckdb-threads.pthread.js: No such file or directory` | Emscripten 6 uses the main threads worker for pthreads and no longer emits the legacy file. | The bundler now creates the legacy filename as a compatibility alias of the main threads worker. |
| A repeated Wasm build fails while patching `markAsFinished` | The generated Emscripten glue had already been patched. | The glue patch is now idempotent and safely handles repeated builds. |
| `chmod: duckdb: No such file or directory` during `make build/data` | The data script detected the DuckDB CLI but invoked a nonexistent submodule build. | The script now prefers `DUCKDB_SHELL`, then a native CLI built from the DuckDB submodule, and finally `duckdb` from `PATH`. |
| `listen EPERM` or an occupied port while starting a server | The environment prevents binding the requested port, or another process already uses it. | Allow local port binding or select another port, for example `PORT=8091`. |
| Terminal tab closes after a failed Make command | `set -e` exits the interactive shell when a command fails. | Run `set +e` and use the `&&` chains in section 6.1. |
| Karma or `make shell_check` cannot launch Chrome on macOS: `spawn Unknown system error -88` | macOS rejects the Chrome executable as a malformed Mach-O file (`EBADMACHO`). | Set `CHROME_BIN` to installed Chrome and check `"$CHROME_BIN" --version`, as in section 6.1. |
| Puppeteer/Karma fails under Node.js 26 | The current test dependencies are incompatible with Node.js 26. | Run browser tests with Node.js 24. This does not prevent building the app with Node.js 26. |
| `could not be fetched from .../<commit-hash>/...` with the submodule at a tag | Built without `OVERRIDE_GIT_DESCRIBE`. | Export it as in section 3 and rebuild both variants. |
| Extension fetch returns HTTP 403 or 404 | The binary is unavailable at the requested version/platform path, or the server points at another checkout. | Check the full URL and server directory; run the `curl` loop in section 5.4; use `FROM core` or a local checkout. |
| Extension metadata mismatch | The binary was built for another version or platform. | Rebuild it; renaming the directory does not change its metadata. |
| Unsigned-extension error | `allowUnsignedExtensions` was not set before the database opened. | Set it in the startup config (section 5.2), or open the shell page with `?local-extensions`, in a fresh tab. |
| HTTPFS fails on OpenSSL or `curl/curl.h` | The HTTPFS revision lacks the required Emscripten guards. | Use a revision with those guards. A warning about its unused `vcpkg.json` is expected for an HTTPFS-only Wasm build. |
