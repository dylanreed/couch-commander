# Couch Commander

TV schedule manager that sits alongside your *arr stack. Build a watchlist, assign shows to days, and get a daily lineup — no more staring at Netflix for 20 minutes deciding what to watch.

## What it is

Couch Commander gives you a personal TV concierge. Search for shows via TMDB, add them to a watchlist, assign them to viewing days, and the app generates a daily schedule from what's actually aired. Set time budgets per day so you know when you've hit your limit. Check in after watching and it advances your progress automatically, or connect Plex and skip the check-in. It runs as a Docker container on port 4242 — same neighborhood as Sonarr, Radarr, and the rest of your media stack.

## Screenshots

*Dashboard — Tonight's Lineup*
![Dashboard](docs/screenshots/dashboard.png)

*My Shows — Watchlist Management*
![Watchlist](docs/screenshots/watchlist.png)

*Weekly Schedule*
![Schedule](docs/screenshots/schedule.png)

*Settings*
![Settings](docs/screenshots/settings.png)

## Quick Start

Get a free TMDB API key at [themoviedb.org/settings/api](https://www.themoviedb.org/settings/api). Takes about two minutes.

Copy the example compose file:

```bash
cp docker-compose.example.yml docker-compose.yml
```

Edit `docker-compose.yml` and replace `your_key_here` with your TMDB API key, then:

```bash
docker compose up -d
```

Open [http://localhost:4242](http://localhost:4242).

Your database lives in `./couch-commander-data/` on the host — back that directory up.

## Configuration

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `TMDB_API_KEY` | Yes | — | TMDB API key for show data |
| `API_KEY` | No | — | Protect API endpoints (`X-Api-Key` header) |
| `PORT` | No | `4242` | Internal port |
| `DATABASE_URL` | No | `file:/data/couch-commander.db` | SQLite database path |
| `PLEX_URL` | No | — | Address of your Plex server, such as `http://plex.example:32400` |
| `PLEX_TOKEN` | No | — | Plex token of the server owner |
| `PLEX_SYNC_MINUTES` | No | `5` | Minutes between two Plex syncs |

## Adding to your *arr stack

Couch Commander fits naturally alongside Sonarr, Radarr, and Plex. It's a scheduling layer on top of whatever you're already watching, and it can read your progress from Plex. Same Docker network, same Nginx Proxy Manager setup, same Homepage dashboard.

**Homepage widget** support is available via `/api/v1/system/status` — no API key needed. Add it to your Homepage config like any other Servarr service.

## Plex

Set `PLEX_URL` and `PLEX_TOKEN` to connect a Plex server. The app only reads from Plex, never writes to it. Shows are matched by TMDB id, never by title.

- **Automatic progress.** Every few minutes, the app looks for episodes that the token's owner watched since the last sync and moves those shows to the next episode. Rewatching an earlier episode or a special changes nothing. The first sync only saves the time. Settings shows the last sync and the last error.
- **Catch-up.** Settings links to a page that lists the shows where Plex and your watchlist disagree. Tick the ones that should follow Plex and press Apply.
- **Play buttons.** Shows that are in Plex get a button that opens the episode in Plex, or the show when Plex doesn't have the episode.

Keep the token private: anyone who has it can control your Plex server. The app never logs it, stores it, or sends it to the browser.

## API

Endpoints under `/api/v1/` require the `X-Api-Key` header when `API_KEY` is set. System and health endpoints are unauthenticated so dashboard tools like Homepage can read them without configuration.

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| `GET` | `/ping` | No | Healthcheck — returns `{"status":"ok"}` |
| `GET` | `/api/v1/system/status` | No | App version, uptime, environment |
| `GET` | `/api/v1/health` | No | Component health (database, TMDB) |
| `GET` | `/api/v1/shows/search?q=...` | Yes | Search shows via TMDB |
| `POST` | `/api/v1/watchlist` | Yes | Add a show to the watchlist |

Example request with auth:

```bash
curl -H "X-Api-Key: your_secret_key" http://localhost:4242/api/v1/system/status
```

## Development

This project uses [Doppler](https://doppler.com) for secrets management. After cloning:

```bash
doppler setup --no-interactive
npm install
npm run db:push
npm test
npm run dev
```

The dev server runs on port 4242 by default. Doppler wraps `npm test` and `npm run dev` automatically — no `.env` file needed locally.

**Other useful commands:**

```bash
npm run css:build     # rebuild Tailwind CSS
npm run db:studio     # open Prisma Studio
npm run build         # compile TypeScript for production
```

## License

MIT
