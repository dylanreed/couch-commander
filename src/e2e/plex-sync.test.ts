// ABOUTME: End-to-end tests of the Plex sync against a local server that acts as Plex.
// ABOUTME: Covers automatic progress, failures, repeated runs, Play links and Settings.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import app from '../index';
import { prisma } from '../lib/db';
import * as tmdb from '../services/tmdb';
import { clearSchedule } from '../services/scheduler';
import { getSettings, updateSettings } from '../services/settings';
import { getPlexStatus, startPlexSync, stopPlexSync, syncPlex } from '../services/plexSync';
import { clearDatabase, scheduleEpisode, seedEntry, startOfDay } from './fixtures';
import { episodes, MACHINE_ID, PLEX_TOKEN, startPlexServer, type PlexTestShow } from './plexServer';

const MINUTE = 60 * 1000;
const ago = (minutes: number) => new Date(Date.now() - minutes * MINUTE);

function plexShow(ratingKey: string, tmdbId: number | null, counts: Record<number, number> = { 1: 3, 2: 4 }): PlexTestShow {
  return {
    ratingKey,
    title: `Plex ${ratingKey}`,
    guids: tmdbId === null ? ['tvdb://1'] : ['imdb://tt1', `tmdb://${tmdbId}`],
    episodes: Object.entries(counts).flatMap(([season, count]) => episodes(Number(season), count)),
  };
}

function view(show: PlexTestShow, season: number, episode: number, viewedAt = ago(1)) {
  const found = show.episodes.find((e) => e.season === season && e.episode === episode)!;
  found.viewCount = (found.viewCount ?? 0) + 1;
  found.viewedAt = viewedAt;
}

async function position(entryId: number) {
  const entry = await prisma.watchlistEntry.findUniqueOrThrow({ where: { id: entryId } });
  return `S${entry.currentSeason}E${entry.currentEpisode} ${entry.status}`;
}

async function syncedAt(entryId: number) {
  return (await prisma.watchlistEntry.findUniqueOrThrow({ where: { id: entryId } })).plexSyncedAt;
}

const leaves = (ratingKey: string) => `/library/metadata/${ratingKey}/allLeaves`;

describe('E2E: Plex sync', () => {
  let plex: Awaited<ReturnType<typeof startPlexServer>>;
  let errorLog: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    await stopPlexSync();
    await clearDatabase();
    await clearSchedule();
    plex = await startPlexServer();
    vi.stubEnv('PLEX_URL', `${plex.url}/`);
    vi.stubEnv('PLEX_TOKEN', PLEX_TOKEN);
    errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    await stopPlexSync();
    await plex.close();
    vi.restoreAllMocks();
    expect(plex.state.writes).toBe(0);
  });

  // A show that was synced an hour ago, so newer views count.
  async function connected(tmdbId: number, options: Partial<Parameters<typeof seedEntry>[0]> = {}) {
    await updateSettings({ plexSyncedAt: ago(60) });
    const seeded = await seedEntry({ tmdbId, plexSyncedAt: ago(60), ...options });
    const show = plexShow('100', tmdbId, options.counts);
    plex.state.sections[1].push(show);
    return { ...seeded, plexShow: show };
  }

  it('saves the time and changes nothing on the first connection', async () => {
    const { entry } = await seedEntry({ tmdbId: 8001 });
    const show = plexShow('100', 8001);
    view(show, 1, 2);
    plex.state.sections[1].push(show);

    await syncPlex();
    expect(await position(entry.id)).toBe('S1E1 watching');
    expect((await getSettings()).plexSyncedAt).not.toBeNull();
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('moves a show and shows the watched and the next episode', async () => {
    await updateSettings({ weekdayMinutes: 120, weekendMinutes: 120 });
    const { show, entry, plexShow: onPlex } = await connected(8002, { title: 'Synced Show' });
    for (let dayOfWeek = 0; dayOfWeek < 7; dayOfWeek++) {
      await prisma.showDayAssignment.create({ data: { watchlistEntryId: entry.id, dayOfWeek } });
    }
    expect((await request(app).get('/')).text).toContain('Season 1, Episode 1');

    view(onPlex, 1, 1, new Date());
    await syncPlex();
    expect(await position(entry.id)).toBe('S1E2 watching');

    const dashboard = await request(app).get('/');
    expect(dashboard.text).toContain('Season 1, Episode 1');
    expect(dashboard.text).toContain('data-status="watched"');
    const rows = await prisma.scheduledEpisode.findMany({
      where: { showId: show.id }, orderBy: { scheduleDay: { date: 'asc' } }, take: 2,
    });
    expect(rows.map((r) => `E${r.episode} ${r.status}`)).toEqual(['E1 watched', 'E2 pending']);
  });

  it('answers yesterday\'s check-in when Plex saw the episode', async () => {
    const { show, plexShow: onPlex } = await connected(8003);
    const row = await scheduleEpisode(startOfDay(-1), show.id, 1, 1);
    view(onPlex, 1, 1, new Date());
    await syncPlex();
    expect((await prisma.scheduledEpisode.findUniqueOrThrow({ where: { id: row.id } })).status).toBe('watched');
  });

  it('ends after the latest of two episodes watched at once', async () => {
    const { entry, plexShow: onPlex } = await connected(8004);
    view(onPlex, 1, 2, ago(2));
    view(onPlex, 1, 1, ago(1));
    await syncPlex();
    expect(await position(entry.id)).toBe('S1E3 watching');
  });

  it('goes to the next season at a season end', async () => {
    const { entry, plexShow: onPlex } = await connected(8005, { episode: 3 });
    view(onPlex, 1, 3);
    await syncPlex();
    expect(await position(entry.id)).toBe('S2E1 watching');
  });

  it('finishes an ended show after its last episode', async () => {
    const { entry, plexShow: onPlex } = await connected(8006, { season: 2, episode: 4 });
    view(onPlex, 2, 4);
    await syncPlex();
    expect(await position(entry.id)).toBe('S2E5 finished');
  });

  it('does not move back on a rewatch', async () => {
    const { entry, plexShow: onPlex } = await connected(8007, { season: 2, episode: 2 });
    view(onPlex, 1, 1, ago(500));
    view(onPlex, 1, 1);
    await syncPlex();
    expect(await position(entry.id)).toBe('S2E2 watching');
  });

  it('ignores specials and views from before the last sync', async () => {
    const { entry, plexShow: onPlex } = await connected(8008);
    onPlex.episodes.push({ season: 0, episode: 5, viewCount: 1, viewedAt: ago(1) });
    view(onPlex, 1, 1, ago(300));
    await syncPlex();
    expect(await position(entry.id)).toBe('S1E1 watching');
  });

  it('leaves dropped shows, and Plex shows without a TMDB id, alone', async () => {
    const { entry, plexShow: onPlex } = await connected(8009, { status: 'dropped' });
    view(onPlex, 1, 1);
    const same = await seedEntry({ tmdbId: 8010, title: 'Plex 200', plexSyncedAt: ago(60) });
    const noId = plexShow('200', null);
    view(noId, 1, 1);
    plex.state.sections[2].push(noId);

    await syncPlex();
    expect(await position(entry.id)).toBe('S1E1 dropped');
    expect(await position(same.entry.id)).toBe('S1E1 watching');
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('is harmless when it is repeated', async () => {
    const { entry, plexShow: onPlex } = await connected(8011);
    view(onPlex, 1, 1);
    await syncPlex();
    await prisma.watchlistEntry.update({ where: { id: entry.id }, data: { plexSyncedAt: ago(60) } });
    await syncPlex();
    expect(await position(entry.id)).toBe('S1E2 watching');
  });

  it('asks only for the show lists when nothing was watched or added', async () => {
    await connected(8012);
    await syncPlex();
    plex.state.requests.length = 0;
    await syncPlex();
    expect(plex.state.requests).toEqual([
      '/library/sections',
      '/library/sections/1/all?includeGuids=1',
      '/library/sections/2/all?includeGuids=1',
    ]);
  });

  it('never runs twice at the same time', async () => {
    await connected(8013);
    await Promise.all([syncPlex(), syncPlex()]);
    expect(plex.state.requests.filter((r) => r === '/library/sections')).toHaveLength(1);
  });

  it('repeats the work after Plex was down', async () => {
    const { entry, plexShow: onPlex } = await connected(8014);
    view(onPlex, 1, 1);
    const before = (await getSettings()).plexSyncedAt;
    plex.state.status = 503;
    await syncPlex();
    await syncPlex();
    expect(await position(entry.id)).toBe('S1E1 watching');
    expect((await getSettings()).plexSyncedAt).toEqual(before);
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect((await request(app).get('/settings')).text).toContain('Plex answered with HTTP 503');

    plex.state.status = 200;
    await syncPlex();
    expect(await position(entry.id)).toBe('S1E2 watching');
    expect((await getPlexStatus()).lastError).toBeNull();
  });

  it('reports a server that cannot be reached', async () => {
    vi.stubEnv('PLEX_URL', 'http://127.0.0.1:1');
    await syncPlex();
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect((await getPlexStatus()).lastError?.message).toContain('could not be reached');
  });

  it('reports a bad token and never shows it', async () => {
    vi.stubEnv('PLEX_TOKEN', 'wrong-private-token');
    await syncPlex();
    const settings = await request(app).get('/settings');
    expect(settings.text).toContain('Plex refused the token');
    expect(settings.text).not.toContain('wrong-private-token');
    expect(settings.text).not.toContain(plex.url);
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain('wrong-private-token');
    expect(JSON.stringify(await getSettings())).not.toContain('wrong-private-token');
  });

  it('still moves the other shows when one cannot be read', async () => {
    const { entry, plexShow: broken } = await connected(8015, { title: 'Broken Show' });
    view(broken, 1, 1);
    plex.state.failFor = '/library/metadata/100/allLeaves';
    const other = await seedEntry({ tmdbId: 8016, plexSyncedAt: ago(60) });
    const onPlex = plexShow('300', 8016);
    view(onPlex, 1, 1);
    plex.state.sections[2].push(onPlex);

    await syncPlex();
    expect(await position(other.entry.id)).toBe('S1E2 watching');
    expect(await syncedAt(entry.id)).toEqual(entry.plexSyncedAt);
    expect((await syncedAt(other.entry.id))! > entry.plexSyncedAt!).toBe(true);
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect((await getPlexStatus()).lastError?.message).toContain('Broken Show');

    // Only the failing show is read again
    plex.state.requests.length = 0;
    view(onPlex, 1, 1, ago(30));
    await syncPlex();
    expect(plex.state.requests.filter((r) => r.includes('allLeaves'))).toEqual(['/library/metadata/100/allLeaves']);

    plex.state.failFor = '';
    await syncPlex();
    expect(await position(entry.id)).toBe('S1E2 watching');
  });

  it('keeps the position and the sync time when TMDB cannot be reached', async () => {
    const { show, entry, plexShow: onPlex } = await connected(8017);
    await prisma.show.update({ where: { id: show.id }, data: { seasonsCheckedAt: null } });
    vi.spyOn(tmdb, 'getShowSeasons').mockRejectedValue(new Error('TMDB API error: 500'));
    view(onPlex, 1, 1);
    await syncPlex();
    expect(await position(entry.id)).toBe('S1E1 watching');
    expect(await syncedAt(entry.id)).toEqual(entry.plexSyncedAt);
    expect((await getPlexStatus()).lastError?.message).toContain('TMDB API error: 500');
  });

  describe('an episode in progress', () => {
    const start = (show: PlexTestShow, episode: number, viewedAt = ago(1)) =>
      Object.assign(show.episodes[episode - 1], { viewedAt, viewOffset: 60_000 });

    it('does not count, also when it was watched before', async () => {
      const { entry, plexShow: onPlex } = await connected(8030);
      onPlex.episodes[0].viewCount = 1;
      start(onPlex, 1);
      await syncPlex();
      expect(await position(entry.id)).toBe('S1E1 watching');
    });

    it.each([0, 1])('counts when it is finished later, even with the same time (%i views before)', async (viewCount) => {
      const { entry, plexShow: onPlex } = await connected(8031);
      onPlex.episodes[0].viewCount = viewCount;
      start(onPlex, 1, ago(30));
      await syncPlex();
      await syncPlex();
      expect(await position(entry.id)).toBe('S1E1 watching');

      onPlex.episodes[0].viewOffset = undefined;
      onPlex.episodes[0].viewCount = viewCount + 1;
      await syncPlex();
      expect(await position(entry.id)).toBe('S1E2 watching');
    });

    it('does not hold back the finished episode before it', async () => {
      const { entry, plexShow: onPlex } = await connected(8032);
      view(onPlex, 1, 1, ago(40));
      start(onPlex, 2);
      await syncPlex();
      expect(await position(entry.id)).toBe('S1E2 watching');
    });

    it('is not kept open when it lies before the position', async () => {
      const { entry, plexShow: onPlex } = await connected(8033, { season: 2 });
      start(onPlex, 1, ago(30));
      await syncPlex();
      expect((await syncedAt(entry.id))! > ago(5)).toBe(true);
    });
  });

  it('ignores a show with a viewing time that no episode has', async () => {
    const { entry, plexShow: onPlex } = await connected(8034);
    onPlex.viewedAt = ago(1);
    await syncPlex();
    expect(await position(entry.id)).toBe('S1E1 watching');
    expect(errorLog).not.toHaveBeenCalled();
  });

  describe('sync times', () => {
    it('saves the first connection even when an episode list fails', async () => {
      const { entry } = await seedEntry({ tmdbId: 8040 });
      const show = plexShow('100', 8040);
      view(show, 1, 1);
      plex.state.sections[1].push(show);
      plex.state.failFor = leaves('100');
      await syncPlex();
      expect((await getSettings()).plexSyncedAt).not.toBeNull();

      plex.state.failFor = '';
      await syncPlex();
      expect(await position(entry.id)).toBe('S1E1 watching');
    });

    it('does not use views from before a show was added to the watchlist', async () => {
      await updateSettings({ plexSyncedAt: ago(60) });
      const { entry } = await seedEntry({ tmdbId: 8041 });
      await prisma.watchlistEntry.update({ where: { id: entry.id }, data: { createdAt: ago(10) } });
      const show = plexShow('100', 8041);
      view(show, 1, 1, ago(20));
      plex.state.sections[1].push(show);
      await syncPlex();
      await syncPlex();
      expect(await position(entry.id)).toBe('S1E1 watching');
    });

    it('uses views from after a show was added, also after a failed first try', async () => {
      await updateSettings({ plexSyncedAt: ago(60) });
      const { entry } = await seedEntry({ tmdbId: 8042 });
      await prisma.watchlistEntry.update({ where: { id: entry.id }, data: { createdAt: ago(10) } });
      const show = plexShow('100', 8042);
      view(show, 1, 1, ago(5));
      plex.state.sections[1].push(show);
      plex.state.failFor = leaves('100');
      await syncPlex();
      plex.state.failFor = '';
      await syncPlex();
      expect(await position(entry.id)).toBe('S1E2 watching');
    });

    it('goes on from the last sync when entries have no time of their own yet', async () => {
      await updateSettings({ plexSyncedAt: ago(30) });
      const { entry } = await seedEntry({ tmdbId: 8043 });
      await prisma.watchlistEntry.update({ where: { id: entry.id }, data: { createdAt: ago(5000) } });
      const show = plexShow('100', 8043, { 1: 5 });
      view(show, 1, 4, ago(40));
      view(show, 1, 2, ago(20));
      plex.state.sections[1].push(show);
      await syncPlex();
      expect(await position(entry.id)).toBe('S1E3 watching');
    });

    it('finds a view that Plex stamped a minute before the last sync', async () => {
      const { entry, plexShow: onPlex } = await connected(8044);
      await syncPlex();
      view(onPlex, 1, 1, ago(1));
      await syncPlex();
      expect(await position(entry.id)).toBe('S1E2 watching');
    });

    it('does not undo a manual move back', async () => {
      const { entry, plexShow: onPlex } = await connected(8045, { counts: { 1: 5 } });
      view(onPlex, 1, 3, ago(1));
      await syncPlex();
      expect(await position(entry.id)).toBe('S1E4 watching');
      await request(app).put(`/api/watchlist/${entry.id}/episode`).send({ season: 1, episode: 2 });
      await syncPlex();
      expect(await position(entry.id)).toBe('S1E2 watching');
    });
  });

  it('does not undo a move back that is made while the sync runs', async () => {
    const { entry, plexShow: onPlex } = await connected(8046, { counts: { 1: 5 }, episode: 3 });
    view(onPlex, 1, 4);
    plex.state.beforeAnswer = async (path) => {
      if (path !== leaves('100')) return;
      await request(app).put(`/api/watchlist/${entry.id}/episode`).send({ season: 1, episode: 2 });
    };
    await syncPlex();
    expect(await position(entry.id)).toBe('S1E2 watching');
  });

  describe('a slow Plex', () => {
    beforeEach(() => {
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(150));
    });

    async function threeShows(first: number) {
      await updateSettings({ plexSyncedAt: ago(60) });
      const ids = [];
      for (const i of [0, 1, 2]) {
        const { entry } = await seedEntry({ tmdbId: first + i, title: `Show ${i}`, plexSyncedAt: ago(60) });
        const show = plexShow(`${100 * (i + 1)}`, first + i);
        view(show, 1, 1);
        plex.state.sections[1].push(show);
        ids.push(entry.id);
      }
      return ids;
    }

    it('goes on after one episode list that does not answer', async () => {
      const ids = await threeShows(8050);
      plex.state.hangFor = [leaves('100')];
      await syncPlex();
      expect(await Promise.all(ids.map(position))).toEqual(['S1E1 watching', 'S1E2 watching', 'S1E2 watching']);
      expect((await getPlexStatus()).lastError?.message).toBe('Show 0: Plex did not answer in time');
    });

    it('stops after two in a row, and starts with the other shows next time', async () => {
      const ids = await threeShows(8060);
      plex.state.hangFor = [leaves('100'), leaves('200')];
      const before = (await getSettings()).plexSyncedAt;
      await syncPlex();
      expect(plex.state.requests.filter((r) => r.includes('allLeaves'))).toHaveLength(2);
      expect((await getSettings()).plexSyncedAt).toEqual(before);
      await syncPlex();
      expect(await position(ids[2])).toBe('S1E2 watching');
    });

    it('gets to every show that works, however many do not', async () => {
      await updateSettings({ plexSyncedAt: ago(60) });
      const ids: number[] = [];
      for (let i = 0; i < 8; i++) {
        const { entry } = await seedEntry({ tmdbId: 8100 + i, title: `Show ${i}`, plexSyncedAt: ago(60) });
        const show = plexShow(`${100 + i}`, 8100 + i);
        view(show, 1, 1);
        plex.state.sections[1].push(show);
        ids.push(entry.id);
      }
      plex.state.hangFor = [0, 1, 2, 3, 4].map((i) => leaves(`${100 + i}`));
      for (let run = 0; run < 4; run++) await syncPlex();
      for (const id of ids.slice(5)) expect(await position(id)).toBe('S1E2 watching');

      // Healthy shows stay first, and a failed one that works again gets its turn
      plex.state.hangFor.pop();
      for (let run = 0; run < 3; run++) await syncPlex();
      expect(await position(ids[4])).toBe('S1E2 watching');
      plex.state.requests.length = 0;
      view(plex.state.sections[1][7], 1, 2);
      await syncPlex();
      expect(await position(ids[7])).toBe('S1E3 watching');
    });

    it('goes on when an answer comes between two that are missing', async () => {
      const ids = await threeShows(8065);
      plex.state.hangFor = [leaves('100'), leaves('300')];
      const extra = await seedEntry({ tmdbId: 8068, plexSyncedAt: ago(60) });
      const show = plexShow('400', 8068);
      view(show, 1, 1);
      plex.state.sections[2].push(show);
      await syncPlex();
      expect(await position(ids[1])).toBe('S1E2 watching');
      expect(await position(extra.entry.id)).toBe('S1E2 watching');
    });

    it('does not slow down the pages', async () => {
      await connected(8070);
      plex.state.hang = true;
      const run = syncPlex();
      for (const page of ['/', '/schedule', '/watchlist', '/settings']) {
        expect((await request(app).get(page)).status).toBe(200);
      }
      expect(await Promise.race([run.then(() => 'sync'), Promise.resolve('pages')])).toBe('pages');
      await run;
    });
  });

  it.each([
    ['has no MediaContainer', '/library/sections', {}],
    ['is null', '/library/sections', null],
    ['has no library with shows', '/library/sections', { MediaContainer: { Directory: [{ key: '9', type: 'movie' }] } }],
    ['is a show list without its shows', '/library/sections/1/all?includeGuids=1', { MediaContainer: { size: 1 } }],
    ['is a show list without a size', '/library/sections/1/all?includeGuids=1', { MediaContainer: { Metadata: [] } }],
    ['is a show list without MediaContainer', '/library/sections/1/all?includeGuids=1', {}],
  ])('fails when an answer %s', async (_name, path, body) => {
    const { entry } = await connected(8080);
    plex.state.rawAnswers[path] = body;
    const before = (await getSettings()).plexSyncedAt;
    await syncPlex();
    expect((await getSettings()).plexSyncedAt).toEqual(before);
    expect(await syncedAt(entry.id)).toEqual(entry.plexSyncedAt);
    expect(errorLog).toHaveBeenCalledTimes(1);
  });

  it('accepts a library section that is empty', async () => {
    const { entry, plexShow: onPlex } = await connected(8081);
    view(onPlex, 1, 1);
    plex.state.rawAnswers['/library/sections/2/all?includeGuids=1'] = { MediaContainer: { size: 0 } };
    await syncPlex();
    expect(await position(entry.id)).toBe('S1E2 watching');
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('keeps the position and names the show when TMDB does not list the episode', async () => {
    const seasons = vi.spyOn(tmdb, 'getShowSeasons').mockResolvedValue({
      status: 'Ended', totalSeasons: 2, totalEpisodes: 7, seasonCounts: { 1: 3, 2: 4 },
    });
    const { entry, plexShow: onPlex } = await connected(8090, { title: 'Other Numbers', season: 2, episode: 4 });
    onPlex.episodes.push({ season: 3, episode: 1, viewCount: 1, viewedAt: ago(1) });
    await syncPlex();
    expect(seasons).toHaveBeenCalledTimes(1);
    expect(await position(entry.id)).toBe('S2E4 watching');
    expect((await request(app).get('/settings')).text).toContain('Other Numbers: TMDB does not list S3E1');
  });

  it('starts by itself, and stops at once while Plex does not answer', async () => {
    await connected(8018);
    plex.state.hang = true;
    startPlexSync();
    await vi.waitFor(() => expect(plex.state.requests.length).toBe(1));
    const start = Date.now();
    await stopPlexSync();
    expect(Date.now() - start).toBeLessThan(1000);
    expect(errorLog).not.toHaveBeenCalled();
  });

  describe('Play button', () => {
    const link = (ratingKey: string) =>
      `https://app.plex.tv/desktop/#!/server/${MACHINE_ID}/details?key=%2Flibrary%2Fmetadata%2F${ratingKey}`;

    it('opens the episode on every page', async () => {
      const { entry } = await connected(8020, { episode: 2 });
      await prisma.showDayAssignment.create({
        data: { watchlistEntryId: entry.id, dayOfWeek: startOfDay().getDay() },
      });
      await syncPlex();
      for (const page of ['/', '/schedule', '/watchlist']) {
        const res = await request(app).get(page);
        expect(res.text, page).toContain(`href="${link('100102')}"`);
      }
    });

    it('opens the show when Plex does not have the episode', async () => {
      await connected(8021, { season: 2, episode: 1, counts: { 1: 3 }, status: 'queued' });
      await syncPlex();
      expect((await request(app).get('/watchlist')).text).toContain(`href="${link('100')}"`);
    });

    it('is absent for a show that is not in Plex', async () => {
      await updateSettings({ plexSyncedAt: ago(60) });
      await seedEntry({ tmdbId: 8022 });
      await syncPlex();
      expect((await request(app).get('/watchlist')).text).not.toContain('app.plex.tv');
    });
  });

  // Plex has all of The Great British Bake Off as one show. TMDB lists the
  // Channel 4 years on their own, with Plex season 8 as season 1.
  describe('The Great British Bake Off', () => {
    const BBC = 34549;
    const CHANNEL_4 = 87012;
    const counts = { 1: 10, 2: 10, 3: 10, 4: 10 };

    async function bakeOff(at: { season: number; episode: number }) {
      await updateSettings({ plexSyncedAt: ago(60) });
      const { entry } = await seedEntry({ tmdbId: CHANNEL_4, counts, plexSyncedAt: ago(60), status: 'queued', ...at });
      const show = plexShow('100', BBC, { 3: 14, 10: 17, 11: 17 });
      plex.state.sections[1].push(show);
      return { entry, show };
    }

    it('moves on when the matching Plex season is watched', async () => {
      const { entry, show } = await bakeOff({ season: 3, episode: 4 });
      view(show, 10, 4);
      await syncPlex();
      expect(await position(entry.id)).toBe('S3E5 queued');
    });

    it('ignores the BBC years and the extras that Plex adds after a season', async () => {
      const { entry, show } = await bakeOff({ season: 3, episode: 4 });
      view(show, 3, 5);
      view(show, 10, 12);
      await syncPlex();
      expect(await position(entry.id)).toBe('S3E4 queued');
    });

    it('plays the matching Plex episode', async () => {
      await bakeOff({ season: 3, episode: 4 });
      await syncPlex();
      expect((await request(app).get('/watchlist')).text).toContain('%2Flibrary%2Fmetadata%2F1001004"');
    });

    it('keeps the seasons apart when both shows are on the watchlist', async () => {
      const { entry, show } = await bakeOff({ season: 3, episode: 4 });
      const bbc = await seedEntry({ tmdbId: BBC, counts: { 1: 6, 2: 8, 3: 10 }, plexSyncedAt: ago(60), season: 3, episode: 4 });
      view(show, 3, 4);
      await syncPlex();
      expect(await position(entry.id)).toBe('S3E4 queued');
      expect(await position(bbc.entry.id)).toBe('S3E5 watching');
      const { text } = await request(app).get('/watchlist');
      expect(text).toContain('%2Flibrary%2Fmetadata%2F1001004"');
      expect(text).toContain('%2Flibrary%2Fmetadata%2F100305"');
    });
  });

  describe('Show selector of a rotation', () => {
    async function selector() {
      const group = await prisma.rotationGroup.create({ data: { name: 'Mix' } });
      const { text } = await request(app).get(`/rotations/${group.id}`);
      return text.match(/<select id="add-entry"[\s\S]*?<\/select>/)![0];
    }

    it('lists shows that are in Plex first', async () => {
      await seedEntry({ tmdbId: 8030, title: 'Absent Show' });
      await connected(8031, { title: 'Zebra Show' });
      await syncPlex();
      const [onPlex, notOnPlex] = (await selector()).split('<optgroup label="Not on Plex">');
      expect(onPlex).toContain('<optgroup label="On Plex">');
      expect(onPlex).toContain('Zebra Show');
      expect(onPlex).not.toContain('Absent Show');
      expect(notOnPlex).toContain('Absent Show');
      expect(notOnPlex).not.toContain('Zebra Show');
    });

    it('is one plain list when Plex is not connected', async () => {
      vi.stubEnv('PLEX_TOKEN', '');
      await seedEntry({ tmdbId: 8032, title: 'Any Show' });
      const html = await selector();
      expect(html).toContain('Any Show');
      expect(html).not.toMatch(/optgroup|plex/i);
    });
  });

  it('shows only a short line in Settings without the Plex settings', async () => {
    vi.stubEnv('PLEX_TOKEN', '');
    await seedEntry({ tmdbId: 8023 });
    await syncPlex();
    startPlexSync();
    expect(plex.state.requests).toEqual([]);
    const settings = await request(app).get('/settings');
    expect(settings.text).toContain('Plex: not connected');
    expect(settings.text).not.toContain('/plex/catch-up');
    for (const page of ['/', '/schedule', '/watchlist']) {
      expect((await request(app).get(page)).text).not.toMatch(/plex/i);
    }
    expect((await request(app).get('/plex/catch-up')).status).toBe(404);
  });
});
