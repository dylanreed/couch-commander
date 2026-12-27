// ABOUTME: Tests for the core scheduler service.
// ABOUTME: Covers all scheduling modes and edge cases.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { prisma } from '../lib/db';
import { generateSchedule, getScheduleForDay } from './scheduler';
import { cacheShow } from './showCache';
import { addToWatchlist, promoteFromQueue } from './watchlist';
import { updateSettings } from './settings';
import { assignShowToDay } from './dayAssignment';
import * as tmdb from './tmdb';
import { seasonData } from '../e2e/fixtures';

// Helper to create a local date (avoids UTC parsing issues)
function localDate(year: number, month: number, day: number): Date {
  const d = new Date(year, month - 1, day); // month is 0-indexed
  d.setHours(0, 0, 0, 0);
  return d;
}

describe('Scheduler Service', () => {
  beforeEach(async () => {
    await prisma.scheduledEpisode.deleteMany();
    await prisma.scheduleDay.deleteMany();
    await prisma.showDayAssignment.deleteMany();
    await prisma.rotationDayAssignment.deleteMany();
    await prisma.rotationMember.deleteMany();
    await prisma.rotationGroup.deleteMany();
    await prisma.watchlistEntry.deleteMany();
    await prisma.show.deleteMany();
    await prisma.settings.deleteMany();
  });

  describe('generateSchedule - sequential mode', () => {
    it('generates schedule for single show', async () => {
      const show = await cacheShow(1396); // Breaking Bad
      const entry = await addToWatchlist(show.id);
      await promoteFromQueue(entry.id);
      // Assign to Monday (day 1) - the day we're generating
      await prisma.showDayAssignment.deleteMany({ where: { watchlistEntryId: entry.id } });
      await assignShowToDay(entry.id, 1); // Monday
      await updateSettings({ schedulingMode: 'sequential', weekdayMinutes: 120 });

      const startDate = localDate(2026, 2, 2); // Feb 2, 2026 = Monday
      await generateSchedule(startDate, 1);

      const day1 = await getScheduleForDay(startDate);
      expect(day1).not.toBeNull();
      expect(day1!.episodes.length).toBeGreaterThan(0);
      expect(day1!.episodes[0].showId).toBe(show.id);
    });

    it('fills time budget without exceeding', async () => {
      const show = await cacheShow(1396);
      const entry = await addToWatchlist(show.id);
      await promoteFromQueue(entry.id);
      await prisma.showDayAssignment.deleteMany({ where: { watchlistEntryId: entry.id } });
      await assignShowToDay(entry.id, 1); // Monday
      await updateSettings({ schedulingMode: 'sequential', weekdayMinutes: 60 });

      const startDate = localDate(2026, 2, 2); // Feb 2, 2026 = Monday
      await generateSchedule(startDate, 1);

      const day = await getScheduleForDay(startDate);
      const totalRuntime = day!.episodes.reduce((sum, ep) => sum + ep.runtime, 0);

      // Should be within budget
      expect(totalRuntime).toBeLessThanOrEqual(60);
    });

    it('continues show across multiple days when assigned to both', async () => {
      const show = await cacheShow(1396);
      const entry = await addToWatchlist(show.id, { startSeason: 1, startEpisode: 1 });
      await promoteFromQueue(entry.id);
      await prisma.showDayAssignment.deleteMany({ where: { watchlistEntryId: entry.id } });
      // Assign to both Monday and Tuesday
      await assignShowToDay(entry.id, 1); // Monday
      await assignShowToDay(entry.id, 2); // Tuesday
      await updateSettings({ schedulingMode: 'sequential', weekdayMinutes: 60 });

      const startDate = localDate(2026, 2, 2); // Feb 2, 2026 = Monday
      await generateSchedule(startDate, 2);

      const day1 = await getScheduleForDay(startDate);
      const tuesday = localDate(2026, 2, 3); // Feb 3, 2026 = Tuesday
      const day2 = await getScheduleForDay(tuesday);

      // Day 2 should continue where day 1 left off
      expect(day1!.episodes.length).toBeGreaterThan(0);
      expect(day2!.episodes.length).toBeGreaterThan(0);
      const lastEpDay1 = day1!.episodes[day1!.episodes.length - 1];
      const firstEpDay2 = day2!.episodes[0];

      expect(firstEpDay2.episode).toBeGreaterThan(lastEpDay1.episode);
    });
  });

  describe('generateSchedule - day-based assignments', () => {
    it('generates schedule based on day assignments only', async () => {
      await updateSettings({ weekdayMinutes: 120 });

      // Show 1 - promote to watching (auto-assigns to a day)
      const show1 = await cacheShow(1396); // Breaking Bad
      const entry1 = await addToWatchlist(show1.id);
      await promoteFromQueue(entry1.id);

      // Clear auto-assignment and manually assign to Monday only
      await prisma.showDayAssignment.deleteMany({ where: { watchlistEntryId: entry1.id } });
      await assignShowToDay(entry1.id, 1); // Monday only

      // Show 2 - promote and assign to Tuesday only
      const show2 = await cacheShow(60059); // Better Call Saul
      const entry2 = await addToWatchlist(show2.id);
      await promoteFromQueue(entry2.id);
      await prisma.showDayAssignment.deleteMany({ where: { watchlistEntryId: entry2.id } });
      await assignShowToDay(entry2.id, 2); // Tuesday only

      // Generate for Monday (Feb 2, 2026 is a Monday)
      const monday = localDate(2026, 2, 2);
      await generateSchedule(monday, 1);

      const mondaySchedule = await getScheduleForDay(monday);

      // Monday should only have show1 episodes (Breaking Bad)
      expect(mondaySchedule).not.toBeNull();
      const showIds = new Set(mondaySchedule!.episodes.map((ep) => ep.showId));
      expect(showIds.has(show1.id)).toBe(true);
      expect(showIds.has(show2.id)).toBe(false); // Show2 is Tuesday only
    });

    it('generates schedule for multiple days with correct assignments', async () => {
      await updateSettings({ weekdayMinutes: 120 });

      // Show 1 - assign to Monday
      const show1 = await cacheShow(1396); // Breaking Bad
      const entry1 = await addToWatchlist(show1.id);
      await promoteFromQueue(entry1.id);
      await prisma.showDayAssignment.deleteMany({ where: { watchlistEntryId: entry1.id } });
      await assignShowToDay(entry1.id, 1); // Monday only

      // Show 2 - assign to Tuesday
      const show2 = await cacheShow(60059); // Better Call Saul
      const entry2 = await addToWatchlist(show2.id);
      await promoteFromQueue(entry2.id);
      await prisma.showDayAssignment.deleteMany({ where: { watchlistEntryId: entry2.id } });
      await assignShowToDay(entry2.id, 2); // Tuesday only

      // Generate for Monday and Tuesday
      const monday = localDate(2026, 2, 2);
      await generateSchedule(monday, 2);

      const mondaySchedule = await getScheduleForDay(monday);
      const tuesday = localDate(2026, 2, 3);
      const tuesdaySchedule = await getScheduleForDay(tuesday);

      // Monday should only have show1
      const mondayShowIds = new Set(mondaySchedule!.episodes.map((ep) => ep.showId));
      expect(mondayShowIds.has(show1.id)).toBe(true);
      expect(mondayShowIds.has(show2.id)).toBe(false);

      // Tuesday should only have show2
      const tuesdayShowIds = new Set(tuesdaySchedule!.episodes.map((ep) => ep.showId));
      expect(tuesdayShowIds.has(show2.id)).toBe(true);
      expect(tuesdayShowIds.has(show1.id)).toBe(false);
    });

    it('handles show assigned to multiple days', async () => {
      await updateSettings({ weekdayMinutes: 120 });

      // Show 1 - assign to both Monday and Tuesday
      const show1 = await cacheShow(1396); // Breaking Bad
      const entry1 = await addToWatchlist(show1.id);
      await promoteFromQueue(entry1.id);
      await prisma.showDayAssignment.deleteMany({ where: { watchlistEntryId: entry1.id } });
      await assignShowToDay(entry1.id, 1); // Monday
      await assignShowToDay(entry1.id, 2); // Tuesday

      // Generate for Monday and Tuesday
      const monday = localDate(2026, 2, 2);
      await generateSchedule(monday, 2);

      const mondaySchedule = await getScheduleForDay(monday);
      const tuesday = localDate(2026, 2, 3);
      const tuesdaySchedule = await getScheduleForDay(tuesday);

      // Both days should have show1
      expect(mondaySchedule!.episodes.length).toBeGreaterThan(0);
      expect(tuesdaySchedule!.episodes.length).toBeGreaterThan(0);
      expect(mondaySchedule!.episodes[0].showId).toBe(show1.id);
      expect(tuesdaySchedule!.episodes[0].showId).toBe(show1.id);
    });

    it('skips days with no assigned shows', async () => {
      await updateSettings({ weekdayMinutes: 120 });

      // Show 1 - assign to Monday only
      const show1 = await cacheShow(1396); // Breaking Bad
      const entry1 = await addToWatchlist(show1.id);
      await promoteFromQueue(entry1.id);
      await prisma.showDayAssignment.deleteMany({ where: { watchlistEntryId: entry1.id } });
      await assignShowToDay(entry1.id, 1); // Monday only

      // Generate for Tuesday (no shows assigned)
      const tuesday = localDate(2026, 2, 3);
      await generateSchedule(tuesday, 1);

      const tuesdaySchedule = await getScheduleForDay(tuesday);

      // Tuesday should have schedule day but no episodes
      expect(tuesdaySchedule).not.toBeNull();
      expect(tuesdaySchedule!.episodes.length).toBe(0);
    });

    it('only includes shows with watching status', async () => {
      await updateSettings({ weekdayMinutes: 120 });

      // Show 1 - watching, assigned to Monday
      const show1 = await cacheShow(1396); // Breaking Bad
      const entry1 = await addToWatchlist(show1.id);
      await promoteFromQueue(entry1.id);
      await prisma.showDayAssignment.deleteMany({ where: { watchlistEntryId: entry1.id } });
      await assignShowToDay(entry1.id, 1); // Monday

      // Show 2 - queued (not watching), but we'll manually add an assignment
      const show2 = await cacheShow(60059); // Better Call Saul
      const entry2 = await addToWatchlist(show2.id);
      // Don't promote - stays queued
      await assignShowToDay(entry2.id, 1); // Monday - but should be ignored

      // Generate for Monday
      const monday = localDate(2026, 2, 2);
      await generateSchedule(monday, 1);

      const mondaySchedule = await getScheduleForDay(monday);

      // Only watching show should appear
      const showIds = new Set(mondaySchedule!.episodes.map((ep) => ep.showId));
      expect(showIds.has(show1.id)).toBe(true);
      expect(showIds.has(show2.id)).toBe(false); // Queued, not watching
    });
  });

  describe('generateSchedule - roundrobin mode', () => {
    it('alternates episodes between shows across multiple passes', async () => {
      await updateSettings({ schedulingMode: 'roundrobin', weekdayMinutes: 120 });

      // Two short shows (22 min each) — 120 min budget fits ~5 episodes
      const show1 = await prisma.show.create({
        data: {
          tmdbId: 99901,
          title: 'RR Show A',
          genres: '["Comedy"]',
          totalSeasons: 1,
          totalEpisodes: 10,
          ...seasonData({ 1: 10 }),
          episodeRuntime: 22,
          status: 'Ended',
        },
      });
      const show2 = await prisma.show.create({
        data: {
          tmdbId: 99902,
          title: 'RR Show B',
          genres: '["Drama"]',
          totalSeasons: 1,
          totalEpisodes: 10,
          ...seasonData({ 1: 10 }),
          episodeRuntime: 22,
          status: 'Ended',
        },
      });

      const entry1 = await prisma.watchlistEntry.create({
        data: { showId: show1.id, status: 'watching', currentSeason: 1, currentEpisode: 1 },
      });
      const entry2 = await prisma.watchlistEntry.create({
        data: { showId: show2.id, status: 'watching', currentSeason: 1, currentEpisode: 1 },
      });

      await assignShowToDay(entry1.id, 1); // Monday
      await assignShowToDay(entry2.id, 1); // Monday

      const monday = localDate(2026, 2, 2);
      await generateSchedule(monday, 1);

      const schedule = await getScheduleForDay(monday);
      expect(schedule).not.toBeNull();

      // Should have more than 2 episodes (multiple passes)
      expect(schedule!.episodes.length).toBeGreaterThan(2);

      // Episodes should alternate: A, B, A, B, ...
      for (let i = 1; i < schedule!.episodes.length; i++) {
        expect(schedule!.episodes[i].showId).not.toBe(schedule!.episodes[i - 1].showId);
      }
    });

    it('handles one show running out of episodes before the other', async () => {
      await updateSettings({ schedulingMode: 'roundrobin', weekdayMinutes: 120 });

      // Show with only 2 episodes
      const shortShow = await prisma.show.create({
        data: {
          tmdbId: 99903,
          title: 'RR Short Show',
          genres: '["Comedy"]',
          totalSeasons: 1,
          totalEpisodes: 2,
          ...seasonData({ 1: 2 }),
          episodeRuntime: 22,
          status: 'Ended',
        },
      });
      // Show with many episodes
      const longShow = await prisma.show.create({
        data: {
          tmdbId: 99904,
          title: 'RR Long Show',
          genres: '["Drama"]',
          totalSeasons: 1,
          totalEpisodes: 10,
          ...seasonData({ 1: 10 }),
          episodeRuntime: 22,
          status: 'Ended',
        },
      });

      const entry1 = await prisma.watchlistEntry.create({
        data: { showId: shortShow.id, status: 'watching', currentSeason: 1, currentEpisode: 1 },
      });
      const entry2 = await prisma.watchlistEntry.create({
        data: { showId: longShow.id, status: 'watching', currentSeason: 1, currentEpisode: 1 },
      });

      await assignShowToDay(entry1.id, 1);
      await assignShowToDay(entry2.id, 1);

      const monday = localDate(2026, 2, 2);
      await generateSchedule(monday, 1);

      const schedule = await getScheduleForDay(monday);
      expect(schedule).not.toBeNull();

      // Short show should have at most 2 episodes
      const shortEps = schedule!.episodes.filter((ep) => ep.showId === shortShow.id);
      const longEps = schedule!.episodes.filter((ep) => ep.showId === longShow.id);
      expect(shortEps.length).toBeLessThanOrEqual(2);
      // Long show should have more episodes than short show
      expect(longEps.length).toBeGreaterThan(shortEps.length);
    });
  });

  describe('generateSchedule - episode availability', () => {
    beforeEach(() => {
      vi.resetAllMocks();
    });

    it('skips shows with unavailable episodes for returning series', async () => {
      await updateSettings({ weekdayMinutes: 120 });

      // Create a returning series show directly in db
      const show = await prisma.show.create({
        data: {
          tmdbId: 88888,
          title: 'Unavailable Show',
          genres: '["Drama"]',
          totalSeasons: 2,
          totalEpisodes: 20,
          ...seasonData({ 1: 10, 2: 10 }),
          episodeRuntime: 30,
          status: 'Returning Series',
        },
      });

      const entry = await prisma.watchlistEntry.create({
        data: {
          showId: show.id,
          status: 'watching',
          currentSeason: 2,
          currentEpisode: 5,
        },
      });

      // Assign to Monday
      await assignShowToDay(entry.id, 1);

      // Mock isEpisodeAvailable to return unavailable
      vi.spyOn(tmdb, 'isEpisodeAvailable').mockResolvedValue({
        available: false,
        airDate: '2099-12-31',
      });

      const monday = localDate(2026, 2, 2);
      await generateSchedule(monday, 1);

      const mondaySchedule = await getScheduleForDay(monday);

      // No episodes should be scheduled for this show
      const scheduledForShow = mondaySchedule!.episodes.filter(
        (ep) => ep.showId === show.id
      );
      expect(scheduledForShow.length).toBe(0);
    });

    it('includes ended shows without checking availability', async () => {
      await updateSettings({ weekdayMinutes: 120 });

      // Create an ended show directly in db
      const show = await prisma.show.create({
        data: {
          tmdbId: 88889,
          title: 'Ended Show',
          genres: '["Comedy"]',
          totalSeasons: 3,
          totalEpisodes: 60,
          ...seasonData({ 1: 20, 2: 20, 3: 20 }),
          episodeRuntime: 22,
          status: 'Ended',
        },
      });

      const entry = await prisma.watchlistEntry.create({
        data: {
          showId: show.id,
          status: 'watching',
          currentSeason: 1,
          currentEpisode: 1,
        },
      });

      // Assign to Monday
      await assignShowToDay(entry.id, 1);

      // Spy on isEpisodeAvailable to verify it's NOT called
      const spy = vi.spyOn(tmdb, 'isEpisodeAvailable');

      const monday = localDate(2026, 2, 2);
      await generateSchedule(monday, 1);

      // Should NOT call isEpisodeAvailable for ended shows
      expect(spy).not.toHaveBeenCalled();

      const mondaySchedule = await getScheduleForDay(monday);

      // Should have scheduled at least one episode
      const scheduledForShow = mondaySchedule!.episodes.filter(
        (ep) => ep.showId === show.id
      );
      expect(scheduledForShow.length).toBeGreaterThan(0);
    });

    it('includes available episodes for returning series', async () => {
      await updateSettings({ weekdayMinutes: 120 });

      // Create a returning series show
      const show = await prisma.show.create({
        data: {
          tmdbId: 88890,
          title: 'Available Returning Show',
          genres: '["Drama"]',
          totalSeasons: 2,
          totalEpisodes: 20,
          ...seasonData({ 1: 10, 2: 10 }),
          episodeRuntime: 30,
          status: 'Returning Series',
        },
      });

      const entry = await prisma.watchlistEntry.create({
        data: {
          showId: show.id,
          status: 'watching',
          currentSeason: 1,
          currentEpisode: 1,
        },
      });

      // Assign to Monday
      await assignShowToDay(entry.id, 1);

      // Mock isEpisodeAvailable to return available
      vi.spyOn(tmdb, 'isEpisodeAvailable').mockResolvedValue({
        available: true,
        airDate: '2020-01-01',
      });

      const monday = localDate(2026, 2, 2);
      await generateSchedule(monday, 1);

      const mondaySchedule = await getScheduleForDay(monday);

      // Should have scheduled at least one episode
      const scheduledForShow = mondaySchedule!.episodes.filter(
        (ep) => ep.showId === show.id
      );
      expect(scheduledForShow.length).toBeGreaterThan(0);
    });
  });

  describe('rotation group scheduling', () => {
    it('contributes one episode per day from the next-due rotation member', async () => {
      const s1 = await prisma.show.create({ data: { tmdbId: 11, title: 'MSW', genres: '[]', totalSeasons: 1, totalEpisodes: 50, ...seasonData({ 1: 50 }), episodeRuntime: 30, status: 'Ended' } });
      const s2 = await prisma.show.create({ data: { tmdbId: 12, title: 'DM',  genres: '[]', totalSeasons: 1, totalEpisodes: 50, ...seasonData({ 1: 50 }), episodeRuntime: 30, status: 'Ended' } });
      const s3 = await prisma.show.create({ data: { tmdbId: 13, title: 'MAG', genres: '[]', totalSeasons: 1, totalEpisodes: 50, ...seasonData({ 1: 50 }), episodeRuntime: 30, status: 'Ended' } });
      const e1 = await prisma.watchlistEntry.create({ data: { showId: s1.id, status: 'watching' } });
      const e2 = await prisma.watchlistEntry.create({ data: { showId: s2.id, status: 'watching' } });
      const e3 = await prisma.watchlistEntry.create({ data: { showId: s3.id, status: 'watching' } });

      const group = await prisma.rotationGroup.create({ data: { name: 'Sunday Mystery Hour' } });
      await prisma.rotationMember.create({ data: { rotationGroupId: group.id, watchlistEntryId: e1.id, order: 0 } });
      await prisma.rotationMember.create({ data: { rotationGroupId: group.id, watchlistEntryId: e2.id, order: 1 } });
      await prisma.rotationMember.create({ data: { rotationGroupId: group.id, watchlistEntryId: e3.id, order: 2 } });

      const start = new Date('2026-05-17T00:00:00.000Z'); // Sunday
      await prisma.rotationDayAssignment.create({ data: { rotationGroupId: group.id, dayOfWeek: 0 } });

      await prisma.settings.upsert({
        where: { id: 1 },
        create: { id: 1, weekdayMinutes: 60, weekendMinutes: 60, schedulingMode: 'sequential' },
        update: { weekdayMinutes: 60, weekendMinutes: 60, schedulingMode: 'sequential' },
      });

      await generateSchedule(start, 22);

      const sundayDates = [0, 7, 14, 21].map(i => {
        const d = new Date(start); d.setDate(d.getDate() + i); d.setHours(0, 0, 0, 0); return d;
      });
      const sundays = await Promise.all(sundayDates.map(d => getScheduleForDay(d)));
      const sundayShows = sundays.map(day => day!.episodes.map(ep => ep.show.title));
      expect(sundayShows).toEqual([['MSW'], ['DM'], ['MAG'], ['MSW']]);
    });

    it('is idempotent across re-generation', async () => {
      const s1 = await prisma.show.create({ data: { tmdbId: 21, title: 'A', genres: '[]', totalSeasons: 1, totalEpisodes: 50, ...seasonData({ 1: 50 }), episodeRuntime: 30, status: 'Ended' } });
      const s2 = await prisma.show.create({ data: { tmdbId: 22, title: 'B', genres: '[]', totalSeasons: 1, totalEpisodes: 50, ...seasonData({ 1: 50 }), episodeRuntime: 30, status: 'Ended' } });
      const e1 = await prisma.watchlistEntry.create({ data: { showId: s1.id, status: 'watching' } });
      const e2 = await prisma.watchlistEntry.create({ data: { showId: s2.id, status: 'watching' } });
      const group = await prisma.rotationGroup.create({ data: { name: 'Pair' } });
      await prisma.rotationMember.create({ data: { rotationGroupId: group.id, watchlistEntryId: e1.id, order: 0 } });
      await prisma.rotationMember.create({ data: { rotationGroupId: group.id, watchlistEntryId: e2.id, order: 1 } });
      await prisma.rotationDayAssignment.create({ data: { rotationGroupId: group.id, dayOfWeek: 0 } });
      await prisma.settings.upsert({
        where: { id: 1 },
        create: { id: 1, weekdayMinutes: 60, weekendMinutes: 60, schedulingMode: 'sequential' },
        update: { weekdayMinutes: 60, weekendMinutes: 60, schedulingMode: 'sequential' },
      });

      const start = new Date('2026-05-17T00:00:00.000Z');
      await generateSchedule(start, 14);
      const first = (await getScheduleForDay(new Date('2026-05-17T00:00:00.000Z')))!.episodes[0].show.title;
      await generateSchedule(start, 14);
      const second = (await getScheduleForDay(new Date('2026-05-17T00:00:00.000Z')))!.episodes[0].show.title;
      expect(first).toBe(second);
    });

    it('tags scheduled rotation episodes with the rotationGroupId', async () => {
      const s = await prisma.show.create({ data: { tmdbId: 31, title: 'X', genres: '[]', totalSeasons: 1, totalEpisodes: 10, ...seasonData({ 1: 10 }), episodeRuntime: 30, status: 'Ended' } });
      const e = await prisma.watchlistEntry.create({ data: { showId: s.id, status: 'watching' } });
      const group = await prisma.rotationGroup.create({ data: { name: 'Single' } });
      await prisma.rotationMember.create({ data: { rotationGroupId: group.id, watchlistEntryId: e.id, order: 0 } });
      await prisma.rotationDayAssignment.create({ data: { rotationGroupId: group.id, dayOfWeek: 0 } });
      await prisma.settings.upsert({
        where: { id: 1 },
        create: { id: 1, weekdayMinutes: 60, weekendMinutes: 60, schedulingMode: 'sequential' },
        update: { weekdayMinutes: 60, weekendMinutes: 60, schedulingMode: 'sequential' },
      });

      const start = new Date('2026-05-17T00:00:00.000Z');
      await generateSchedule(start, 7);
      const ep = await prisma.scheduledEpisode.findFirst({ where: { rotationGroupId: group.id } });
      expect(ep).not.toBeNull();
      expect(ep!.rotationGroupId).toBe(group.id);
    });
  });
});

describe('Pass 2: unpinned-show placement via genre affinity', () => {
  beforeEach(async () => {
    await prisma.scheduledEpisode.deleteMany();
    await prisma.scheduleDay.deleteMany();
    await prisma.dayGenrePreference.deleteMany();
    await prisma.showDayAssignment.deleteMany();
    await prisma.rotationMember.deleteMany();
    await prisma.rotationDayAssignment.deleteMany();
    await prisma.rotationGroup.deleteMany();
    await prisma.watchlistEntry.deleteMany();
    await prisma.show.deleteMany();
    await prisma.settings.upsert({
      where: { id: 1 },
      create: { id: 1, weekdayMinutes: 60, weekendMinutes: 60, schedulingMode: 'sequential' },
      update: {
        weekdayMinutes: 60,
        weekendMinutes: 60,
        schedulingMode: 'sequential',
        mondayMinutes: null,
        tuesdayMinutes: null,
        wednesdayMinutes: null,
        thursdayMinutes: null,
        fridayMinutes: null,
        saturdayMinutes: null,
        sundayMinutes: null,
      },
    });
  });

  async function seedShow(tmdbId: number, title: string, genres: string[], runtime = 30) {
    const show = await prisma.show.create({
      data: {
        tmdbId,
        title,
        genres: JSON.stringify(genres),
        totalSeasons: 1,
        totalEpisodes: 50,
        ...seasonData({ 1: 50 }),
        episodeRuntime: runtime,
        status: 'Ended',
      },
    });
    const entry = await prisma.watchlistEntry.create({ data: { showId: show.id, status: 'watching' } });
    return { show, entry };
  }

  it('places an unpinned show on the day whose theme matches its genres', async () => {
    // Mon=Drama, Tue=Comedy
    await prisma.dayGenrePreference.createMany({
      data: [
        { dayOfWeek: 1, genre: 'Drama' },
        { dayOfWeek: 2, genre: 'Comedy' },
      ],
    });
    await seedShow(901, 'Comedy Show', ['Comedy']);

    // Pick a Sunday so the 7-day window covers Mon (idx 1) and Tue (idx 2)
    const start = new Date('2026-05-17T00:00:00.000Z'); // Sunday
    await generateSchedule(start, 7);

    const tuesday = new Date('2026-05-19T00:00:00.000Z');
    const monday = new Date('2026-05-18T00:00:00.000Z');
    const tueDay = await getScheduleForDay(tuesday);
    const monDay = await getScheduleForDay(monday);

    expect(tueDay!.episodes.map((e) => e.show.title)).toContain('Comedy Show');
    expect(monDay!.episodes.map((e) => e.show.title)).not.toContain('Comedy Show');
  });

  it('still schedules an unpinned show when no day matches its genres (falls back to capacity)', async () => {
    await seedShow(902, 'Sci-Fi Show', ['Sci-Fi']);
    const start = new Date('2026-05-17T00:00:00.000Z');
    await generateSchedule(start, 7);

    // Scan all 7 days and make sure the show appears somewhere.
    let found = false;
    for (let i = 0; i < 7; i++) {
      const d = new Date(start);
      d.setDate(d.getDate() + i);
      const day = await getScheduleForDay(d);
      if (day?.episodes.some((e) => e.show.title === 'Sci-Fi Show')) {
        found = true;
        break;
      }
    }
    expect(found).toBe(true);
  });

  it('schedules an unpinned show even when every day is themed and none match (safety net)', async () => {
    // Theme ALL 7 days with genres the show does NOT have.
    await prisma.dayGenrePreference.createMany({
      data: [0, 1, 2, 3, 4, 5, 6].map((d) => ({ dayOfWeek: d, genre: 'Drama' })),
    });
    await seedShow(905, 'Lonely Comedy', ['Comedy']);

    const start = new Date('2026-05-17T00:00:00.000Z');
    await generateSchedule(start, 7);

    let found = false;
    for (let i = 0; i < 7; i++) {
      const d = new Date(start);
      d.setDate(d.getDate() + i);
      const day = await getScheduleForDay(d);
      if (day?.episodes.some((e) => e.show.title === 'Lonely Comedy')) {
        found = true;
        break;
      }
    }
    expect(found).toBe(true);
  });

  it('places at most one episode of an unpinned show across the whole week', async () => {
    // Sunday (dayOfWeek 0) themed Family with a big budget; a Family show with
    // many episodes must still only appear ONCE in the 7-day window.
    await prisma.settings.update({ where: { id: 1 }, data: { weekendMinutes: 240, weekdayMinutes: 240 } });
    await prisma.dayGenrePreference.create({ data: { dayOfWeek: 0, genre: 'Family' } });
    await seedShow(910, 'Family Marathon', ['Family'], 22);

    const start = new Date('2026-05-17T00:00:00.000Z'); // Sunday
    await generateSchedule(start, 7);

    let count = 0;
    for (let i = 0; i < 7; i++) {
      const d = new Date(start);
      d.setDate(d.getDate() + i);
      const day = await getScheduleForDay(d);
      count += (day?.episodes.filter((e) => e.show.title === 'Family Marathon').length) ?? 0;
    }
    expect(count).toBe(1);
  });

  it('pinned shows still go on their pinned day regardless of genre preferences', async () => {
    // Mark Tuesday=Comedy. Then pin a Comedy show to Wednesday. It must stay on Wed.
    await prisma.dayGenrePreference.create({ data: { dayOfWeek: 2, genre: 'Comedy' } });
    const { entry } = await seedShow(903, 'Pinned Comedy', ['Comedy']);
    await prisma.showDayAssignment.create({ data: { watchlistEntryId: entry.id, dayOfWeek: 3 } });

    const start = new Date('2026-05-17T00:00:00.000Z');
    await generateSchedule(start, 7);

    const wednesday = new Date('2026-05-20T00:00:00.000Z');
    const tuesday = new Date('2026-05-19T00:00:00.000Z');
    const wedDay = await getScheduleForDay(wednesday);
    const tueDay = await getScheduleForDay(tuesday);

    expect(wedDay!.episodes.map((e) => e.show.title)).toContain('Pinned Comedy');
    expect(tueDay!.episodes.map((e) => e.show.title)).not.toContain('Pinned Comedy');
  });
});
