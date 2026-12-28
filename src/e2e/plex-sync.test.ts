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
    const seeded = await seedEntry({ tmdbId, ...options });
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
    const same = await seedEntry({ tmdbId: 8010, title: 'Plex 200' });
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
    await updateSettings({ plexSyncedAt: ago(60) });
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
    const { plexShow: broken } = await connected(8015);
    view(broken, 1, 1);
    plex.state.failFor = '/library/metadata/100/allLeaves';
    const other = await seedEntry({ tmdbId: 8016 });
    const onPlex = plexShow('300', 8016);
    view(onPlex, 1, 1);
    plex.state.sections[2].push(onPlex);
    const before = (await getSettings()).plexSyncedAt;

    await syncPlex();
    expect(await position(other.entry.id)).toBe('S1E2 watching');
    expect((await getSettings()).plexSyncedAt).toEqual(before);
    expect(errorLog).toHaveBeenCalledTimes(1);
  });

  it('keeps the position and the sync time when TMDB cannot be reached', async () => {
    const { show, entry, plexShow: onPlex } = await connected(8017);
    await prisma.show.update({ where: { id: show.id }, data: { seasonsCheckedAt: null } });
    vi.spyOn(tmdb, 'getShowSeasons').mockRejectedValue(new Error('TMDB API error: 500'));
    view(onPlex, 1, 1);
    const before = (await getSettings()).plexSyncedAt;
    await syncPlex();
    expect(await position(entry.id)).toBe('S1E1 watching');
    expect((await getSettings()).plexSyncedAt).toEqual(before);
    expect((await getPlexStatus()).lastError?.message).toContain('TMDB API error: 500');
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
