// ABOUTME: Tests for how the scheduler plans across season ends and keeps watched episodes.
// ABOUTME: Covers direct, unpinned, round-robin and rotation placement.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { prisma } from '../lib/db';
import * as tmdb from './tmdb';
import { generateSchedule, refreshSchedule, shouldRegenerate } from './scheduler';
import { updateSettings } from './settings';
import { clearDatabase, seedEntry, scheduleEpisode, startOfDay } from '../e2e/fixtures';

async function planned(): Promise<string[]> {
  const days = await prisma.scheduleDay.findMany({
    include: { episodes: { include: { show: true }, orderBy: { order: 'asc' } } },
    orderBy: { date: 'asc' },
  });
  return days.flatMap((day) => day.episodes.map((e) => `${e.show.title} S${e.season}E${e.episode} ${e.status}`));
}

async function pinToAllDays(entryId: number) {
  for (let dayOfWeek = 0; dayOfWeek < 7; dayOfWeek++) {
    await prisma.showDayAssignment.create({ data: { watchlistEntryId: entryId, dayOfWeek } });
  }
}

async function makeRotation(...entryIds: number[]) {
  const group = await prisma.rotationGroup.create({ data: { name: 'Every day' } });
  for (const [order, watchlistEntryId] of entryIds.entries()) {
    await prisma.rotationMember.create({ data: { rotationGroupId: group.id, watchlistEntryId, order } });
  }
  for (let dayOfWeek = 0; dayOfWeek < 7; dayOfWeek++) {
    await prisma.rotationDayAssignment.create({ data: { rotationGroupId: group.id, dayOfWeek } });
  }
  return group;
}

describe('Scheduler progress', () => {
  beforeEach(async () => {
    await clearDatabase();
    await updateSettings({ weekdayMinutes: 60, weekendMinutes: 60 });
  });
  afterEach(() => vi.restoreAllMocks());

  it('plans across a season end and stops after the last episode', async () => {
    const { entry } = await seedEntry({ tmdbId: 7001, title: 'A', counts: { 1: 2, 2: 2 }, episode: 2 });
    await pinToAllDays(entry.id);
    await generateSchedule(startOfDay(), 5);
    expect(await planned()).toEqual(['A S1E2 pending', 'A S2E1 pending', 'A S2E2 pending']);
  });

  it('plans across a season end in round-robin mode', async () => {
    await updateSettings({ schedulingMode: 'roundrobin', weekdayMinutes: 120, weekendMinutes: 120 });
    const { entry } = await seedEntry({ tmdbId: 7002, title: 'A', counts: { 1: 2, 2: 1 }, episode: 2 });
    await pinToAllDays(entry.id);
    await generateSchedule(startOfDay(), 1);
    expect(await planned()).toEqual(['A S1E2 pending', 'A S2E1 pending']);
  });

  it('plans a late season whose episode number is below the count of the whole series', async () => {
    await seedEntry({ tmdbId: 7003, title: 'Unpinned', counts: { 1: 2, 2: 2 }, season: 2, episode: 3 });
    await generateSchedule(startOfDay(), 7);
    expect(await planned()).toEqual([]);
  });

  it('plans only the current episode when TMDB cannot be reached', async () => {
    vi.spyOn(tmdb, 'getShowSeasons').mockRejectedValue(new Error('TMDB down'));
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { show, entry } = await seedEntry({ tmdbId: 7004, title: 'A' });
    await prisma.show.update({ where: { id: show.id }, data: { seasonsCheckedAt: null } });
    await pinToAllDays(entry.id);
    await generateSchedule(startOfDay(), 4);
    expect(await planned()).toEqual(['A S1E1 pending']);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('keeps what was watched today, and plans that show again from tomorrow', async () => {
    const { show, entry } = await seedEntry({ tmdbId: 7005, title: 'A', episode: 2, counts: { 1: 10 } });
    await pinToAllDays(entry.id);
    await scheduleEpisode(startOfDay(), show.id, 1, 1, { status: 'watched' });
    await scheduleEpisode(startOfDay(1), show.id, 1, 2);

    await refreshSchedule();
    expect(await planned()).toEqual(['A S1E1 watched']);
    expect(shouldRegenerate(1)).toBe(true);

    await generateSchedule(startOfDay(), 2);
    expect(await planned()).toEqual(['A S1E1 watched', 'A S1E2 pending']);
  });

  it('counts a watched episode against the minutes of today', async () => {
    const watched = await seedEntry({ tmdbId: 7006, title: 'A', episode: 2 });
    const other = await seedEntry({ tmdbId: 7007, title: 'Long', runtime: 45 });
    await pinToAllDays(other.entry.id);
    await scheduleEpisode(startOfDay(), watched.show.id, 1, 1, { status: 'watched' });
    await prisma.watchlistEntry.update({ where: { id: watched.entry.id }, data: { status: 'queued' } });
    await generateSchedule(startOfDay(), 1);
    expect(await planned()).toEqual(['A S1E1 watched']);
  });

  it('leaves earlier days alone when it refreshes', async () => {
    const { show } = await seedEntry({ tmdbId: 7008, title: 'A' });
    await scheduleEpisode(startOfDay(-1), show.id, 1, 1);
    await refreshSchedule();
    expect(await planned()).toEqual(['A S1E1 pending']);
  });

  describe('rotations', () => {
    it('plans the last episode again after a refresh, and does not finish the member early', async () => {
      const a = await seedEntry({ tmdbId: 7010, title: 'A', counts: { 1: 1 } });
      const b = await seedEntry({ tmdbId: 7011, title: 'B', counts: { 1: 9 } });
      await makeRotation(a.entry.id, b.entry.id);
      const expected = ['A S1E1 pending', 'B S1E1 pending', 'B S1E2 pending', 'B S1E3 pending'];
      await generateSchedule(startOfDay(), 4);
      expect(await planned()).toEqual(expected);
      await refreshSchedule();
      await generateSchedule(startOfDay(), 4);
      expect(await planned()).toEqual(expected);
    });

    it('gives the slot to another member while a returning show waits', async () => {
      const a = await seedEntry({ tmdbId: 7012, title: 'A', counts: { 1: 2 }, episode: 3, showStatus: 'Returning Series' });
      const b = await seedEntry({ tmdbId: 7013, title: 'B', counts: { 1: 9 } });
      await makeRotation(a.entry.id, b.entry.id);
      await generateSchedule(startOfDay(), 2);
      expect(await planned()).toEqual(['B S1E1 pending', 'B S1E2 pending']);
      expect(await prisma.rotationMember.count({ where: { finished: true } })).toBe(0);
    });

    it('gives the slot to another member while the next episode has not aired', async () => {
      vi.spyOn(tmdb, 'isEpisodeAvailable').mockResolvedValue({ available: false, airDate: '2099-01-01' });
      const a = await seedEntry({ tmdbId: 7014, title: 'A', counts: { 1: 5 }, showStatus: 'Returning Series' });
      const b = await seedEntry({ tmdbId: 7015, title: 'B', counts: { 1: 9 } });
      await makeRotation(a.entry.id, b.entry.id);
      await generateSchedule(startOfDay(), 1);
      expect(await planned()).toEqual(['B S1E1 pending']);
    });

    it('does not fill a slot twice when its episode was watched today', async () => {
      const a = await seedEntry({ tmdbId: 7016, title: 'A', episode: 2 });
      const b = await seedEntry({ tmdbId: 7017, title: 'B' });
      const group = await makeRotation(a.entry.id, b.entry.id);
      await scheduleEpisode(startOfDay(), a.show.id, 1, 1, { status: 'watched', rotationGroupId: group.id });
      await generateSchedule(startOfDay(), 1);
      expect(await planned()).toEqual(['A S1E1 watched']);
    });
  });
});
