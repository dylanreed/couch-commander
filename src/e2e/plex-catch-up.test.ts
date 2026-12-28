// ABOUTME: End-to-end tests of the Plex catch-up page against a local Plex-like server.
// ABOUTME: Covers the list of differences, applying ticked rows, and rows that changed.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import app from '../index';
import { prisma } from '../lib/db';
import * as tmdb from '../services/tmdb';
import { stopPlexSync, syncPlex } from '../services/plexSync';
import { updateSettings } from '../services/settings';
import { clearDatabase, seedEntry } from './fixtures';
import { episodes, PLEX_TOKEN, startPlexServer, type PlexTestEpisode } from './plexServer';

const watched = (list: PlexTestEpisode[]) =>
  list.map((e) => ({ ...e, viewCount: 1, viewedAt: new Date('2020-01-01') }));

async function position(entryId: number) {
  const entry = await prisma.watchlistEntry.findUniqueOrThrow({ where: { id: entryId } });
  return `S${entry.currentSeason}E${entry.currentEpisode} ${entry.status}`;
}

const rowValues = (html: string) => [...html.matchAll(/name="rows" value="([^"]+)"/g)].map((m) => m[1]);

const loadedAt = (html: string) => html.match(/name="loadedAt" value="(\d+)"/)![1];

function apply(rows: string | string[], pageLoadedAt: string | number = Date.now()) {
  return request(app).post('/plex/catch-up').type('form').send({ rows, loadedAt: String(pageLoadedAt) });
}

async function syncedAt(entryId: number) {
  return (await prisma.watchlistEntry.findUniqueOrThrow({ where: { id: entryId } })).plexSyncedAt;
}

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

  it('compares The Great British Bake Off by its Channel 4 seasons', async () => {
    const { entry } = await seedEntry({ tmdbId: 87012, title: 'Bake Off', counts: { 1: 10, 2: 10, 3: 10 }, episode: 2 });
    addToPlex('1', 34549, [...watched(episodes(3, 14)), ...watched(episodes(10, 3)), ...episodes(11, 10)]);
    const page = await request(app).get('/plex/catch-up');
    expect(rowValues(page.text)).toHaveLength(1);
    await apply(rowValues(page.text), loadedAt(page.text));
    expect(await position(entry.id)).toBe('S3E4 watching');
  });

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
    const res = await apply(rows);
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
    await apply(row);
    expect(await position(entry.id)).toBe('S1E2 watching');
  });

  it('skips a show that changed after the page was loaded, and says so', async () => {
    const { entry } = await seedEntry({ tmdbId: 9014, title: 'Changed Show' });
    addToPlex('1', 9014, watched(episodes(1, 2)));
    const [row] = rowValues((await request(app).get('/plex/catch-up')).text);
    await prisma.watchlistEntry.update({ where: { id: entry.id }, data: { currentEpisode: 2 } });

    const res = await apply(row);
    expect(res.text).toContain('Skipped, because they changed after the page was loaded: Changed Show');
    expect(await position(entry.id)).toBe('S1E2 watching');
  });

  it('is not undone by the next sync', async () => {
    await updateSettings({ plexSyncedAt: new Date('2019-01-01') });
    const { entry } = await seedEntry({ tmdbId: 9015, season: 1, episode: 3, plexSyncedAt: new Date('2019-01-01') });
    addToPlex('1', 9015, [...watched(episodes(1, 1)), ...episodes(1, 3).slice(1)]);
    const [row] = rowValues((await request(app).get('/plex/catch-up')).text);
    await apply(row);
    expect(await position(entry.id)).toBe('S1E2 watching');
    const saved = await prisma.watchlistEntry.findUniqueOrThrow({ where: { id: entry.id } });
    expect(Date.now() - saved.plexSyncedAt!.getTime()).toBeLessThan(60_000);
    await syncPlex();
    expect(await position(entry.id)).toBe('S1E2 watching');
  });

  it('names a show that cannot be compared, and lists the others', async () => {
    vi.spyOn(tmdb, 'getShowSeasons').mockResolvedValue({
      status: 'Ended', totalSeasons: 2, totalEpisodes: 7, seasonCounts: { 1: 3, 2: 4 },
    });
    await seedEntry({ tmdbId: 9016, title: 'Other Numbers' });
    addToPlex('1', 9016, watched([{ season: 7, episode: 1 }]));
    await seedEntry({ tmdbId: 9017, title: 'Unreadable' });
    addToPlex('2', 9017, watched(episodes(1, 1)));
    plex.state.failFor = '/library/metadata/2/allLeaves';
    await seedEntry({ tmdbId: 9018, title: 'Fine' });
    addToPlex('3', 9018, watched(episodes(1, 1)));

    const page = await request(app).get('/plex/catch-up');
    expect(rowValues(page.text)).toHaveLength(1);
    expect(page.text).toMatch(/Could not compare: Other Numbers \(TMDB does not list S7E1\), Unreadable \(Plex answered with HTTP 404\)/);
  });

  it('still counts an episode that was finished between loading the page and Apply', async () => {
    await updateSettings({ plexSyncedAt: new Date('2020-02-01') });
    const { entry } = await seedEntry({ tmdbId: 9020, plexSyncedAt: new Date('2020-02-01') });
    addToPlex('1', 9020, [...watched(episodes(1, 1)), ...episodes(1, 3).slice(1)]);
    const page = await request(app).get('/plex/catch-up');
    const pageLoadedAt = Number(loadedAt(page.text));
    expect(Math.abs(Date.now() - pageLoadedAt)).toBeLessThan(5000);

    // The page has been open for ten minutes; episode 2 was finished five minutes ago
    Object.assign(plex.state.sections[1][0].episodes[1], { viewCount: 1, viewedAt: new Date(Date.now() - 5 * 60_000) });
    await apply(rowValues(page.text), pageLoadedAt - 10 * 60_000);
    expect(await position(entry.id)).toBe('S1E2 watching');
    await syncPlex();
    expect(await position(entry.id)).toBe('S1E3 watching');
  });

  it('never moves the sync time of a show back', async () => {
    const newer = new Date(Date.now() - 60_000);
    const { entry } = await seedEntry({ tmdbId: 9021, plexSyncedAt: newer });
    addToPlex('1', 9021, watched(episodes(1, 1)));
    await apply(rowValues((await request(app).get('/plex/catch-up')).text), newer.getTime() - 60_000);
    expect(await position(entry.id)).toBe('S1E2 watching');
    expect(await syncedAt(entry.id)).toEqual(newer);
  });

  it.each(['', 'yesterday', '-5', '1e3', '99999999999999999999', String(Date.now() + 86_400_000)])(
    'refuses the page time "%s"',
    async (time) => {
      const { entry } = await seedEntry({ tmdbId: 9022 });
      addToPlex('1', 9022, watched(episodes(1, 1)));
      const rows = rowValues((await request(app).get('/plex/catch-up')).text);
      expect((await apply(rows, time)).status).toBe(400);
      expect(await position(entry.id)).toBe('S1E1 watching');
    }
  );

  describe('with a show that does not answer', () => {
    function limitOnly(limitMs: number) {
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => timeout(ms === limitMs ? 100 : 5000));
    }

    beforeEach(async () => {
      await seedEntry({ tmdbId: 9030, title: 'Slow Show' });
      addToPlex('1', 9030, watched(episodes(1, 1)));
      await seedEntry({ tmdbId: 9031, title: 'Quick Show' });
      addToPlex('2', 9031, watched(episodes(1, 1)));
      plex.state.hangFor = ['/library/metadata/1/allLeaves'];
    });

    it('names it and lists the others', async () => {
      limitOnly(30_000);
      const page = await request(app).get('/plex/catch-up');
      expect(rowValues(page.text)).toHaveLength(1);
      expect(page.text).toContain('Could not compare: Slow Show (Plex did not answer in time)');
    });

    it('gives up when the time for the whole page has run out', async () => {
      limitOnly(90_000);
      const page = await request(app).get('/plex/catch-up');
      expect(rowValues(page.text)).toHaveLength(0);
      expect(page.text).toContain('try again in a minute');
    });
  });

  it('says that Plex is slow when it does not answer in time', async () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(100));
    plex.state.hang = true;
    const page = await request(app).get('/plex/catch-up');
    expect(page.status).toBe(200);
    expect(page.text).toContain('Plex did not answer in time');
    expect(page.text).toContain('try again in a minute');
  });

  it('refuses a malformed row and accepts an empty choice', async () => {
    expect((await apply('1; DROP')).status).toBe(400);
    expect((await apply([])).status).toBe(200);
  });

  it('shows a message when Plex is down', async () => {
    plex.state.status = 500;
    const page = await request(app).get('/plex/catch-up');
    expect(page.status).toBe(200);
    expect(page.text).toContain('Plex answered with HTTP 500');
  });
});
