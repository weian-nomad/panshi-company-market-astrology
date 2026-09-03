# Studio deployment

`deploy/deploy.sh` builds the Studio worker image, ships it to the deployment
host, materialises the two credential env files from the central Nomad vault,
installs the systemd units in `deploy/systemd/` and enables the schedule.

Product contract: [`docs/STUDIO.md`](../docs/STUDIO.md) (sections 「環境與資料」
and 「systemd 排程」). This file only covers the mechanics.

No host, address or server path is baked into the script. Every target comes
from an environment variable or a flag, so the same script serves any host.

## Prerequisites

On the machine you run the script from:

- `docker`, `git`, `tar`, `gzip`, `ssh`.
- An SSH alias for the deployment host in `~/.ssh/config`, exported as
  `PANSHI_HOST`. The script never constructs an address itself.
- The central Nomad vault (`NOMAD_KEY_VAULT`, default `~/.config/nomad/keys.env`,
  mode `600`) containing `OPENAI_API_KEY`, `YOUTUBE_OAUTH_CLIENT_ID`,
  `YOUTUBE_OAUTH_CLIENT_SECRET` and `YOUTUBE_REFRESH_TOKEN`.

On the deployment host:

- systemd v247 or newer (`LoadCredential=` support) and Docker.
- A runtime account matching `User=`/`Group=` in `deploy/systemd/*.service`,
  able to use Docker, plus passwordless `sudo` for the deploying account
  (override the escalation command with `PANSHI_REMOTE_SUDO`).
- Two persistent directories writable by container UID/GID `1001:1001`, passed
  as `PANSHI_DATA_DIR` (market + studio SQLite) and `PANSHI_STUDIO_DIR` (media).
  These are only needed the first time, when `studio.env` is created.

## Commands

Preview everything without contacting the host and without reading any secret:

```bash
PANSHI_HOST=<ssh-alias> ./deploy/deploy.sh --dry-run
```

First deployment to a host (creates `studio.env` from `.env.studio.example`):

```bash
PANSHI_HOST=<ssh-alias> \
PANSHI_DATA_DIR=<host-data-dir> \
PANSHI_STUDIO_DIR=<host-media-dir> \
PANSHI_SITE_URL=https://<public-host>/ \
  ./deploy/deploy.sh
```

Routine deployment (re-runnable; an unchanged image is not re-transferred):

```bash
PANSHI_HOST=<ssh-alias> ./deploy/deploy.sh
```

Run the one-time seven-year market backfill on a brand-new host, after the
first deploy has installed the units:

```bash
ssh <ssh-alias> sudo systemctl start panshi-studio-backfill.service
ssh <ssh-alias> journalctl --unit panshi-studio-backfill.service --follow
```

### What a deploy does

1. Resolves the image tag from the git sha (`panshi-studio:<sha>`), refusing a
   dirty tree unless `--allow-dirty`.
2. Checks the vault allowlists by **name**; values are never printed.
3. `docker build --file Dockerfile.studio`.
4. `docker save | ssh … docker load`, skipped when the host already has the tag.
5. Creates `/etc/panshi` (`755`) and `/etc/panshi/credentials` (`700`), both
   `root:root`.
6. Writes `credentials/studio-generate.env` (`OPENAI_API_KEY` only) and
   `credentials/studio-publish.env` (the three YouTube values only), each
   `root:root` mode `600`, atomically, with the content arriving on a pipe —
   never as a command-line argument and never in a log.
7. Renders `/etc/panshi/studio.env` with the new `PANSHI_STUDIO_IMAGE`, keeping
   every other setting the host already had, and records the outgoing image for
   rollback.
8. Installs `deploy/systemd/*` and runs `daemon-reload`.
9. `enable` + non-blocking `start` for `panshi-studio-market-update.service`,
   `enable --now` for `panshi-studio-generate.timer`.
10. Verifies directory `700` / files `600` / owner `root:root`, then polls the
    health endpoint.

Secrets live only in the two mode-600 files. systemd hands them to a single
service invocation through `LoadCredential=`, and Docker reads them with
`--env-file %d/…`, so no key enters the service manager environment, a unit
file, an image, this repository or a log.

## AUTO_PUBLISH and the publish timer

Publishing is gated on purpose. `docs/STUDIO.md:91`: while the YouTube API
compliance audit is still pending, the host runs `AUTO_PUBLISH=false` — batches
are generated, validated and parked in the `ready` queue rather than uploaded as
private videos that cannot later be flipped public.

The script therefore:

- creates a **new** `studio.env` with `AUTO_PUBLISH=false` and does not enable
  `panshi-studio-publish.timer`;
- on later deploys **preserves** whatever `AUTO_PUBLISH` the host already has
  and leaves the publish timer alone, so a routine deploy never silently stops
  or starts publishing.

Flip publishing on only after the compliance audit passes and the channel owner
has completed the OAuth consent — this is the founder-only step:

```bash
PANSHI_HOST=<ssh-alias> ./deploy/deploy.sh --enable-publish
```

That sets `AUTO_PUBLISH=true` and runs `systemctl enable --now
panshi-studio-publish.timer`. The queued trading days then upload in order; there
is no per-video approval. To stop publishing again:

```bash
PANSHI_HOST=<ssh-alias> ./deploy/deploy.sh --disable-publish
```

## Rollback

Each deploy records the image `studio.env` pointed at before the change in
`/etc/panshi/studio-image.previous`, and the script never deletes images unless
you pass `--prune-old-images`. To go back:

```bash
PANSHI_HOST=<ssh-alias> ./deploy/deploy.sh --rollback
```

This repoints `PANSHI_STUDIO_IMAGE` at the recorded image (aborting if that
image is no longer on the host), reloads systemd and re-runs the health check.
The rollback is itself reversible: the image you rolled away from becomes the
new recorded previous. Rollback touches neither the credential files nor
`AUTO_PUBLISH`.

The timers are `Type=oneshot` units, so the next scheduled run picks up the
restored image; nothing needs restarting.

## Flags and environment

| Flag | Effect |
| --- | --- |
| `--dry-run` | Print every step; never contact the host, never read a secret value. |
| `--rollback` | Repoint `studio.env` at the previously deployed image. |
| `--enable-publish` | `AUTO_PUBLISH=true` and enable the publish timer. |
| `--disable-publish` | `AUTO_PUBLISH=false` and disable the publish timer. |
| `--skip-build` | Reuse an image that already exists. |
| `--skip-health` | Skip the post-deploy health check. |
| `--allow-dirty` | Allow deploying a dirty tree (tag gets `-dirty`). |
| `--prune-old-images` | Remove host images other than the new and previous ones. |

| Variable | Default |
| --- | --- |
| `PANSHI_HOST` | required (except `--dry-run`) |
| `NOMAD_KEY_VAULT` | `~/.config/nomad/keys.env` |
| `PANSHI_ETC_DIR` | `/etc/panshi` |
| `PANSHI_SYSTEMD_DIR` | `/etc/systemd/system` |
| `PANSHI_IMAGE_NAME` | `panshi-studio` |
| `PANSHI_IMAGE_TAG` | current git sha |
| `PANSHI_HEALTH_URL` | `http://localhost:3000/api/health` |
| `PANSHI_REMOTE_SUDO` | `sudo -n` |
| `PANSHI_SSH` / `PANSHI_SSH_OPTS` | `ssh` / empty |
| `PANSHI_DATA_DIR`, `PANSHI_STUDIO_DIR`, `PANSHI_SITE_URL` | first deploy only |

## Notes

- Re-running is safe. An unchanged image is not re-sent, credential files are
  rewritten from the same vault values, and `studio.env` keeps its host-specific
  settings.
- Because an existing `studio.env` is preserved rather than regenerated, a new
  key added to `.env.studio.example` does not propagate on its own — add it on
  the host, or delete `studio.env` there to have it recreated from the template.
- The deploy aborts if a rendered fresh `studio.env` still contains
  `/path/to/…` placeholders, i.e. if `PANSHI_DATA_DIR` / `PANSHI_STUDIO_DIR`
  were not supplied.
- Never commit credentials, host addresses or server paths to this repository
  (`AGENTS.md`).
