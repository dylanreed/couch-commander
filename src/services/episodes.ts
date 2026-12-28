// ABOUTME: Finds the next episode of a show from the episode count of each season.
// ABOUTME: Keeps season counts from TMDB in the database so planning needs few requests.

import { prisma } from '../lib/db';
import type { Show } from '@prisma/client';
import { getShowSeasons, isEpisodeAvailable } from './tmdb';

export interface EpisodeRef {
  season: number;
  episode: number;
}

// atEnd means that TMDB lists no episode at this position or after it. The
// position then names the episode that would come next in the last season.
export interface Position extends EpisodeRef {
  atEnd: boolean;
}

// Season number -> episode count. Specials (season 0) are never included.
export type SeasonCounts = Record<number, number>;

export interface SeasonInfo {
  counts: SeasonCounts;
  ended: boolean;
}

const HOUR_MS = 60 * 60 * 1000;
const RUNNING_MAX_AGE_MS = 24 * HOUR_MS;
const ENDED_MAX_AGE_MS = 7 * 24 * HOUR_MS;

export function compareEpisodes(a: EpisodeRef, b: EpisodeRef): number {
  return a.season - b.season || a.episode - b.episode;
}

function isListed(counts: SeasonCounts, { season, episode }: EpisodeRef): boolean {
  return episode <= (counts[season] ?? 0);
}

// Returns the position itself when it exists, else the first episode of the
// next listed season. A position past the last season stays where it is, so it
// picks up both episodes added to that season and a season that follows it.
export function resolvePosition(counts: SeasonCounts, at: EpisodeRef): Position {
  const { season, episode } = at;
  if (isListed(counts, at)) return { season, episode, atEnd: false };

  const laterSeasons = Object.keys(counts).map(Number).filter((n) => n > season);
  if (laterSeasons.length === 0) return { season, episode, atEnd: true };
  return { season: Math.min(...laterSeasons), episode: 1, atEnd: false };
}

export function episodeAfter(counts: SeasonCounts, at: EpisodeRef): Position {
  return resolvePosition(counts, { season: at.season, episode: at.episode + 1 });
}

function hasEnded(status: string): boolean {
  return status === 'Ended' || status === 'Canceled';
}

// Throws when the stored counts are missing or old and TMDB gives no answer,
// so that callers never act on a guess.
export async function getSeasonInfo(
  show: Show,
  maxAge = hasEnded(show.status) ? ENDED_MAX_AGE_MS : RUNNING_MAX_AGE_MS
): Promise<SeasonInfo> {
  if (show.seasonCounts && show.seasonsCheckedAt && Date.now() - show.seasonsCheckedAt.getTime() < maxAge) {
    return { counts: JSON.parse(show.seasonCounts), ended: hasEnded(show.status) };
  }

  const { seasonCounts, ...details } = await getShowSeasons(show.tmdbId);
  if (Object.keys(seasonCounts).length === 0) {
    throw new Error('TMDB lists no season with episodes');
  }
  await prisma.show.update({
    where: { id: show.id },
    data: { ...details, seasonCounts: JSON.stringify(seasonCounts), seasonsCheckedAt: new Date() },
  });
  return { counts: seasonCounts, ended: hasEnded(details.status) };
}

// Season data for moving a show past a watched episode. Moving can finish a
// show, so the data is never older than a day, even for ended shows. Throws
// when TMDB does not list the episode: the show may be numbered differently.
export async function getSeasonInfoWith(show: Show, watched: EpisodeRef): Promise<SeasonInfo> {
  const stored = await getSeasonInfo(show, RUNNING_MAX_AGE_MS);
  if (isListed(stored.counts, watched)) return stored;
  const current = await getSeasonInfo(show, 0);
  if (isListed(current.counts, watched)) return current;
  throw new Error(`TMDB does not list S${watched.season}E${watched.episode}`);
}

export type SeasonLookup = (show: Show) => Promise<SeasonInfo | null>;

// Remembers the answer for each show, so one planning run asks TMDB at most
// once per show. The answer is null when the season counts are not known.
export function createSeasonLookup(): SeasonLookup {
  const known = new Map<number, Promise<SeasonInfo | null>>();
  return (show) => {
    let info = known.get(show.id);
    if (!info) {
      info = getSeasonInfo(show).catch((error) => {
        console.warn(`No season data for "${show.title}": ${(error as Error).message}`);
        return null;
      });
      known.set(show.id, info);
    }
    return info;
  };
}

// Availability of the episode at a saved position. A show that waits after its
// last season is checked at the first episode of the next season once listed.
export async function isPositionAvailable(show: Show, at: EpisodeRef) {
  const info = await createSeasonLookup()(show);
  const position = info ? resolvePosition(info.counts, at) : at;
  return isEpisodeAvailable(show.tmdbId, position.season, position.episode);
}
