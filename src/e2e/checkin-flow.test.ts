// ABOUTME: End-to-end tests for the daily check-in.
// ABOUTME: Checks that watched episodes move a show forward and skipped ones do not.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import app from '../index';
import { prisma } from '../lib/db';
import * as tmdb from '../services/tmdb';
import { clearSchedule } from '../services/scheduler';
import { clearDatabase, seedEntry, scheduleEpisode, startOfDay } from './fixtures';

async function position(entryId: number) {
  const entry = await prisma.watchlistEntry.findUniqueOrThrow({ where: { id: entryId } });
  return `S${entry.currentSeason}E${entry.currentEpisode} ${entry.status}`;
}

async function pinToToday(entryId: number) {
  await prisma.showDayAssignment.create({
    data: { watchlistEntryId: entryId, dayOfWeek: startOfDay().getDay() },
  });
}

describe('E2E: check-in', () => {
  beforeEach(async () => {
    await clearDatabase();
    await clearSchedule();
  });
  afterEach(() => vi.restoreAllMocks());

  it('shows the next episode tonight after yesterday\'s was watched', async () => {
    const { show, entry } = await seedEntry({ tmdbId: 6001, title: 'Forward Show' });
    await pinToToday(entry.id);
    const row = await scheduleEpisode(startOfDay(-1), show.id, 1, 1);

    const before = await request(app).get('/');
    expect(before.text).toContain(`name="ep_${row.id}"`);

    const res = await request(app).post('/api/checkin').type('form').send({ [`ep_${row.id}`]: 'watched' });
    expect(res.status).toBe(200);
    expect(res.text).toContain('Check-in complete');
    expect(await position(entry.id)).toBe('S1E2 watching');

    const after = await request(app).get('/');
    expect(after.text).toContain('Season 1, Episode 2');
    expect(after.text).not.toContain('Season 1, Episode 1');
    expect(after.text).not.toContain('checkin-section');
  });

  it('goes to the next season after the last episode of a season', async () => {
    const { show, entry } = await seedEntry({ tmdbId: 6002, episode: 3 });
    const row = await scheduleEpisode(startOfDay(-1), show.id, 1, 3);
    await request(app).post('/api/checkin').type('form').send({ [`ep_${row.id}`]: 'watched' });
    expect(await position(entry.id)).toBe('S2E1 watching');
  });

  it('finishes an ended show after its last episode', async () => {
    const { show, entry } = await seedEntry({ tmdbId: 6003, season: 2, episode: 4 });
    await pinToToday(entry.id);
    const row = await scheduleEpisode(startOfDay(-1), show.id, 2, 4);
    await request(app).post('/api/checkin').type('form').send({ [`ep_${row.id}`]: 'watched' });
    expect(await position(entry.id)).toBe('S2E5 finished');
    expect(await prisma.showDayAssignment.count()).toBe(0);
  });

  it('lets a returning show wait, and schedules the next season when TMDB lists it', async () => {
    const { show, entry } = await seedEntry({
      tmdbId: 6004, title: 'Waiting Show', season: 2, episode: 4, showStatus: 'Returning Series',
    });
    await pinToToday(entry.id);
    const row = await scheduleEpisode(startOfDay(-1), show.id, 2, 4);
    await request(app).post('/api/checkin').type('form').send({ [`ep_${row.id}`]: 'watched' });
    expect(await position(entry.id)).toBe('S2E5 watching');

    const waiting = await request(app).get('/schedule');
    expect(waiting.text).not.toContain('Waiting Show');

    await prisma.show.update({ where: { id: show.id }, data: { seasonCounts: '{"1":3,"2":4,"3":6}' } });
    vi.spyOn(tmdb, 'isEpisodeAvailable').mockResolvedValue({ available: true, airDate: '2020-01-01' });
    await clearSchedule();
    const page = await request(app).get('/schedule');
    expect(page.text).toContain('S3E1');
  });

  it('ends after the latest of several watched episodes', async () => {
    const { show, entry } = await seedEntry({ tmdbId: 6005, counts: { 1: 10 } });
    const rows = [];
    for (const episode of [3, 1, 2]) rows.push(await scheduleEpisode(startOfDay(-1), show.id, 1, episode));
    await request(app).post('/api/checkin').type('form')
      .send(Object.fromEntries(rows.map((row) => [`ep_${row.id}`, 'watched'])));
    expect(await position(entry.id)).toBe('S1E4 watching');
  });

  it('does not move back when an earlier episode is watched', async () => {
    const { show, entry } = await seedEntry({ tmdbId: 6006, season: 2, episode: 2 });
    const row = await scheduleEpisode(startOfDay(-1), show.id, 1, 1);
    await request(app).post('/api/checkin').type('form').send({ [`ep_${row.id}`]: 'watched' });
    expect(await position(entry.id)).toBe('S2E2 watching');
  });

  it('schedules a skipped episode again', async () => {
    const { show, entry } = await seedEntry({ tmdbId: 6007 });
    await pinToToday(entry.id);
    const row = await scheduleEpisode(startOfDay(-1), show.id, 1, 1);
    await request(app).post('/api/checkin').type('form').send({ [`ep_${row.id}`]: 'skipped' });
    expect(await position(entry.id)).toBe('S1E1 watching');
    const page = await request(app).get('/');
    expect(page.text).toContain('Season 1, Episode 1');
  });

  it('keeps the position and the question when TMDB cannot be reached', async () => {
    const { show, entry } = await seedEntry({ tmdbId: 6008, title: 'Tom & <b>Jerry</b>' });
    await prisma.show.update({ where: { id: show.id }, data: { seasonsCheckedAt: null } });
    vi.spyOn(tmdb, 'getShowSeasons').mockRejectedValue(new Error('TMDB down'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const row = await scheduleEpisode(startOfDay(-1), show.id, 1, 1);

    const res = await request(app).post('/api/checkin').type('form').send({ [`ep_${row.id}`]: 'watched' });
    expect(res.status).toBe(200);
    expect(res.text).toContain('Tom &amp; &lt;b&gt;Jerry');
    expect(res.text).not.toContain('<b>Jerry');
    expect(res.text).not.toContain('Check-in complete');
    expect(log).toHaveBeenCalledTimes(1);
    expect(await position(entry.id)).toBe('S1E1 watching');
    expect((await prisma.scheduledEpisode.findUniqueOrThrow({ where: { id: row.id } })).status).toBe('pending');
  });

  it('does not finish a show that TMDB has brought back', async () => {
    vi.spyOn(tmdb, 'getShowSeasons').mockResolvedValue({
      status: 'Returning Series', totalSeasons: 3, totalEpisodes: 12, seasonCounts: { 1: 3, 2: 4, 3: 5 },
    });
    const { show, entry } = await seedEntry({ tmdbId: 6010, season: 2, episode: 4 });
    await prisma.show.update({
      where: { id: show.id }, data: { seasonsCheckedAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000) },
    });
    await pinToToday(entry.id);
    const row = await scheduleEpisode(startOfDay(-1), show.id, 2, 4);
    await request(app).post('/api/checkin').type('form').send({ [`ep_${row.id}`]: 'watched' });
    expect(await position(entry.id)).toBe('S3E1 watching');
    expect(await prisma.showDayAssignment.count()).toBe(1);
  });

  it('reads TMDB again when the watched episode is not in the stored seasons', async () => {
    const seasons = vi.spyOn(tmdb, 'getShowSeasons').mockResolvedValue({
      status: 'Returning Series', totalSeasons: 3, totalEpisodes: 12, seasonCounts: { 1: 3, 2: 4, 3: 5 },
    });
    const { show, entry } = await seedEntry({ tmdbId: 6011, season: 2, episode: 4 });
    await pinToToday(entry.id);
    const row = await scheduleEpisode(startOfDay(-1), show.id, 3, 1);
    await request(app).post('/api/checkin').type('form').send({ [`ep_${row.id}`]: 'watched' });
    expect(seasons).toHaveBeenCalledTimes(1);
    expect(await position(entry.id)).toBe('S3E2 watching');
    expect(await prisma.showDayAssignment.count()).toBe(1);
  });

  it('refuses a status that is not watched or skipped', async () => {
    const { show } = await seedEntry({ tmdbId: 6009 });
    const row = await scheduleEpisode(startOfDay(-1), show.id, 1, 1);
    const res = await request(app).post('/api/checkin').type('form').send({ [`ep_${row.id}`]: 'banana' });
    expect(res.status).toBe(400);
    expect((await prisma.scheduledEpisode.findUniqueOrThrow({ where: { id: row.id } })).status).toBe('pending');
  });

  it('says so when an episode is no longer on the schedule', async () => {
    const res = await request(app).post('/api/checkin').type('form').send({ ep_999999: 'watched' });
    expect(res.status).toBe(200);
    expect(res.text).toContain('no longer on the schedule');
  });
});
