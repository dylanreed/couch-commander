// ABOUTME: Pure rotation-group pick and finish logic.
// ABOUTME: Used by the scheduler to decide which show plays next in a rotating slot.

import { prisma } from '../lib/db';
import type { RotationMember } from '@prisma/client';
import { createSeasonLookup, resolvePosition, type Position, type SeasonLookup } from './episodes';
import { isEpisodeAvailable } from './tmdb';

/**
 * Returns the next-due RotationMember for a group, or null if no eligible
 * member exists.  "Next-due" = lowest count of ScheduledEpisode rows already
 * tagged with this group + member, then lowest member.order as a tiebreak.
 *
 * Filters out:
 *   - members with finished=true
 *   - members whose underlying WatchlistEntry has active=false
 *   - members whose show has no episodes left to plan (and marks them finished
 *     when the show has ended and every episode was watched)
 *   - members of returning shows whose next episode has not aired
 *
 * `planned` holds positions the scheduler has already moved forward in its
 * current run, by watchlist entry id.
 */
export async function pickNextMember(
  rotationGroupId: number,
  lookup: SeasonLookup = createSeasonLookup(),
  planned: Map<number, Position> = new Map()
): Promise<RotationMember | null> {
  const members = await prisma.rotationMember.findMany({
    where: { rotationGroupId },
    include: { watchlistEntry: { include: { show: true } } },
    orderBy: { order: 'asc' },
  });

  type Candidate = { member: RotationMember; count: number; isReady: () => Promise<boolean> };
  const candidates: Candidate[] = [];

  for (const member of members) {
    if (member.finished) continue;
    if (!member.watchlistEntry.active) continue;

    const entry = member.watchlistEntry;
    const show = entry.show;
    const saved = { season: entry.currentSeason, episode: entry.currentEpisode };
    const info = await lookup(show);
    const position = info ? resolvePosition(info.counts, saved) : { ...saved, atEnd: false };
    if (position.atEnd) {
      if (info?.ended) {
        await prisma.rotationMember.update({
          where: { id: member.id },
          data: { finished: true },
        });
      }
      continue;
    }

    const next = planned.get(entry.id) ?? position;
    if (next.atEnd) continue;

    // A skipped episode was not watched, so it does not use up a turn.
    const count = await prisma.scheduledEpisode.count({
      where: { rotationGroupId, showId: show.id, status: { not: 'skipped' } },
    });

    candidates.push({
      member,
      count,
      isReady: async () =>
        show.status !== 'Returning Series' ||
        (await isEpisodeAvailable(show.tmdbId, next.season, next.episode)).available,
    });
  }

  candidates.sort((a, b) => {
    if (a.count !== b.count) return a.count - b.count;
    return a.member.order - b.member.order;
  });

  for (const candidate of candidates) {
    if (await candidate.isReady()) return candidate.member;
  }
  return null;
}

/**
 * Inspects a single member's show progress and flips finished=true if the
 * show has been completed.  Useful from external triggers (e.g., manual finish).
 */
export async function markFinishedIfNoEpisodesLeft(memberId: number): Promise<void> {
  const member = await prisma.rotationMember.findUnique({
    where: { id: memberId },
    include: { watchlistEntry: { include: { show: true } } },
  });
  if (!member) return;
  const entry = member.watchlistEntry;
  const info = await createSeasonLookup()(entry.show);
  if (!info?.ended || member.finished) return;
  const { atEnd } = resolvePosition(info.counts, { season: entry.currentSeason, episode: entry.currentEpisode });
  if (atEnd) {
    await prisma.rotationMember.update({ where: { id: memberId }, data: { finished: true } });
  }
}
