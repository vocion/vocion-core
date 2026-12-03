# Vocion on AWS — single-EC2 + Docker Compose

The simplest path to a public Vocion URL. One VM runs the Next.js app, the
feedback worker, Caddy (TLS), Postgres (pgvector), and Langfuse — which
self-hosts by default and is six containers on its own. Configured by
[`docs/deployment/observability.md`](../../docs/deployment/observability.md),
which also covers opting out to Langfuse Cloud. No
autoscaling, no ALB, no ECS — right for pilot/demo. Graduate to App Runner
or ECS once traffic justifies it.

## Topology

```
  Internet → :443 → Caddy (TLS) → app:3000
                                  ↓
                              postgres (pgvector + FTS)
                              langfuse
                              otel
                              worker (poll loop)
```

All services run as Docker containers on the same EC2 instance. Caddy
provisions Let's Encrypt certs automatically. Retrieval is first-party:
pgvector HNSW + Postgres FTS in the app DB itself, served by
`services/RetrievalService`.

## Sizing

| Instance | vCPU / RAM | $/hour (us-east-1) | Notes |
|---|---|---|---|
| `t3.large` | 2 / 8 GB | ~$0.08 | Demo / pilot. Embedding throughput limited. Can't build the app image itself with the defaults (below). |
| `r6i.large` | 2 / 16 GB | ~$0.13 | Comfortable for small org corpora. |
| `r6i.xlarge` | 4 / 32 GB | ~$0.25 | Multiple agents, larger contexts. |

The image builds on the box, beside the running stack. A box's first build
starts with an empty build cache and, by default, also writes Turbopack's
build cache for the next build; it peaks at about 9.0 GiB (9,241 MiB, one
run). Without that write it peaks at about 6.9 GiB (6,987 and 7,081 MiB, two
runs), measured with `CI=1` set in the build. `--build-arg
VOCION_BUILD_FS_CACHE=0` turns off the same write
(`packages/core/next.config.ts`). It wasn't measured on this version, but on
v8.47.2 it peaked at 11,349 MiB (run 45851517871) against 11,425 MiB with
`CI=1` (run 45855819227, attempt 2), in separate runs, both whole-image
builds. Before #1598 the two figures were about 12.5 GiB and 8.7 GiB. The
9.0 and 6.9 GiB figures are builds of #1598's change (commit 7ba8df928, on
top of v8.48.0) and the 12.5 and 8.7 GiB figures are builds of plain v8.48.0
(Next 16.4.6), all cold builds of the image's `builder` stage in one workflow
run, each on a GitHub-hosted `ubuntu-latest` runner with 4 CPUs and 16 GB.
Each figure is the build's anonymous memory plus swap above the idle runner,
sampled every second; the method and runs are in
`packages/core/src/app/api/v1/README.md`.

A build that reuses the cache needed about 4.4 GB in #670, and hasn't been
measured since the build grew. #670 measured the runner's used memory above
idle, sampled every 2 seconds, and found about 7.9 GB for a first build.
Measured that way, the #670 commit's first build peaks at 7,156 MiB (7.5 GB,
run 45851517871), and at 6,845 MiB measured the way above.

So a `t3.large` (8 GiB) can't run its own first build with the defaults.
Whether it can without the cache write, with the stack stopped, hasn't been
shown: during the two 6.9 GiB builds the whole runner's memory in use
(`MemTotal` minus `MemAvailable`, which includes about 1.1 GiB the idle
runner already used) peaked at 8,156 and 8,288 MiB, and in #670, when the
build was smaller, a build limited to 2 CPUs and 6.8 GB ran out of memory.
On a `t3.large`, get the image onto the box some other way, or start on a
bigger instance.

An `r6i.large` (16 GiB) has room for the build only if the running stack
leaves enough free. In #670 the stack left about 8.8 GiB free on one without
swap, less than the default first build's 9.0 GiB. That hasn't been measured
again since, so pull a CI-built image there too (below).

Plus one **100 GB gp3 EBS** volume attached at `/opt/vocion-data` for
Postgres + Langfuse persistence. `bootstrap.sh` moves Docker's
`data-root` onto this volume, which is what puts the named volumes —
including Langfuse's ClickHouse — on it rather than on the root disk.

Snapshot lifecycle: 1 per day, retain 7, created by the Data Lifecycle
Manager policy in `infra/terraform/snapshots.tf`. It selects the volume
by its `Name = "vocion-data"` tag.

## First-time bring-up

```bash
# 1. Launch an Amazon Linux 2023 instance. Pick the size + 100 GB gp3.
#    Security group: 22 (SSH from your IP), 80, 443.
#    Attach an Elastic IP.

# 2. Point a DNS A record at the Elastic IP. (Caddy needs DNS resolving
#    before Let's Encrypt will issue.)

# 3. SSH in.
ssh -i ~/.ssh/your-key.pem ec2-user@<elastic-ip>

# 4. Become root (the bootstrap installs docker + clones the repo).
sudo -i

# 5. Clone the repo.
git clone https://github.com/vocion/core.git /opt/vocion

# 6. Copy + fill in the env file. Don't skip — bootstrap aborts otherwise.
cp /opt/vocion/infra/aws/.env.production.example /opt/vocion/infra/aws/.env.production
vi /opt/vocion/infra/aws/.env.production
# Set: VOCION_HOSTNAME, NEXT_PUBLIC_APP_URL (https://<VOCION_HOSTNAME>),
# all (set me) secrets.

# 7. Run bootstrap. Takes 3–5 minutes on first boot.
bash /opt/vocion/infra/aws/bootstrap.sh
```

Visit `https://${VOCION_HOSTNAME}` once Caddy reports the cert is provisioned.

### The site's address: `NEXT_PUBLIC_APP_URL` and `AUTH_URL`

These two variables hold the same value: the address people open the site at,
such as `https://app.example.com` (the scheme, the host, and a port only when
it isn't the default). Neither one names a page; whatever reads it adds its own
path after it.

- `NEXT_PUBLIC_APP_URL` is Vocion's name for it. Vocion's own links start with
  it, such as the link in an invite email (`configuredOrigin` in
  `packages/core/src/services/auth/emailLink.ts`, which falls back to
  `AUTH_URL`) and the other absolute links (`appBaseUrl` in
  `packages/core/src/libs/links.ts`). It is also baked into the browser code
  at build time, which is why `pull-app-image.sh` refuses an image built for a
  different address.
- `AUTH_URL` is the name Auth.js, the sign-in library, reads it under, and
  it adds `/api/auth/...` after it: the address Google sends people back to
  after they sign in is `https://app.example.com/api/auth/callback/google`.
  Its older name, `NEXTAUTH_URL`, still sets the address, but on its own a
  production server on a box like this refuses every sign-in, because Auth.js
  trusts the host there only for `AUTH_URL` or `AUTH_TRUST_HOST` (`trustHost`
  in `@auth/core` `lib/utils/env.js`, which also trusts Vercel and Cloudflare
  Pages). Use `AUTH_URL`, or neither. With no `AUTH_URL`,
  Auth.js takes the address from each request instead, and a box set up that
  way was seen sending people to `https://0.0.0.0:3000` after they signed in.

Set only `NEXT_PUBLIC_APP_URL`, in `.env.production` (Setup step 6). When
neither `AUTH_URL` nor `NEXTAUTH_URL` is set, the app copies the scheme, host
and port of `NEXT_PUBLIC_APP_URL` into it the first time sign-in runs
(`packages/core/src/libs/authUrlFallback.ts`). It drops
any path, because Auth.js reads a path in `AUTH_URL` as the prefix of its own
routes in place of `/api/auth`. The app reads `NEXT_PUBLIC_APP_URL` from the
container's environment when it runs, not only at build time. A site that
answers on more than one address sends every sign-in through this one. A box
already running with `AUTH_URL` or `AUTH_TRUST_HOST` set needs no edit to take
this change; `AUTH_TRUST_HOST` can stay.

`AUTH_URL` stays as an override for a setup that needs sign-in somewhere else:
the Playwright suite points it at its own test server
(`packages/core/playwright.config.ts`). When it's set, it always wins, so a
deployment should leave it unset or set it to the same address.

If `NEXT_PUBLIC_APP_URL` is missing, isn't a full address, isn't an `http://` or
`https://` address, or starts with `http://` (sign-in cookies then aren't
marked Secure), the app log says so when sign-in first runs: the first time
someone opens the home page, a dashboard, sign-in or sign-up page, or anything
calls `/api/auth`.

After a deploy, check the address sign-in sends people back to:

```bash
# Asks the app directly with a wrong Host header, the way a misconfigured proxy
# would send it; every address printed should still start with
# https://<your hostname>/api/auth/callback/
sudo docker exec vocion-app node -e "require('http').get({ host: '127.0.0.1', port: 3000, path: '/api/auth/providers', headers: { Host: '0.0.0.0:3000' } }, (res) => res.pipe(process.stdout))" | grep -o '"callbackUrl":"[^"]*"'

# Asks the same through Caddy at the public address (VOCION_HOSTNAME in
# .env.production); use http:// on the :80-only site
curl -s "https://<your hostname>/api/auth/providers" | grep -o '"callbackUrl":"[^"]*"'
```

Nothing printed means sign-in didn't answer with its addresses; the app's log
(`sudo docker logs vocion-app 2>&1 | grep '\[auth\]'` for the sign-in
warnings) says why.

To undo this change, redeploy the git ref from before it, and on a box that
pulls prebuilt images, the image built from that ref too (see Updating below):

```bash
# A box that pulls prebuilt images: the previous image and the ref it was built from.
# The image is <registry>/<repository>:<commit>, the commit being that ref's, as
# push-app-image.sh tagged it (see Updating below).
sudo env VOCION_APP_IMAGE=<previous image> bash /opt/vocion/infra/aws/update.sh <previous ref>

# A box that builds on itself: the previous ref only
sudo bash /opt/vocion/infra/aws/update.sh <previous ref>
```

These paths assume core is checked out at `/opt/vocion`, as in Setup above; a
parent project's box uses its own checkout path.

Set `AUTH_URL` to the site's address in `.env.production` before undoing.
Without this change, a box with neither `AUTH_URL` nor `AUTH_TRUST_HOST` set
refuses every sign-in, and a box with only `AUTH_TRUST_HOST` takes sign-in
addresses from each request again, the setup that was seen sending people to
`https://0.0.0.0:3000`.

## Updating

```bash
sudo bash /opt/vocion/infra/aws/update.sh           # pull current branch's HEAD
sudo bash /opt/vocion/infra/aws/update.sh v0.3.0    # switch to a tag
sudo bash /opt/vocion/infra/aws/update.sh main      # back to main
```

The script gets the app image, applies any new migrations, then
rolling-restarts only `app` + `worker` (Postgres + Caddy stay untouched).

**Pull a CI-built image rather than building here.** A first build peaks at
about 9.0 GiB of memory, or about 6.9 GiB without writing Turbopack's build
cache (see the sizing notes above), and on this box it competes with
Postgres and Langfuse (#670). Build in CI with `push-app-image.sh` and pass
the image in:

```bash
sudo VOCION_APP_IMAGE=<registry>/<repository>:<commit> bash /opt/vocion/infra/aws/update.sh <git-ref>
```

`pull-app-image.sh` logs in to ECR with the instance role, pulls with three
tries, refuses an image built for a different `NEXT_PUBLIC_APP_URL`, and tags
it `vocion-app:latest`. A failed pull stops the deploy before migrations, with
the old containers still serving. Before it pulls, it removes the repository's
older images, keeping the running one (`vocion-app:latest`, also the rollback)
and the one being pulled, so a box holds two app images rather than every one
it has pulled. `KEEP_OLD_APP_IMAGES=1` skips that. `bootstrap.sh` takes the same variable. Pass
the ref the image was built from, so the migrations match it. The CI job, IAM
and ECR setup are in
[docs/deployment/parent-project-pattern.md](../../docs/deployment/parent-project-pattern.md#build-the-app-image-in-ci-the-box-only-pulls-it).
The ECR login belongs to root, so check a pull by hand with `sudo docker pull`.

**Without `VOCION_APP_IMAGE`, both scripts build on the box** and log `no
VOCION_APP_IMAGE given`. If you passed one and still see that line, sudo
stripped the variable (see the sudo note under Migrations); use
`sudo env VOCION_APP_IMAGE=... bash ...`.

The build keeps Turbopack's build cache on the box between deploys
(#670), so a deploy recompiles only what changed. That needs Docker's buildx
plugin, so both scripts run `install-buildx.sh` before they build. Amazon
Linux 2023's `docker` package, which `bootstrap.sh` installs, already ships it
(buildx 0.12.1 with Docker 25.0.14, checked 2026-09-28), so on most boxes the
script does nothing. On a box without it, the first deploy logs `installing
docker-buildx plugin`, downloads a pinned release from GitHub and checks its
checksum. A failed download stops
the deploy before the build, with the old containers still serving.

Migrations run **before** the containers roll, and a migration failure
aborts the deploy with the old containers still serving. That order does
not remove the schema-skew window — it puts the outgoing release in front
of the new schema for the length of the roll — so migrations must stay
backward-compatible with the release they are replacing: expand in one
deploy, contract in a later one. The script does not seed workspace
content, see [Workspace content](#workspace-content).

## Migrations

`infra/aws/apply-migrations.sh` applies `packages/core/migrations/*.sql`
through `psql` in the Postgres container, recording each file in a
`__pgsql_migrations` table. `drizzle-kit` cannot be used here: it is a
devDependency that the Next.js standalone build trims out of the runtime
image.

```bash
sudo bash /opt/vocion/infra/aws/apply-migrations.sh
```

Both `bootstrap.sh` and `update.sh` call it and neither swallows its exit
code — a failed migration fails the deploy.

**Baselining an existing database.** On a box whose schema was migrated
some other way, `__pgsql_migrations` is empty, and replaying every file
would fail on the first `CREATE TABLE`. The script detects this and
stops rather than guessing. It baselines itself automatically when
`drizzle.__drizzle_migrations` exists; otherwise state the position once:

```bash
# See what it would do, without writing anything:
sudo bash /opt/vocion/infra/aws/apply-migrations.sh --check

# Schema is fully up to date:
sudo bash /opt/vocion/infra/aws/apply-migrations.sh --baseline all

# Applied by hand up to a known file:
sudo bash /opt/vocion/infra/aws/apply-migrations.sh --baseline 0042_thing.sql
```

Use the flag rather than `sudo MIGRATIONS_BASELINE=... bash`, which the
default sudoers `env_reset` can refuse for a user with narrower sudo rights
than Amazon Linux 2023's `ec2-user` (whose `ALL` rule lets it through,
checked 2026-09-28). The env var still works when it is
already exported. An explicit baseline takes precedence over the drizzle
history, so it also covers a database drizzle migrated part of the way
and a person finished by hand.

To find the last applied file, open the newest migrations and check
whether what they create already exists:

```bash
sudo docker exec vocion-postgres psql -U postgres -d vocion -c '\d <table>'
```

**Migrations that use `CONCURRENTLY`.** Each file normally applies inside
one transaction, so a mid-file error rolls back. `CREATE INDEX
CONCURRENTLY` cannot run inside a transaction, so a file containing it is
applied unwrapped and the log says so — a partial failure in that file
stays partial and needs a person.

## Workspace content

`bootstrap.sh` and `update.sh` don't apply a workspace. A parent project
that keeps its workspace in git applies it on every deploy by calling
`apply-workspace.sh` from its own bootstrap, after `docker compose up` and
after `apply-migrations.sh`:

```bash
sudo WORKSPACE_DIR=/opt/acme/workspace/northwind \
  WORKSPACE_PROJECT=<project id or slug> \
  WORKSPACE_APPLIED_BY="deploy@$(git -C /opt/acme rev-parse --short HEAD)" \
  bash /opt/acme/vocion-core/infra/aws/apply-workspace.sh
```

The runtime image can't run `workspace:apply` (no tsx, no `src/`), and the
box has no Node, so the script runs `npm ci --ignore-scripts` and the apply
in a one-off `node:20` container on the stack's network. It gets only the
app's settings the apply reads: `DATABASE_URL`, the regions,
`VOCION_SCHEDULE_OWNER`, the `DURABLE_*` settings, and
`WORKSPACE_TEMPLATE_VARS` with each variable it names. Before it applies
anything it checks that the project exists and, on an app with
`VOCION_SCHEDULE_OWNER=1`, that the app's job executor has created
`durable.workflow_schedules`. A database with no projects yet (a fresh box)
logs and exits 0; a project that isn't there exits 1. Set
`WORKSPACE_OVERLAY_DIR` to lay one environment's differences over a copy of
the folder first. The script's header lists every setting.

What a parent should know before relying on it:

- **`npm ci` runs on the box, on every deploy.** `node_modules` lands in the
  core checkout on the root volume, and the npm cache lives in the
  `vocion-workspace-apply-npm-cache` volume. `APPLY_TIMEOUT_SECONDS`
  (default 900) stops a run that hangs. A run that finds an earlier one
  still going waits for it rather than killing it.
- **Only the core checkout, the workspace folder and its `.git` are
  mounted**, so the rest of the parent's checkout isn't in reach. Every
  `.env*` file in those, down to four folders deep and outside
  `node_modules`, is covered with an empty read-only file, so a secret file
  in the core checkout isn't readable by anything the apply loads. A
  symlink named `.env*` isn't covered.
- **The database checks use the app's own `DATABASE_URL`**, through psql in
  `POSTGRES_CONTAINER`, so they read the database the apply writes to.
- **Re-running by hand** is the same command with the same environment.

Without such a call, apply from a checkout with dev dependencies installed
(`npm run workspace:apply`), or edit in the in-product workspace editor. See
[docs/workspace.md](../../docs/workspace.md).

## Testing the deploy scripts

```bash
bash infra/aws/deploy-scripts.test.sh
```

Runs on any machine with Docker. It starts a throwaway `pgvector`
container, exercises every branch of `apply-migrations.sh`, and runs both
`update.sh` and `bootstrap.sh` against fake `docker`/`git` binaries — the
migration step really executes against the test database — to assert that
migrations precede the container roll and that a failed migration aborts
the deploy instead of reporting success. Everything it creates is removed
on exit. `bootstrap.sh`'s system-prereq and docker-data-root sections are
skipped by the fakes; the rest of it runs. `install-buildx.sh` runs against a
fake `curl`, so the tests check its checksum and failure handling without
downloading anything. `pull-app-image.sh` and `push-app-image.sh` run against
fake `aws` and `docker`, covering the ECR login, pull retries, the app-URL
check, the refusals, and that a deploy given an image never builds.

`apply-workspace.sh` has its own test, which needs no Docker and runs in CI
on every pull request:

```bash
bash infra/aws/apply-workspace.test.sh
```

Those fakes don't build anything. `.github/workflows/app-image.yml` does:
on a pull request that touches the Dockerfile or either image script, it
builds and pushes to a registry on the runner twice (the second time proving
the cache works), pulls the image the way a box does, checks the app-URL
refusal, applies the migrations and boots the image. Run it by hand from the
Actions tab after any other change to the image build.

## Logs + ops

```bash
# Tail all Vocion containers
docker compose -p vocion logs -f --tail=200

# Single service
docker compose -p vocion logs -f app
docker compose -p vocion logs -f worker
docker compose -p vocion logs -f caddy

# Run a one-shot command inside the app container
docker compose -p vocion exec app sh -c 'cd packages/core && npm run db:studio'
docker compose -p vocion exec app sh -c 'cd packages/core && npm run eval:run -- --dataset sales-assistant-baseline'
```

## AWS profile + IAM

Operator's local AWS CLI uses the `metacto` profile:

```bash
AWS_PROFILE=metacto aws ec2 describe-instances
AWS_PROFILE=metacto aws ssm start-session --target i-...
```

The EC2 instance itself does NOT need an IAM role for the app to run
(secrets come from `.env.production`). Optionally attach a role for:
- CloudWatch logs export (rather than `docker logs`).
- S3-based EBS snapshot lifecycle.
- SSM Session Manager (avoid managing SSH keys).

## Client addresses and rate limits

Sign-in lockouts, the second-factor wall and the API caps count per client
address (`libs/rateLimit`), and the app reads that address from
`X-Forwarded-For`, counting `VOCION_TRUSTED_PROXY_COUNT` entries from the right
(`libs/http/clientIp.ts`). Each proxy appends the address of whoever connected
to it, so the number to set is **how many proxies sit between the person and the
app**:

| Topology | `VOCION_TRUSTED_PROXY_COUNT` | Also needed |
|---|---|---|
| This box: Caddy → app | `1` (the default) | nothing; Caddy replaces any client-sent header with the address it saw |
| Load balancer (ALB/NLB) → Caddy → app | `2` | Caddy `trusted_proxies` set to the load balancer's subnets, or Caddy overwrites the header with the balancer's address |
| CDN (CloudFront) → load balancer → Caddy → app | `3` | the same `trusted_proxies`, and the CDN configured to forward `X-Forwarded-For` |

Too low, and everyone is counted as the CDN edge or the balancer they came
through: one busy office's sign-ins start refusing another's. Too high, and a
client can pick its own address again. With no forwarding header at all the
app skips per-address limits and logs one warning per process saying so —
search the app log for `no X-Forwarded-For` after a deploy that changed the
topology. Vocion Cloud sits behind a load balancer, so it needs the second or
third row, never the default.

## DNS + TLS

- Caddy speaks ACME with Let's Encrypt out of the box.
- HTTP-01 challenge requires `:80` reachable. Don't block it in the SG.
- Cert renews automatically every 60–90 days. Caddy logs note it.
- Wildcard certs require DNS-01 — not configured here; one hostname per
  instance is fine for pilot.

## Backups

EBS snapshots of the data volume cover Postgres and Langfuse data,
because `bootstrap.sh` puts Docker's volumes there. They are crash
consistent, not point-in-time: recovery replays like a power cut, and
anything written since the last snapshot is gone. Belt-and-suspenders,
cron a `pg_dump` to S3:

```bash
# /etc/cron.d/vocion-pgdump
0 3 * * * ec2-user docker compose -p vocion exec -T postgres pg_dump -U postgres vocion | gzip | aws s3 cp - s3://your-bucket/vocion-pg/$(date +\%Y-\%m-\%d).sql.gz
```

## Scaling out

When traffic exceeds one VM, the next-step paths:

1. **Move web tier to App Runner.** Push `vocion-app:latest` to ECR,
   wire App Runner to the repo, point at the same Postgres. Worker stays
   on the EC2.
2. **Move everything to ECS Fargate.** Each container becomes an ECS
   service; ALB in front; RDS Postgres (pgvector extension on the RDS
   instance).

Both are documented as future-state in `docs/upgrades/aws-app-runner.md`
(unwritten — add when needed).

## Costs

Single `r6i.large` + 100 GB gp3 + Elastic IP + 100 GB egress/month:
**~$120/month**. Plus model usage (Anthropic + OpenAI) — variable.
