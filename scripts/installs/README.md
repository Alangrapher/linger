## Local model stack: `stack.sh` / `stack.ps1`

`stack.sh` (Linux, macOS) and `stack.ps1` (Windows) run a pinned version of `localmodels stack`.
Both scripts hold only the version pin, no source: the first run downloads that version's
lightweight `localmodels` kit from `@simplexai/localmodels-<target>` and its paired shared Python
runtime from `@simplexai/localmodels-python-<target>` on npm, checks both archive SHA256s pinned in
the script and every file listed in `tool.json` and `runtime.json`, then caches them separately
(reusing the shared Python runtime across releases); later runs start offline and need no system Python.

```sh
scripts/installs/stack.sh --help
scripts/installs/stack.sh capabilities --json
scripts/installs/stack.sh plan --offline
scripts/installs/stack.sh apply "/path/to/plan.json" --approve CONFIRMATION_ID
```

```powershell
powershell -ExecutionPolicy Bypass -File scripts\installs\stack.ps1 --help
```

`--region auto|global|cn` before the command selects the registry (`-Region` in PowerShell).
The flag overrides `SIMPLEX_REGION`, which defaults to `auto`. Auto probes the first 256 KiB of
the pinned tarball from both registries in parallel with a five second deadline. It chooses the
faster success and defaults to global if both fail. A download error retries the other registry
once. A SHA256 mismatch is fatal. Only `SIMPLEX_REGION=cn|global` crosses into localmodels: an
explicit `--region cn|global` or `SIMPLEX_REGION=cn|global` is passed as-is, while an `auto` npm
race selects just this script's kit tarball and exports `SIMPLEX_REGION=auto`, so localmodels
probes npm, PyPI, and the model-hub data plane itself and owns its own
`$LOCALMODELS_STATE/region.json`. This script never sets `SIMPLEX_REGION_FILE`.
Redirects stay on HTTPS and are limited to five hops.

Other arguments pass unchanged to `localmodels stack`; with no arguments it shows the help. Where the CLI
hints say `python3 -m localmodels stack`, use `stack.sh` here. `apply` still needs the full
confirmation ID the plan prints; the scripts never plan or install on their own.

Environment variables:

- `LOCALMODELS_KIT_HOME`: kit cache directory, default `~/.cache/simplex-localmodels/kits` (on Windows `%LOCALAPPDATA%\simplex-localmodels\kits`).
- `SIMPLEX_NPM_REGISTRY`: replace both registry bases with a test registry or private mirror. Archive SHA256 and size pins still apply.
- `SIMPLEX_REGION`: `global` uses `registry.npmjs.org`; `cn` uses `registry.npmmirror.com`; `auto` probes both.
- `SIMPLEX_IMAGE_MIRROR`: used by the Simplex container installer for its cn image registry. It does not change localmodels kit downloads.
- `LOCALMODELS_KIT_BASE_URL`: legacy mirror layout serving the same pinned npm archives as `<target>.tgz` (with shared runtimes under `runtimes/<target>.tgz` unless `LOCALMODELS_RUNTIME_BASE_URL` overrides the runtime base URL).
- `LOCALMODELS_RUNTIME_BASE_URL`: optional mirror base URL for the pinned shared Python runtime archive `<target>.tgz`. Archive SHA256 and size pins still apply.

The Simplex installer does not go through `stack.sh`; it calls the same kind of localmodels kit
directly and by convention pins the same version as here.

Run the pinned script without cloning the repository:

```sh
# global
curl -fsSL https://cdn.jsdelivr.net/npm/@simplexai/localmodels@0.2.1-dev.999/stack.sh | sh -s -- --region global --help
# cn
curl -fsSL https://releases.heylinger.com/cli/localmodels/qa/whi1417-20261210/cli/localmodels/0.2.1.dev999/stack.sh | sh -s -- --region cn --help
```

```powershell
irm https://cdn.jsdelivr.net/npm/@simplexai/localmodels@0.2.1-dev.999/stack.ps1 -OutFile stack.ps1
powershell -ExecutionPolicy Bypass -File .\stack.ps1 -Region global --help
# cn script URL: https://releases.heylinger.com/cli/localmodels/qa/whi1417-20261210/cli/localmodels/0.2.1.dev999/stack.ps1
```

The cn script comes from the release CDN, where the release job uploads it and reads it back by
SHA256; it is byte-identical to the npm copy. npmmirror serves only tarballs of this package: its
`/files/` paths answer 403 because the package is not on cnpm's unpkg allowlist. With `--region cn`
the script then downloads the kit from npmmirror.

Source, templates and tests live in `localmodels/` and `scripts/installs/` of simplex-localmodels.
Each localmodels release publishes the platform kits and the platform-independent
`@simplexai/localmodels` package containing both scripts and `release.json`.
To adopt a release, manually copy its generated `stack.sh`, `stack.ps1` and this section into the
consumer repository, preserving the other install scripts and README sections. Keep the generated files unchanged.
The version pin only says which published CLI runs; platform and GPU support and real-device acceptance status are set by
simplex-localmodels's release notes and hardware compatibility documentation.
