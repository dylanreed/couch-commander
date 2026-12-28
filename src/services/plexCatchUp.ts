// ABOUTME: Compares watchlist positions with what was watched in Plex.
// ABOUTME: Lists the differences and applies the ones that the user picks.

import { prisma } from '../lib/db';
import { episodeAfter, getSeasonInfoWith, resolvePosition, type EpisodeRef, type Position } from './episodes';
import { fetchEpisodes, fetchShowsByTmdbId, PlexError, type PlexEpisode, type PlexShow } from './plex';
import { latestEpisode, moveEntryPast } from './progress';
import { refreshSchedule } from './scheduler';
import type { WatchlistEntryWithShow } from './watchlist';

const SHOWS_AT_ONCE = 6;
const MAX_WAIT_MS = 90_000;

export interface CatchUpRow {
  entryId: number;
  title: string;
  position: EpisodeRef;
  status: string;
  latestWatched: EpisodeRef;
  suggestion: Position;
  watchedCount: number;
  episodeCount: number;
}

export interface CatchUpList {
  rows: CatchUpRow[];
  unchecked: string[]; // Title and reason
}

export interface CatchUpChoice {
  entryId: number;
  position: EpisodeRef;
  status: string;
  latestWatched: EpisodeRef;
}

export interface CatchUpResult {
  updated: string[];
  changed: string[];
  failed: string[];
}

async function fetchAllEpisodes(shows: PlexShow[], signal: AbortSignal): Promise<PlexEpisode[]> {
  // The same show in two library sections counts each episode once
  const episodes = new Map<string, PlexEpisode>();
  for (const show of shows) {
    for (const e of await fetchEpisodes(show.ratingKey, signal)) {
      const id = `${e.season}:${e.episode}`;
      if (!episodes.get(id)?.watched) episodes.set(id, e);
    }
  }
  return [...episodes.values()];
}

// Shows that are finished here have no next episode, so there is nothing to
// catch up; dropped shows are left alone as well.
export async function listCatchUp(): Promise<CatchUpList> {
  const signal = AbortSignal.timeout(MAX_WAIT_MS);
  const byTmdbId = await fetchShowsByTmdbId(signal);
  const entries = await prisma.watchlistEntry.findMany({
    where: { status: { notIn: ['dropped', 'finished'] } },
    include: { show: true },
    orderBy: { show: { title: 'asc' } },
  });
  const unchecked: string[] = [];

  async function compare(entry: WatchlistEntryWithShow): Promise<CatchUpRow | null> {
    const shows = (byTmdbId.get(entry.show.tmdbId) ?? []).filter((show) => show.watchedCount > 0);
    if (shows.length === 0) return null;
    const episodes = await fetchAllEpisodes(shows, signal);
    const watched = episodes.filter((e) => e.watched);
    if (watched.length === 0) return null;

    const position = { season: entry.currentSeason, episode: entry.currentEpisode };
    const { season, episode } = latestEpisode(watched);
    const { counts } = await getSeasonInfoWith(entry.show, { season, episode });
    const suggestion = episodeAfter(counts, { season, episode });
    const here = resolvePosition(counts, position);
    if (here.season === suggestion.season && here.episode === suggestion.episode) return null;
    return {
      entryId: entry.id,
      title: entry.show.title,
      position,
      status: entry.status,
      latestWatched: { season, episode },
      suggestion,
      watchedCount: watched.length,
      episodeCount: episodes.length,
    };
  }

  // One show that cannot be compared does not hide the others
  async function compareOrName(entry: WatchlistEntryWithShow): Promise<CatchUpRow | null> {
    try {
      return await compare(entry);
    } catch (error) {
      if (signal.aborted || (error instanceof PlexError && error.scope === 'server')) throw error;
      unchecked.push(`${entry.show.title} (${(error as Error).message})`);
      return null;
    }
  }

  const rows: CatchUpRow[] = [];
  for (let i = 0; i < entries.length; i += SHOWS_AT_ONCE) {
    const compared = await Promise.all(entries.slice(i, i + SHOWS_AT_ONCE).map(compareOrName));
    rows.push(...compared.filter((row) => row !== null));
  }
  return { rows, unchecked: unchecked.sort() };
}

// Moves each chosen entry to the episode after the latest watched one, but only
// when it is still as the page showed it. Views from after the page was loaded
// still count in the next sync.
export async function applyCatchUp(choices: CatchUpChoice[], loadedAt: Date): Promise<CatchUpResult> {
  const result: CatchUpResult = { updated: [], changed: [], failed: [] };
  for (const { entryId, position, status, latestWatched } of choices) {
    const entry = await prisma.watchlistEntry.findUnique({ where: { id: entryId }, include: { show: true } });
    if (!entry) {
      result.changed.push('a show that was removed');
      continue;
    }
    const { title } = entry.show;
    const isSame =
      entry.currentSeason === position.season && entry.currentEpisode === position.episode && entry.status === status;
    try {
      const moved = isSame && (await moveEntryPast(entry, latestWatched));
      if (moved) {
        // Earlier views in Plex must not undo the choice
        await prisma.watchlistEntry.updateMany({
          where: {
            id: entryId,
            OR: [{ plexSyncedAt: { lt: loadedAt } }, { plexSyncedAt: null, createdAt: { lt: loadedAt } }],
          },
          data: { plexSyncedAt: loadedAt },
        });
      }
      (moved ? result.updated : result.changed).push(title);
    } catch (error) {
      console.error(`Catch-up could not move "${title}": ${(error as Error).message}`);
      result.failed.push(title);
    }
  }
  if (result.updated.length > 0) await refreshSchedule();
  return result;
}
