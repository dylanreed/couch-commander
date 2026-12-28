// ABOUTME: Shared fixtures for tests that need shows with known season lengths.
// ABOUTME: Seeds season data as already checked, so no TMDB request is needed.

import { prisma } from '../lib/db';

export function seasonData(counts: Record<number, number>) {
  return { seasonCounts: JSON.stringify(counts), seasonsCheckedAt: new Date() };
}

export async function clearDatabase(): Promise<void> {
  await prisma.scheduledEpisode.deleteMany();
  await prisma.scheduleDay.deleteMany();
  await prisma.dayGenrePreference.deleteMany();
  await prisma.rotationDayAssignment.deleteMany();
  await prisma.rotationMember.deleteMany();
  await prisma.rotationGroup.deleteMany();
  await prisma.showDayAssignment.deleteMany();
  await prisma.watchlistEntry.deleteMany();
  await prisma.show.deleteMany();
  await prisma.settings.deleteMany();
}

interface SeedOptions {
  tmdbId: number;
  title?: string;
  counts?: Record<number, number>;
  showStatus?: string;
  status?: string;
  season?: number;
  episode?: number;
  runtime?: number;
  plexSyncedAt?: Date;
}

export async function seedEntry(options: SeedOptions) {
  const counts = options.counts ?? { 1: 3, 2: 4 };
  const show = await prisma.show.create({
    data: {
      tmdbId: options.tmdbId,
      title: options.title ?? `Show ${options.tmdbId}`,
      genres: '[]',
      totalSeasons: Object.keys(counts).length,
      totalEpisodes: Object.values(counts).reduce((a, b) => a + b, 0),
      episodeRuntime: options.runtime ?? 30,
      status: options.showStatus ?? 'Ended',
      ...seasonData(counts),
    },
  });
  const entry = await prisma.watchlistEntry.create({
    data: {
      showId: show.id,
      status: options.status ?? 'watching',
      currentSeason: options.season ?? 1,
      currentEpisode: options.episode ?? 1,
      plexSyncedAt: options.plexSyncedAt,
    },
  });
  return { show, entry };
}

export function startOfDay(offsetDays = 0): Date {
  const day = new Date();
  day.setHours(0, 0, 0, 0);
  day.setDate(day.getDate() + offsetDays);
  return day;
}

export async function scheduleEpisode(
  date: Date,
  showId: number,
  season: number,
  episode: number,
  extra: { status?: string; rotationGroupId?: number } = {}
) {
  const day = await prisma.scheduleDay.upsert({
    where: { date },
    update: {},
    create: { date, plannedMinutes: 120 },
  });
  return prisma.scheduledEpisode.create({
    data: { scheduleDayId: day.id, showId, season, episode, runtime: 30, ...extra },
  });
}
