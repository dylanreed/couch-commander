// ABOUTME: Tests for finding the next episode of a show from its season lengths.
// ABOUTME: Covers season ends, the end of a show, and the cached TMDB season data.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { prisma } from '../lib/db';
import * as tmdb from './tmdb';
import { clearDatabase, seedEntry } from '../e2e/fixtures';
import { compareEpisodes, resolvePosition, episodeAfter, getSeasonInfo } from './episodes';

describe('episodeAfter', () => {
  const counts = { 1: 7, 2: 13, 4: 10 };

  it('moves to the next episode inside a season', () => {
    expect(episodeAfter(counts, { season: 1, episode: 3 })).toEqual({ season: 1, episode: 4, atEnd: false });
  });

  it('moves from the last episode of a season to the first of the next', () => {
    expect(episodeAfter(counts, { season: 1, episode: 7 })).toEqual({ season: 2, episode: 1, atEnd: false });
  });

  it('steps over a season number that TMDB does not list', () => {
    expect(episodeAfter(counts, { season: 2, episode: 13 })).toEqual({ season: 4, episode: 1, atEnd: false });
  });

  it('reports the end after the last episode of the last season', () => {
    expect(episodeAfter(counts, { season: 4, episode: 10 })).toEqual({ season: 4, episode: 11, atEnd: true });
  });
});

describe('resolvePosition', () => {
  it('keeps a position that exists', () => {
    expect(resolvePosition({ 1: 5 }, { season: 1, episode: 5 })).toEqual({ season: 1, episode: 5, atEnd: false });
  });

  it('moves a waiting position on when the next season is listed', () => {
    expect(resolvePosition({ 1: 5 }, { season: 1, episode: 6 }).atEnd).toBe(true);
    expect(resolvePosition({ 1: 5, 2: 8 }, { season: 1, episode: 6 })).toEqual({ season: 2, episode: 1, atEnd: false });
  });

  it('uses episodes that are added to the season it waits in', () => {
    expect(resolvePosition({ 1: 8 }, { season: 1, episode: 6 })).toEqual({ season: 1, episode: 6, atEnd: false });
  });
});

describe('compareEpisodes', () => {
  it('orders by season first, then by episode', () => {
    expect(compareEpisodes({ season: 2, episode: 1 }, { season: 1, episode: 9 })).toBeGreaterThan(0);
    expect(compareEpisodes({ season: 1, episode: 2 }, { season: 1, episode: 9 })).toBeLessThan(0);
    expect(compareEpisodes({ season: 1, episode: 2 }, { season: 1, episode: 2 })).toBe(0);
  });
});

describe('getSeasonInfo', () => {
  beforeEach(clearDatabase);
  afterEach(() => vi.restoreAllMocks());

  const staleDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);

  it('uses stored season data without a TMDB request', async () => {
    const spy = vi.spyOn(tmdb, 'getShowSeasons');
    const { show } = await seedEntry({ tmdbId: 5001, counts: { 1: 3 } });
    expect(await getSeasonInfo(show)).toEqual({ counts: { 1: 3 }, ended: true });
    expect(spy).not.toHaveBeenCalled();
  });

  it('refreshes old data once, and stores the new season lengths and status', async () => {
    const spy = vi.spyOn(tmdb, 'getShowSeasons').mockResolvedValue({
      status: 'Ended', totalSeasons: 2, totalEpisodes: 9, seasonCounts: { 1: 3, 2: 6 },
    });
    const { show } = await seedEntry({ tmdbId: 5002, counts: { 1: 3 }, showStatus: 'Returning Series' });
    const stale = await prisma.show.update({ where: { id: show.id }, data: { seasonsCheckedAt: staleDate } });

    expect(await getSeasonInfo(stale)).toEqual({ counts: { 1: 3, 2: 6 }, ended: true });

    const saved = await prisma.show.findUniqueOrThrow({ where: { id: show.id } });
    expect(saved).toMatchObject({ status: 'Ended', totalSeasons: 2, totalEpisodes: 9 });
    await getSeasonInfo(saved);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('fails when the data is old and TMDB cannot be reached', async () => {
    vi.spyOn(tmdb, 'getShowSeasons').mockRejectedValue(new Error('down'));
    const { show } = await seedEntry({ tmdbId: 5003 });
    const stale = await prisma.show.update({ where: { id: show.id }, data: { seasonsCheckedAt: staleDate } });
    await expect(getSeasonInfo(stale)).rejects.toThrow('down');
  });

  it('fails when TMDB lists no regular season', async () => {
    vi.spyOn(tmdb, 'getShowSeasons').mockResolvedValue({
      status: 'Ended', totalSeasons: 0, totalEpisodes: 0, seasonCounts: {},
    });
    const { show } = await seedEntry({ tmdbId: 5004 });
    const unknown = await prisma.show.update({ where: { id: show.id }, data: { seasonCounts: null, seasonsCheckedAt: null } });
    await expect(getSeasonInfo(unknown)).rejects.toThrow('no season');
  });
});
