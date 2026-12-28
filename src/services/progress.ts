// ABOUTME: Moves watchlist entries forward when episodes have been watched.
// ABOUTME: Shared by the daily check-in and the Plex sync.

import { prisma } from '../lib/db';
import type { Prisma } from '@prisma/client';
import { compareEpisodes, episodeAfter, getSeasonInfoWith, type EpisodeRef } from './episodes';
import { refreshSchedule, withScheduleLock } from './scheduler';
import type { WatchlistEntryWithShow } from './watchlist';

// viewedAt is known when Plex reports the episode. The check-in names the
// scheduled rows itself, so it leaves viewedAt out.
export type WatchedEpisode = EpisodeRef & { viewedAt?: Date };

function currentPosition(entry: WatchlistEntryWithShow): EpisodeRef {
  return { season: entry.currentSeason, episode: entry.currentEpisode };
}

export function latestEpisode(episodes: EpisodeRef[]): EpisodeRef {
  return episodes.reduce((latest, e) => (compareEpisodes(e, latest) > 0 ? e : latest));
}

// Puts an entry at the episode after `latest`. Episodes with a viewing time are
// marked watched on the schedule, on that day and on earlier days. Returns
// false, and changes nothing, when the entry is no longer as it was read.
// Throws when the next episode cannot be found.
export async function moveEntryPast(
  entry: WatchlistEntryWithShow,
  latest: EpisodeRef,
  watched: WatchedEpisode[] = []
): Promise<boolean> {
  const { counts, ended } = await getSeasonInfoWith(entry.show, latest);
  const next = episodeAfter(counts, latest);
  const finished = next.atEnd && ended;

  return withScheduleLock(() =>
    prisma.$transaction(async (tx) => {
      const moved = await tx.watchlistEntry.updateMany({
        where: {
          id: entry.id,
          currentSeason: entry.currentSeason,
          currentEpisode: entry.currentEpisode,
          status: entry.status,
        },
        data: {
          currentSeason: next.season,
          currentEpisode: next.episode,
          ...(finished ? { status: 'finished' } : {}),
        },
      });
      if (moved.count === 0) return false;

      if (finished) await removeFromPlanning(tx, entry.id);
      for (const { season, episode, viewedAt } of watched) {
        if (!viewedAt) continue;
        await tx.scheduledEpisode.updateMany({
          where: {
            showId: entry.showId,
            season,
            episode,
            status: 'pending',
            scheduleDay: { date: { lte: viewedAt } },
          },
          data: { status: 'watched' },
        });
      }
      return true;
    })
  );
}

async function removeFromPlanning(tx: Prisma.TransactionClient, entryId: number): Promise<void> {
  await tx.showDayAssignment.deleteMany({ where: { watchlistEntryId: entryId } });
  await tx.rotationMember.updateMany({ where: { watchlistEntryId: entryId }, data: { finished: true } });
}

// Records watched episodes of one show. Episodes before the current position
// change nothing, nor do views from before the entry's sync time, which a
// manual change may have set just now. Returns whether the entry moved.
export async function recordWatched(entryId: number, episodes: WatchedEpisode[]): Promise<boolean> {
  const entry = await prisma.watchlistEntry.findUnique({ where: { id: entryId }, include: { show: true } });
  if (!entry) return false;

  const { plexSyncedAt } = entry;
  const watched = episodes.filter(
    (e) =>
      compareEpisodes(e, currentPosition(entry)) >= 0 &&
      !(e.viewedAt && plexSyncedAt && e.viewedAt < plexSyncedAt)
  );
  if (watched.length === 0) return false;

  const moved = await moveEntryPast(entry, latestEpisode(watched), watched);
  if (!moved) throw new Error('the show changed at the same time');
  return true;
}

export type CheckinStatus = 'watched' | 'skipped';

export interface CheckinResult {
  failedTitles: string[];
  missingCount: number;
}

// Saves a check-in. A skipped episode leaves the position alone, so it is
// scheduled again. When a show cannot be moved, its episodes stay pending and
// the check-in asks about them again.
export async function checkIn(updates: Map<number, CheckinStatus>): Promise<CheckinResult> {
  const rows = await prisma.scheduledEpisode.findMany({
    where: { id: { in: [...updates.keys()] } },
    include: { show: { include: { watchlistEntries: true } } },
  });
  const failedTitles: string[] = [];

  for (const showId of new Set(rows.map((row) => row.showId))) {
    const showRows = rows.filter((row) => row.showId === showId);
    const watched = showRows.filter((row) => updates.get(row.id) === 'watched');
    const { title, watchlistEntries } = showRows[0].show;

    let savedRows = showRows;
    if (watched.length > 0 && watchlistEntries.length > 0) {
      try {
        await recordWatched(watchlistEntries[0].id, watched);
      } catch (error) {
        console.error(`Check-in could not move "${title}": ${(error as Error).message}`);
        failedTitles.push(title);
        savedRows = showRows.filter((row) => !watched.includes(row));
      }
    }
    for (const row of savedRows) {
      await prisma.scheduledEpisode.updateMany({
        where: { id: row.id },
        data: { status: updates.get(row.id) },
      });
    }
  }

  await refreshSchedule();
  return { failedTitles, missingCount: updates.size - rows.length };
}
