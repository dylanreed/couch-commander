// ABOUTME: End-to-end test for rotation group flow.
// ABOUTME: Creates a group via API, assigns to Sunday, generates schedule, marks shows finished.

import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import request from 'supertest';
import app from '../index';
import { prisma } from '../lib/db';
import { generateSchedule, getScheduleForDay, clearSchedule } from '../services/scheduler';
import { seasonData } from './fixtures';

async function seedShow(tmdbId: number, title: string, totalEpisodes = 50, entryStatus = 'watching') {
  const show = await prisma.show.create({
    data: { tmdbId, title, genres: '[]', totalSeasons: 1, totalEpisodes, ...seasonData({ 1: totalEpisodes }), episodeRuntime: 30, status: 'Ended' },
  });
  const entry = await prisma.watchlistEntry.create({ data: { showId: show.id, status: entryStatus } });
  return { show, entry };
}

function rotationSection(html: string): string {
  return html.match(/<section[^>]*id="rotation-section"[\s\S]*?<\/section>/)?.[0] ?? '';
}

beforeEach(async () => {
  await prisma.scheduledEpisode.deleteMany();
  await prisma.scheduleDay.deleteMany();
  await prisma.rotationDayAssignment.deleteMany();
  await prisma.rotationMember.deleteMany();
  await prisma.rotationGroup.deleteMany();
  await prisma.showDayAssignment.deleteMany();
  await prisma.watchlistEntry.deleteMany();
  await prisma.show.deleteMany();
  // Leftover per-day minutes would override the weekday and weekend ones
  await prisma.settings.deleteMany();
  await prisma.settings.create({
    data: { id: 1, weekdayMinutes: 60, weekendMinutes: 60, schedulingMode: 'sequential' },
  });
  await clearSchedule();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe('rotation flow', () => {
  it('cycles MSW / DM / MAG over four Sundays via the API', async () => {
    const msw = await seedShow(901, 'MSW');
    const dm  = await seedShow(902, 'DM');
    const mag = await seedShow(903, 'MAG', 1); // MAG only has 1 episode for the drop test later

    let r = await request(app).post('/api/rotations').send({ name: 'Sunday Mystery Hour' });
    expect(r.status).toBe(201);
    const groupId = r.body.id;

    for (const e of [msw.entry, dm.entry, mag.entry]) {
      await request(app).post(`/api/rotations/${groupId}/members`).send({ watchlistEntryId: e.id });
    }
    await request(app).put(`/api/rotations/${groupId}/days`).send({ daysOfWeek: [0] });

    const start = new Date('2026-05-17T00:00:00.000Z');
    await generateSchedule(start, 28);

    const sundayDates = [0, 7, 14, 21].map(i => {
      const d = new Date(start); d.setDate(d.getDate() + i); d.setHours(0, 0, 0, 0); return d;
    });
    const sundays = await Promise.all(sundayDates.map(d => getScheduleForDay(d)));
    const titles = sundays.map(day => day!.episodes.map(ep => ep.show.title));
    expect(titles[0]).toEqual(['MSW']);
    expect(titles[1]).toEqual(['DM']);
    expect(titles[2]).toEqual(['MAG']);
    expect(titles[3]).toEqual(['MSW']);

    const members = await prisma.rotationMember.findMany({ where: { rotationGroupId: groupId } });
    const magMember = members.find(m => m.watchlistEntryId === mag.entry.id);
    expect(magMember!.finished).toBe(false);

    // Watching MAG's only episode is what drops it from the rotation.
    const magEpisode = sundays[2]!.episodes[0];
    await request(app).post('/api/checkin').type('form').send({ [`ep_${magEpisode.id}`]: 'watched' });
    const dropped = await prisma.rotationMember.findUnique({ where: { id: magMember!.id } });
    expect(dropped!.finished).toBe(true);
  });

  it('schedules rotation members whose watchlist entry is queued (not yet promoted to watching)', async () => {
    // Rotation membership is itself the signal of intent — a user who builds a
    // rotation out of queued shows should not have to manually promote each
    // entry to 'watching' before the scheduler will pick them.
    const a = await seedShow(701, 'Queued A', 50, 'queued');
    const b = await seedShow(702, 'Queued B', 50, 'queued');

    const r = await request(app).post('/api/rotations').send({ name: 'Queued Sundays' });
    const groupId = r.body.id;
    await request(app).post(`/api/rotations/${groupId}/members`).send({ watchlistEntryId: a.entry.id });
    await request(app).post(`/api/rotations/${groupId}/members`).send({ watchlistEntryId: b.entry.id });
    await request(app).put(`/api/rotations/${groupId}/days`).send({ daysOfWeek: [0] });

    const start = new Date('2026-05-17T00:00:00.000Z');
    await generateSchedule(start, 14);

    const sun1 = await getScheduleForDay(new Date('2026-05-17T00:00:00.000Z'));
    const sun2 = await getScheduleForDay(new Date('2026-05-24T00:00:00.000Z'));
    expect(sun1!.episodes.map(ep => ep.show.title)).toEqual(['Queued A']);
    expect(sun2!.episodes.map(ep => ep.show.title)).toEqual(['Queued B']);
  });

  it('lists rotation shows on /watchlist by rotation, with their days and next episode', async () => {
    const first = await seedShow(611, 'First Rotation Show', 50, 'queued');
    const second = await seedShow(612, 'Second Rotation Show', 50, 'queued');
    const done = await seedShow(613, 'Done Rotation Show', 50, 'finished');
    await prisma.watchlistEntry.update({ where: { id: second.entry.id }, data: { currentEpisode: 7 } });
    const group = await prisma.rotationGroup.create({
      data: {
        name: 'Weekend Mix',
        dayAssignments: { create: [{ dayOfWeek: 5 }, { dayOfWeek: 0 }] },
        members: {
          create: [
            { watchlistEntryId: second.entry.id, order: 1 },
            { watchlistEntryId: first.entry.id, order: 0 },
            { watchlistEntryId: done.entry.id, order: 2, finished: true },
          ],
        },
      },
    });

    const page = await request(app).get('/watchlist');
    expect(page.status).toBe(200);
    const section = rotationSection(page.text);
    expect(section).toContain('(3 shows)');
    expect(section).toContain(`href="/rotations/${group.id}"`);
    expect(section).toContain('Weekend Mix');
    expect(section).toMatch(/Sun, Fri/);
    expect(section.indexOf('First Rotation Show')).toBeLessThan(section.indexOf('Second Rotation Show'));
    expect(section).toMatch(/Second Rotation Show[\s\S]*S1E7/);
    expect(section).toMatch(/Done Rotation Show[\s\S]*Finished/);
    expect(page.text).not.toContain('No shows currently in rotation');
  });

  it('shows episode length in the rotation editor, for members and shows to add', async () => {
    const member = await seedShow(641, 'Member Show', 50, 'queued');
    const other = await seedShow(642, 'Other Show', 50, 'queued');
    const unknown = await seedShow(643, 'Unknown Length Show', 50, 'queued');
    await prisma.show.update({ where: { id: other.show.id }, data: { episodeRuntime: 58 } });
    await prisma.show.update({ where: { id: unknown.show.id }, data: { episodeRuntime: 0 } });
    const group = await prisma.rotationGroup.create({
      data: { name: 'Length Mix', members: { create: { watchlistEntryId: member.entry.id, order: 0 } } },
    });

    const page = await request(app).get(`/rotations/${group.id}`);
    expect(page.status).toBe(200);
    expect(page.text).toContain('>Other Show (58 min)</option>');
    expect(page.text).toContain('>Unknown Length Show</option>');
    const members = page.text.match(/<ol id="member-list"[\s\S]*?<\/ol>/)![0];
    expect(members).toMatch(/Member Show[\s\S]*30 min/);
  });

  it('says so on /watchlist when a rotation has no day', async () => {
    const { entry } = await seedShow(621, 'Dayless Show', 50, 'queued');
    await prisma.rotationGroup.create({
      data: { name: 'No Day Mix', members: { create: { watchlistEntryId: entry.id, order: 0 } } },
    });

    const section = rotationSection((await request(app).get('/watchlist')).text);
    expect(section).toContain('(1 show)');
    expect(section).toContain('No day set');
  });

  it('leaves the rotation section off /watchlist when only paused or empty rotations exist', async () => {
    const { entry } = await seedShow(631, 'Paused Show', 50, 'queued');
    await prisma.rotationGroup.create({
      data: { name: 'Paused Mix', active: false, members: { create: { watchlistEntryId: entry.id, order: 0 } } },
    });
    await prisma.rotationGroup.create({ data: { name: 'Empty Mix' } });

    const page = await request(app).get('/watchlist');
    expect(rotationSection(page.text)).toBe('');
    expect(page.text).toContain('Paused Show');
  });

  it('hides queued entries from the /watchlist queue section when they are in an active rotation', async () => {
    // A show in an active rotation is already being scheduled via the
    // rotation, so listing it in the queue section is redundant noise.
    const a = await seedShow(601, 'In Rotation', 50, 'queued');
    const b = await seedShow(602, 'Plain Queued', 50, 'queued');

    const r = await request(app).post('/api/rotations').send({ name: 'Hide Me Queue' });
    const groupId = r.body.id;
    await request(app).post(`/api/rotations/${groupId}/members`).send({ watchlistEntryId: a.entry.id });

    // While the rotation is active, "In Rotation" should not appear in the queue list.
    let page = await request(app).get('/watchlist');
    expect(page.status).toBe(200);
    const queueStart = page.text.indexOf('<!-- Queue -->');
    expect(queueStart).toBeGreaterThan(-1);
    const queueSection = page.text.slice(queueStart);
    expect(queueSection).not.toContain('In Rotation');
    expect(queueSection).toContain('Plain Queued');

    // Deactivate the rotation and the same entry should reappear in the queue.
    await request(app).post(`/rotations/${groupId}`).send({ name: 'Hide Me Queue', active: '' });
    page = await request(app).get('/watchlist');
    const queueSection2 = page.text.slice(page.text.indexOf('<!-- Queue -->'));
    expect(queueSection2).toContain('In Rotation');
    expect(queueSection2).toContain('Plain Queued');
  });

  it('counts rotation-picked episode runtime in the /schedule day header', async () => {
    // A rotation member that produces an episode on a given day should
    // contribute to that day's used-minutes total, exactly like a direct
    // day-assignment episode would.
    await prisma.settings.update({ where: { id: 1 }, data: { weekdayMinutes: 90, weekendMinutes: 90 } });

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const targetDayOfWeek = today.getDay();

    const a = await seedShow(601, 'Rotation Show', 30);
    const r = await request(app).post('/api/rotations').send({ name: 'Daily Rotation' });
    const groupId = r.body.id;
    await request(app).post(`/api/rotations/${groupId}/members`).send({ watchlistEntryId: a.entry.id });
    await request(app).put(`/api/rotations/${groupId}/days`).send({ daysOfWeek: [targetDayOfWeek] });

    await generateSchedule(today, 1);

    const page = await request(app).get('/schedule');
    expect(page.status).toBe(200);
    // 30m scheduled out of 90m budget — the rotation pick must be counted.
    expect(page.text).toContain('30/90 min');
  });

  it('is idempotent across regenerations', async () => {
    const a = await seedShow(801, 'A');
    const b = await seedShow(802, 'B');

    const r = await request(app).post('/api/rotations').send({ name: 'AB' });
    const groupId = r.body.id;
    await request(app).post(`/api/rotations/${groupId}/members`).send({ watchlistEntryId: a.entry.id });
    await request(app).post(`/api/rotations/${groupId}/members`).send({ watchlistEntryId: b.entry.id });
    await request(app).put(`/api/rotations/${groupId}/days`).send({ daysOfWeek: [0] });

    const start = new Date('2026-05-17T00:00:00.000Z');
    await generateSchedule(start, 14);
    const firstA = (await getScheduleForDay(new Date('2026-05-17T00:00:00.000Z')))!.episodes[0].show.title;
    await generateSchedule(start, 14);
    const secondA = (await getScheduleForDay(new Date('2026-05-17T00:00:00.000Z')))!.episodes[0].show.title;
    expect(firstA).toBe(secondA);
  });
});
