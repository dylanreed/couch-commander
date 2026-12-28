// ABOUTME: End-to-end tests of adding shows from the Plex library to the watchlist.
// ABOUTME: Covers the list of shows, the starting episode, and shows that cannot be added.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import app from '../index';
import { prisma } from '../lib/db';
import * as tmdb from '../services/tmdb';
import { stopPlexSync } from '../services/plexSync';
import { clearDatabase, seedEntry } from './fixtures';
import { episodes, PLEX_TOKEN, startPlexServer, type PlexTestEpisode } from './plexServer';

const watched = (list: PlexTestEpisode[]) =>
  list.map((e) => ({ ...e, viewCount: 1, viewedAt: new Date('2020-01-01') }));

const offered = (html: string) => [...html.matchAll(/name="shows" value="(\d+)"/g)].map((m) => Number(m[1]));

const add = (shows: (number | string)[]) => request(app).post('/plex/add').type('form').send({ shows });

async function position(tmdbId: number) {
  const entry = await prisma.watchlistEntry.findFirst({ where: { show: { tmdbId } } });
  return entry && `S${entry.currentSeason}E${entry.currentEpisode} ${entry.status}`;
}

describe('E2E: add shows from Plex', () => {
  let plex: Awaited<ReturnType<typeof startPlexServer>>;
  let showStatus: string;

  beforeEach(async () => {
    await stopPlexSync();
    await clearDatabase();
    plex = await startPlexServer();
    vi.stubEnv('PLEX_URL', plex.url);
    vi.stubEnv('PLEX_TOKEN', PLEX_TOKEN);
    showStatus = 'Ended';
    vi.spyOn(tmdb, 'getShowDetails').mockImplementation(async (id) => ({
      id, name: `Show ${id}`, overview: '', posterPath: null, genres: ['Drama'], totalSeasons: 2,
      totalEpisodes: 7, episodeRuntime: 42, status: showStatus, firstAirDate: '2020-01-01',
    }));
    vi.spyOn(tmdb, 'getShowSeasons').mockImplementation(async () => ({
      status: showStatus, totalSeasons: 2, totalEpisodes: 7, seasonCounts: { 1: 3, 2: 4 },
    }));
  });

  afterEach(async () => {
    await plex.close();
    vi.restoreAllMocks();
    expect(plex.state.writes).toBe(0);
  });

  function addToPlex(ratingKey: string, tmdbId: number | null, title: string, list = episodes(1, 3), section = 1) {
    plex.state.sections[section].push({
      ratingKey, title, guids: tmdbId === null ? [] : [`tmdb://${tmdbId}`], episodes: list,
    });
  }

  it('lists each Plex show that is not on the watchlist, by title', async () => {
    await seedEntry({ tmdbId: 9101 });
    await seedEntry({ tmdbId: 9102, status: 'dropped' });
    addToPlex('1', 9101, 'Already Here');
    addToPlex('2', 9102, 'Dropped Before');
    addToPlex('3', 9103, 'The Zebra <b>Show</b>', [...watched(episodes(1, 1)), { season: 1, episode: 2 }]);
    addToPlex('4', 9104, 'Aardvark');
    addToPlex('5', 9104, 'Aardvark', episodes(1, 3), 2);
    addToPlex('6', null, 'No Match');
    const { status, text } = await request(app).get('/plex/add');
    expect(status).toBe(200);
    expect(offered(text)).toEqual([9104, 9103]);
    expect(text).toContain('The Zebra &lt;b&gt;Show&lt;/b&gt;');
    expect(text).toContain('1 of 2 watched');
    expect(await prisma.watchlistEntry.count()).toBe(2);
  });

  it('offers The Great British Bake Off once, and not when a part of it is on the watchlist', async () => {
    addToPlex('1', 34549, 'The Great British Baking Show');
    expect(offered((await request(app).get('/plex/add')).text)).toEqual([34549]);
    await seedEntry({ tmdbId: 87012 });
    expect(offered((await request(app).get('/plex/add')).text)).toEqual([]);
  });

  it('adds the ticked shows to the queue at the next unwatched episode', async () => {
    addToPlex('1', 9111, 'New To Us');
    addToPlex('2', 9112, 'Halfway', [...watched(episodes(1, 3)), ...episodes(2, 4)]);
    addToPlex('3', 9113, 'Not Ticked');
    const { status, text } = await add([9111, 9112]);
    expect(status).toBe(200);
    expect(text).toContain('Added: Show 9111, Show 9112');
    expect(offered(text)).toEqual([9113]);
    expect(await position(9111)).toBe('S1E1 queued');
    expect(await position(9112)).toBe('S2E1 queued');
    expect(await position(9113)).toBeNull();
  });

  it('starts a show that was watched to its end from the beginning', async () => {
    addToPlex('1', 9114, 'Watch Again', watched([...episodes(1, 3), ...episodes(2, 4)]));
    await add([9114]);
    expect(await position(9114)).toBe('S1E1 queued');
  });

  it('waits for the next episode of a running show that is all watched', async () => {
    showStatus = 'Returning Series';
    addToPlex('1', 9115, 'Still Running', watched([...episodes(1, 3), ...episodes(2, 4)]));
    await add([9115]);
    expect(await position(9115)).toBe('S2E5 queued');
  });

  it('adds a show with other episode numbers from the beginning, and says so', async () => {
    addToPlex('1', 9116, 'Other Numbers', watched([{ season: 7, episode: 1 }]));
    const { text } = await add([9116]);
    expect(text).toContain('Added from the first episode, because the place in Plex could not be matched: Show 9116');
    expect(await position(9116)).toBe('S1E1 queued');
  });

  it('names a show that TMDB cannot find, and adds the others', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const details = vi.mocked(tmdb.getShowDetails).getMockImplementation()!;
    vi.mocked(tmdb.getShowDetails).mockImplementation(async (id) => {
      if (id === 9117) throw new Error('TMDB is down');
      return details(id);
    });
    addToPlex('1', 9117, 'Unlucky');
    addToPlex('2', 9118, 'Lucky');
    const { text } = await add([9117, 9118]);
    expect(text).toContain('Not added, because of an error: Unlucky');
    expect(errorLog).toHaveBeenCalledWith('Could not add "Unlucky" from Plex: TMDB is down');
    expect(await position(9117)).toBeNull();
    expect(await position(9118)).toBe('S1E1 queued');
  });

  it('adds many shows at once', async () => {
    const ids = Array.from({ length: 120 }, (_, i) => 9200 + i);
    ids.forEach((id) => addToPlex(`k${id}`, id, `Many ${id}`));
    expect((await add(ids)).status).toBe(200);
    expect(await prisma.watchlistEntry.count()).toBe(120);
  });

  it('changes nothing for shows that are already here, not in Plex, or not valid', async () => {
    await seedEntry({ tmdbId: 9121, episode: 2 });
    addToPlex('1', 9121, 'Already Here');
    const { status, text } = await add([9121, 9999]);
    expect(status).toBe(200);
    expect(text).toContain('Nothing was added.');
    expect((await add([])).text).toContain('Nothing was added.');
    expect((await add(['1; DROP'])).status).toBe(400);
    expect(await prisma.watchlistEntry.count()).toBe(1);
    expect(await position(9121)).toBe('S1E2 watching');
  });

  it('shows a message when Plex is down', async () => {
    plex.state.status = 500;
    const page = await request(app).get('/plex/add');
    expect(page.status).toBe(200);
    expect(page.text).toContain('Plex answered with HTTP 500');
    expect((await add([9111])).text).toContain('Plex answered with HTTP 500');
    expect(await prisma.watchlistEntry.count()).toBe(0);
  });

  it('is linked from Settings and My Shows only when Plex is connected', async () => {
    for (const page of ['/settings', '/watchlist']) {
      expect((await request(app).get(page)).text, page).toContain('href="/plex/add"');
    }
    vi.stubEnv('PLEX_TOKEN', '');
    for (const page of ['/settings', '/watchlist']) {
      expect((await request(app).get(page)).text, page).not.toContain('/plex/add');
    }
    expect((await request(app).get('/plex/add')).status).toBe(404);
  });
});
