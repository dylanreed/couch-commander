// ABOUTME: Integration tests for watchlist API routes.
// ABOUTME: Tests add, remove, and promote operations.

import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import app from '../../index';
import { prisma } from '../../lib/db';
import { seasonData } from '../../e2e/fixtures';

describe('Watchlist API', () => {
  beforeEach(async () => {
    await prisma.scheduledEpisode.deleteMany();
    await prisma.scheduleDay.deleteMany();
    await prisma.showDayAssignment.deleteMany();
    await prisma.watchlistEntry.deleteMany();
    await prisma.show.deleteMany();
  });

  describe('POST /api/watchlist', () => {
    it('adds a show to watchlist', async () => {
      const res = await request(app)
        .post('/api/watchlist')
        .send({ tmdbId: 1396 }); // Breaking Bad

      expect(res.status).toBe(201);

      const entries = await prisma.watchlistEntry.findMany({
        include: { show: true },
      });
      expect(entries.length).toBe(1);
      expect(entries[0].show.title).toBe('Breaking Bad');
    });
  });

  describe('DELETE /api/watchlist/:id', () => {
    it('removes a show from watchlist', async () => {
      // First add a show
      await request(app)
        .post('/api/watchlist')
        .send({ tmdbId: 1396 });

      const entries = await prisma.watchlistEntry.findMany();
      expect(entries.length).toBe(1);

      // Then remove it
      const res = await request(app)
        .delete(`/api/watchlist/${entries[0].id}`);

      expect(res.status).toBe(200);

      const remaining = await prisma.watchlistEntry.findMany();
      expect(remaining.length).toBe(0);
    });
  });

  describe('POST /api/watchlist/:id/promote', () => {
    it('promotes a queued show to watching', async () => {
      // First add a show (it will be queued by default)
      const addRes = await request(app)
        .post('/api/watchlist')
        .send({ tmdbId: 1396 });

      expect(addRes.status).toBe(201);

      const entryId = addRes.body.id;

      // Then promote it
      const res = await request(app)
        .post(`/api/watchlist/${entryId}/promote`);

      expect(res.status).toBe(200);

      // Verify status changed
      const entry = await prisma.watchlistEntry.findUnique({
        where: { id: entryId },
      });
      expect(entry?.status).toBe('watching');
    });

    it('returns 400 for non-queued entry', async () => {
      const addRes = await request(app)
        .post('/api/watchlist')
        .send({ tmdbId: 1396 });

      const entryId = addRes.body.id;

      // Promote once
      await request(app).post(`/api/watchlist/${entryId}/promote`);

      // Try to promote again (already watching)
      const res = await request(app)
        .post(`/api/watchlist/${entryId}/promote`);

      expect(res.status).toBe(400);
    });
  });

  describe('PUT /api/watchlist/:id/days', () => {
    it('rejects invalid day numbers', async () => {
      const addRes = await request(app)
        .post('/api/watchlist')
        .send({ tmdbId: 1396 });
      const entryId = addRes.body.id;

      const res = await request(app)
        .put(`/api/watchlist/${entryId}/days`)
        .send({ days: [1, 8, -1] });

      expect(res.status).toBe(400);
    });

    it('rejects non-integer days', async () => {
      const addRes = await request(app)
        .post('/api/watchlist')
        .send({ tmdbId: 1396 });
      const entryId = addRes.body.id;

      const res = await request(app)
        .put(`/api/watchlist/${entryId}/days`)
        .send({ days: [1.5, 2.7] });

      expect(res.status).toBe(400);
    });

    it('accepts valid days', async () => {
      const addRes = await request(app)
        .post('/api/watchlist')
        .send({ tmdbId: 1396 });
      const entryId = addRes.body.id;

      // Promote so it's watching
      await request(app).post(`/api/watchlist/${entryId}/promote`);

      const res = await request(app)
        .put(`/api/watchlist/${entryId}/days`)
        .send({ days: [0, 3, 6] });

      expect(res.status).toBe(200);
    });
  });

  describe('PUT /api/watchlist/:id/episode', () => {
    it('rejects non-numeric season', async () => {
      const addRes = await request(app)
        .post('/api/watchlist')
        .send({ tmdbId: 1396 });
      const entryId = addRes.body.id;

      const res = await request(app)
        .put(`/api/watchlist/${entryId}/episode`)
        .send({ season: 'abc', episode: 1 });

      expect(res.status).toBe(400);
    });

    it('rejects zero episode', async () => {
      const addRes = await request(app)
        .post('/api/watchlist')
        .send({ tmdbId: 1396 });
      const entryId = addRes.body.id;

      const res = await request(app)
        .put(`/api/watchlist/${entryId}/episode`)
        .send({ season: 1, episode: 0 });

      expect(res.status).toBe(400);
    });
  });

  describe('invalid ID handling', () => {
    it('returns 400 for non-numeric ID on delete', async () => {
      const res = await request(app).delete('/api/watchlist/notanumber');
      expect(res.status).toBe(400);
    });

    it('returns 400 for non-numeric ID on promote', async () => {
      const res = await request(app).post('/api/watchlist/notanumber/promote');
      expect(res.status).toBe(400);
    });

    it('returns 400 for non-numeric ID on finish', async () => {
      const res = await request(app).post('/api/watchlist/notanumber/finish');
      expect(res.status).toBe(400);
    });

    it('returns 400 for non-numeric ID on demote', async () => {
      const res = await request(app).post('/api/watchlist/notanumber/demote');
      expect(res.status).toBe(400);
    });

    it('returns 400 for non-numeric ID on days', async () => {
      const res = await request(app)
        .put('/api/watchlist/notanumber/days')
        .send({ days: [1] });
      expect(res.status).toBe(400);
    });

    it('returns 400 for non-numeric ID on episode', async () => {
      const res = await request(app)
        .put('/api/watchlist/notanumber/episode')
        .send({ season: 1, episode: 1 });
      expect(res.status).toBe(400);
    });
  });

  describe('POST /api/watchlist/:id/finish', () => {
    it('marks show as finished', async () => {
      // Add and promote a show
      const addRes = await request(app)
        .post('/api/watchlist')
        .send({ tmdbId: 1396 });
      const entryId = addRes.body.id;

      await request(app).post(`/api/watchlist/${entryId}/promote`);

      // Finish it
      const res = await request(app)
        .post(`/api/watchlist/${entryId}/finish`);

      expect(res.status).toBe(200);
      expect(res.body.finishedEntry.status).toBe('finished');
    });

    it('returns null promotedEntry (user picks manually)', async () => {
      // Add two shows
      const add1 = await request(app)
        .post('/api/watchlist')
        .send({ tmdbId: 1396 });
      await request(app)
        .post('/api/watchlist')
        .send({ tmdbId: 60059 });

      // Promote first one
      await request(app).post(`/api/watchlist/${add1.body.id}/promote`);

      // Finish it - should NOT auto-promote (user picks manually)
      const res = await request(app)
        .post(`/api/watchlist/${add1.body.id}/finish`);

      expect(res.status).toBe(200);
      expect(res.body.promotedEntry).toBeNull();
    });
  });
});

describe('Bulk endpoints', () => {
  beforeEach(async () => {
    // Clean the tables this suite touches
    await prisma.rotationMember.deleteMany();
    await prisma.rotationGroup.deleteMany();
    await prisma.showDayAssignment.deleteMany();
    await prisma.watchlistEntry.deleteMany();
    await prisma.show.deleteMany();
  });

  async function seedShow(tmdbId: number, title: string, status = 'queued') {
    const show = await prisma.show.create({
      data: { tmdbId, title, genres: '[]', totalSeasons: 1, totalEpisodes: 10, ...seasonData({ 1: 10 }), episodeRuntime: 30, status: 'Ended' },
    });
    return prisma.watchlistEntry.create({ data: { showId: show.id, status } });
  }

  it('POST /api/watchlist/bulk/promote flips multiple queued entries to watching, no day assignments created', async () => {
    const a = await seedShow(801, 'BP A');
    const b = await seedShow(802, 'BP B');
    const r = await request(app).post('/api/watchlist/bulk/promote').send({ entryIds: [a.id, b.id] });
    expect(r.status).toBe(200);
    expect(r.body.promoted.sort()).toEqual([a.id, b.id].sort());

    const updated = await prisma.watchlistEntry.findMany({
      where: { id: { in: [a.id, b.id] } },
      include: { dayAssignments: true },
    });
    for (const e of updated) {
      expect(e.status).toBe('watching');
      expect(e.dayAssignments).toEqual([]);
    }
  });

  it('POST /api/watchlist/bulk/demote moves to queued and clears day assignments', async () => {
    const a = await seedShow(811, 'BD A', 'watching');
    await prisma.showDayAssignment.create({ data: { watchlistEntryId: a.id, dayOfWeek: 1 } });

    const r = await request(app).post('/api/watchlist/bulk/demote').send({ entryIds: [a.id] });
    expect(r.status).toBe(200);
    expect(r.body.demoted).toEqual([a.id]);

    const updated = await prisma.watchlistEntry.findUnique({
      where: { id: a.id },
      include: { dayAssignments: true },
    });
    expect(updated!.status).toBe('queued');
    expect(updated!.dayAssignments).toEqual([]);
  });

  it('POST /api/watchlist/bulk/remove deletes multiple entries', async () => {
    const a = await seedShow(821, 'BR A');
    const b = await seedShow(822, 'BR B');
    const r = await request(app).post('/api/watchlist/bulk/remove').send({ entryIds: [a.id, b.id] });
    expect(r.status).toBe(200);
    expect(r.body.removed.sort()).toEqual([a.id, b.id].sort());

    const remaining = await prisma.watchlistEntry.findMany({ where: { id: { in: [a.id, b.id] } } });
    expect(remaining).toEqual([]);
  });

  it('POST /api/watchlist/bulk/rotation/:rotationId adds members, skipping duplicates', async () => {
    const a = await seedShow(831, 'BRot A');
    const b = await seedShow(832, 'BRot B');
    const group = await prisma.rotationGroup.create({ data: { name: 'BulkTarget' } });
    // pre-add b so it should be skipped as a duplicate
    await prisma.rotationMember.create({ data: { rotationGroupId: group.id, watchlistEntryId: b.id, order: 0 } });

    const r = await request(app)
      .post(`/api/watchlist/bulk/rotation/${group.id}`)
      .send({ entryIds: [a.id, b.id] });
    expect(r.status).toBe(200);
    expect(r.body.added).toEqual([a.id]);
    expect(r.body.skipped).toEqual([b.id]);

    const members = await prisma.rotationMember.findMany({ where: { rotationGroupId: group.id } });
    expect(members.length).toBe(2);
  });

  it('returns 400 for missing or empty entryIds', async () => {
    const r1 = await request(app).post('/api/watchlist/bulk/promote').send({});
    expect(r1.status).toBe(400);
    const r2 = await request(app).post('/api/watchlist/bulk/promote').send({ entryIds: [] });
    expect(r2.status).toBe(400);
  });
});
