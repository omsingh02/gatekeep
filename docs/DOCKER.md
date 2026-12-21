# Self-hosting with Docker

Run Gatekeep on any server with Docker instead of Vercel. The database and auth still live in Supabase (hosted
or [self-hosted](https://supabase.com/docs/guides/self-hosting)). Files stay in Supabase Storage by default, or
can go to an S3-compatible bucket or to this server's own disk ([File storage](#file-storage)).

## Prerequisites

- Docker with the Compose plugin
- A Supabase project set up as in [DEPLOYMENT.md](DEPLOYMENT.md) steps 1–3 (migrations applied, owner account
  created, and, unless you use another storage driver, the private `files` and public `branding` buckets)

## Run

```bash
git clone https://github.com/omsingh02/gatekeep.git gatekeep
cd gatekeep
cp .env.example .env        # fill in the values
docker compose up -d --build
```

The app listens on `http://localhost:3000`. Compose starts two services:

| Service | Purpose |
|---|---|
| `app` | The Next.js server (standalone build, runs as a non-root user) |
| `cron` | Calls `/api/cron/keep-alive` daily with `CRON_SECRET` so a free-tier Supabase project isn't paused |

### Build-time vs runtime variables

- `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` and `NEXT_PUBLIC_APP_URL` are inlined into the
  browser bundle **at build time**. Changing them requires `docker compose up -d --build`.
  `NEXT_PUBLIC_SUPABASE_URL` also sets the Content-Security-Policy, so a Supabase that isn't on `supabase.co`
  (self-hosted, or a custom domain) works once it is set before the build.
- `SUPABASE_SERVICE_ROLE_KEY`, `OWNER_EMAILS`, `RESEND_API_KEY`, `EMAIL_FROM`, `GATEKEEP_TIMEZONE` and
  `CRON_SECRET` (and `GATEKEEP_SECRET`, with `STORAGE_DRIVER=local`) are read **at runtime** from `.env` and are
  never baked into the image.

## File storage

`STORAGE_DRIVER` in `.env` picks where uploaded files and the logo are kept: `supabase` (the default), `s3` or
`local`. The `s3` settings are in `.env.example`.

### On this server's disk (`local`)

For one self-hosted instance with no object storage to run, set these in `.env`:

```bash
STORAGE_DRIVER=local
GATEKEEP_SECRET=...   # openssl rand -base64 48
```

Compose already sets `GATEKEEP_DATA_DIR=/data` and mounts the `gatekeep-data` volume there, so files survive
`docker compose up -d --build`. Back that volume up along with the database: it holds every file and the logo.

- `GATEKEEP_SECRET` signs the upload and download links, which expire after a short time. Keep it secret and
  stable: changing it ends the links already issued, though not the files.
- Files are served by the app itself, so run a single instance, and set `NEXT_PUBLIC_APP_URL` (before the build)
  to the address people reach it at.
- Without Docker, set `GATEKEEP_DATA_DIR` to an absolute path the app can write instead.
- Serverless hosts such as Vercel have no disk to keep files on, and the app refuses to start with `local`
  there. Use `s3` or `supabase`.

## HTTPS / reverse proxy

Put the container behind a TLS-terminating reverse proxy and set `NEXT_PUBLIC_APP_URL` to the public HTTPS URL.
Example with [Caddy](https://caddyserver.com/):

```
files.example.com {
    reverse_proxy localhost:3000
}
```

The app sends HSTS and `secure` cookies in production, so serve it over HTTPS.

## Updating

```bash
git pull
docker compose up -d --build
```

Apply any new files in `supabase/migrations` to your database (`npx supabase db push`) **before** updating.
Coming from 1.x? Follow [Upgrading from 1.x to 2.0](DEPLOYMENT.md#upgrading-from-1x-to-20) first.
