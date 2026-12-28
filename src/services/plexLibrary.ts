// ABOUTME: Lists the shows in Plex that are not on the watchlist and adds the ones the user picks.
// ABOUTME: An added show starts at the episode after the latest one watched in Plex.

import { prisma } from '../lib/db';
import { episodeAfter, getSeasonInfoWith, type EpisodeRef } from './episodes';
import { fetchShowsByTmdbId, type PlexShow } from './plex';
import { fetchAllEpisodes } from './plexCatchUp';
import { latestEpisode } from './progress';
import { cacheShow } from './showCache';
import { addToWatchlist } from './watchlist';
import type { Show } from '@prisma/client';

const SHOWS_AT_ONCE = 6;
const MAX_WAIT_MS = 90_000;
const FIRST_EPISODE: EpisodeRef = { season: 1, episode: 1 };

export interface AddableShow {
  tmdbId: number;
  title: string;
  year: number | null;
  watchedCount: number;
  episodeCount: number;
  shows: PlexShow[]; // One for each library section that has the show
}

export interface AddResult {
  added: string[];
  addedFromStart: string[]; // The place in Plex could not be matched
  failed: string[];
}

export async function listAddable(signal = AbortSignal.timeout(MAX_WAIT_MS)): Promise<AddableShow[]> {
  const byTmdbId = await fetchShowsByTmdbId(signal);
  const entries = await prisma.watchlistEntry.findMany({ select: { show: { select: { tmdbId: true } } } });
  // By Plex key, so that a part of a show on the watchlist counts for the whole
  const listedKeys = new Set(entries.flatMap(({ show }) => byTmdbId.get(show.tmdbId) ?? []).map((s) => s.ratingKey));

  const addable: AddableShow[] = [];
  for (const [tmdbId, shows] of byTmdbId) {
    if (shows.some((show) => show.part || listedKeys.has(show.ratingKey))) continue;
    const { title, year, watchedCount, episodeCount } = shows[0];
    addable.push({ tmdbId, title, year, watchedCount, episodeCount, shows });
  }
  return addable.sort((a, b) => a.title.localeCompare(b.title));
}

// The episode after the latest watched one. A show that has ended and was
// watched to its end starts again. Null when TMDB numbers the show differently.
async function findStart(show: Show, plexShows: PlexShow[], signal: AbortSignal): Promise<EpisodeRef | null> {
  const viewed = plexShows.filter((s) => s.watchedCount > 0);
  const watched = (await fetchAllEpisodes(viewed, signal)).filter((e) => e.watched);
  if (watched.length === 0) return FIRST_EPISODE;
  try {
    const latest = latestEpisode(watched);
    const { counts, ended } = await getSeasonInfoWith(show, latest);
    const next = episodeAfter(counts, latest);
    return next.atEnd && ended ? FIRST_EPISODE : next;
  } catch {
    return null;
  }
}

export async function addFromPlex(tmdbIds: number[]): Promise<AddResult> {
  const signal = AbortSignal.timeout(MAX_WAIT_MS);
  const picked = (await listAddable(signal)).filter((show) => tmdbIds.includes(show.tmdbId));
  const result: AddResult = { added: [], addedFromStart: [], failed: [] };

  async function add({ tmdbId, title, shows }: AddableShow): Promise<void> {
    try {
      const show = await cacheShow(tmdbId);
      const start = await findStart(show, shows, signal);
      const { season, episode } = start ?? FIRST_EPISODE;
      await addToWatchlist(show.id, { startSeason: season, startEpisode: episode });
      (start ? result.added : result.addedFromStart).push(show.title);
    } catch (error) {
      console.error(`Could not add "${title}" from Plex: ${(error as Error).message}`);
      result.failed.push(title);
    }
  }

  for (let i = 0; i < picked.length; i += SHOWS_AT_ONCE) {
    await Promise.all(picked.slice(i, i + SHOWS_AT_ONCE).map(add));
  }
  for (const titles of Object.values(result)) titles.sort();
  return result;
}
