// ABOUTME: End-to-end tests of the Plex catch-up page against a local Plex-like server.
// ABOUTME: Covers the list of differences, applying ticked rows, and rows that changed.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import app from '../index';
import { prisma } from '../lib/db';
import { stopPlexSync } from '../services/plexSync';
import { clearDatabase, seedEntry } from './fixtures';
import { episodes, PLEX_TOKEN, startPlexServer, type PlexTestEpisode } from './plexServer';

const watched = (list: PlexTestEpisode[]) =>
  list.map((e) => ({ ...e, viewCount: 1, viewedAt: new Date('2020-01-01') }));

async function position(entryId: number) {
  const entry = await prisma.watchlistEntry.findUniqueOrThrow({ where: { id: entryId } });
  return `S${entry.currentSeason}E${entry.currentEpisode} ${entry.status}`;
}

const rowValues = (html: string) => [...html.matchAll(/name="rows" value="([^"]+)"/g)].map((m) => m[1]);

describe('E2E: Plex catch-up', () => {
  let plex: Awaited<ReturnType<typeof startPlexServer>>;

  beforeEach(async () => {
    await stopPlexSync();
    await clearDatabase();
    plex = await startPlexServer();
    vi.stubEnv('PLEX_URL', plex.url);
    vi.stubEnv('PLEX_TOKEN', PLEX_TOKEN);
  });

  afterEach(async () => {
    await plex.close();
    vi.restoreAllMocks();
    expect(plex.state.writes).toBe(0);
  });

  function addToPlex(ratingKey: string, tmdbId: number, list: PlexTestEpisode[]) {
    plex.state.sections[1].push({ ratingKey, title: 'x', guids: [`tmdb://${tmdbId}`], episodes: list });
  }

  it('lists the shows that differ, and changes nothing', async () => {
    const behind = await seedEntry({ tmdbId: 9001, title: '<i>Behind</i> & Co' });
    addToPlex('1', 9001, [...watched(episodes(1, 3)), ...episodes(2, 4), ...watched([{ season: 0, episode: 9 }])]);
    await seedEntry({ tmdbId: 9002, title: 'Same Place', episode: 2 });
    addToPlex('2', 9002, [...watched(episodes(1, 1)), { season: 1, episode: 2 }]);
    await seedEntry({ tmdbId: 9003, title: 'Unwatched' });
    addToPlex('3', 9003, episodes(1, 3));
    await seedEntry({ tmdbId: 9004, title: 'Dropped Show', status: 'dropped' });
    addToPlex('4', 9004, watched(episodes(1, 3)));
    const all = await seedEntry({ tmdbId: 9005, title: 'Seen It All' });
    addToPlex('5', 9005, watched([...episodes(1, 3), ...episodes(2, 4)]));

    await seedEntry({ tmdbId: 9006, title: 'Only The Finale', counts: { 1: 3 } });
    addToPlex('6', 9006, [{ season: 1, episode: 1 }, ...watched([{ season: 1, episode: 3 }])]);

    const page = await request(app).get('/plex/catch-up');
    expect(page.status).toBe(200);
    expect(page.text).toContain('Last episode watched');
    expect(page.text).toContain('&lt;i&gt;Behind&lt;/i&gt; &amp; Co');
    expect(page.text).not.toContain('<i>Behind');
    expect(page.text).toContain('S2E1');
    expect(page.text).toContain('3 of 7 watched');
    expect(page.text).toContain('All watched');
    expect(page.text).not.toContain('Same Place');
    expect(page.text).not.toContain('Unwatched');
    expect(page.text).not.toContain('Dropped Show');
    expect(rowValues(page.text)).toHaveLength(3);
    expect(page.text).not.toMatch(/name="rows"[^>]*checked/);
    expect(page.text).not.toContain(PLEX_TOKEN);
    expect(await position(behind.entry.id)).toBe('S1E1 watching');
    expect(await position(all.entry.id)).toBe('S1E1 watching');
  });

  it('applies the ticked rows only', async () => {
    const a = await seedEntry({ tmdbId: 9010, title: 'A' });
    addToPlex('1', 9010, watched(episodes(1, 2)));
    const b = await seedEntry({ tmdbId: 9011, title: 'B' });
    addToPlex('2', 9011, watched(episodes(1, 2)));
    const done = await seedEntry({ tmdbId: 9012, title: 'C', season: 2, episode: 2 });
    addToPlex('3', 9012, watched([...episodes(1, 3), ...episodes(2, 4)]));

    const page = await request(app).get('/plex/catch-up');
    const rows = rowValues(page.text).filter((v) => !v.startsWith(`${b.entry.id}-`));
    const res = await request(app).post('/plex/catch-up').type('form').send({ rows });
    expect(res.status).toBe(200);
    expect(res.text).toContain('Updated: A, C');
    expect(await position(a.entry.id)).toBe('S1E3 watching');
    expect(await position(b.entry.id)).toBe('S1E1 watching');
    expect(await position(done.entry.id)).toBe('S2E5 finished');
    expect(rowValues(res.text)).toHaveLength(1);
  });

  it('can move a show back to what Plex says', async () => {
    const { entry } = await seedEntry({ tmdbId: 9013, season: 2, episode: 3 });
    addToPlex('1', 9013, watched(episodes(1, 1)));
    const [row] = rowValues((await request(app).get('/plex/catch-up')).text);
    await request(app).post('/plex/catch-up').type('form').send({ rows: row });
    expect(await position(entry.id)).toBe('S1E2 watching');
  });

  it('skips a show that changed after the page was loaded, and says so', async () => {
    const { entry } = await seedEntry({ tmdbId: 9014, title: 'Changed Show' });
    addToPlex('1', 9014, watched(episodes(1, 2)));
    const [row] = rowValues((await request(app).get('/plex/catch-up')).text);
    await prisma.watchlistEntry.update({ where: { id: entry.id }, data: { currentEpisode: 2 } });

    const res = await request(app).post('/plex/catch-up').type('form').send({ rows: row });
    expect(res.text).toContain('Skipped, because they changed after the page was loaded: Changed Show');
    expect(await position(entry.id)).toBe('S1E2 watching');
  });

  it('refuses a malformed row and accepts an empty choice', async () => {
    expect((await request(app).post('/plex/catch-up').type('form').send({ rows: '1; DROP' })).status).toBe(400);
    expect((await request(app).post('/plex/catch-up').type('form').send({})).status).toBe(200);
  });

  it('shows a message when Plex is down', async () => {
    plex.state.status = 500;
    const page = await request(app).get('/plex/catch-up');
    expect(page.status).toBe(200);
    expect(page.text).toContain('Plex answered with HTTP 500');
  });
});
