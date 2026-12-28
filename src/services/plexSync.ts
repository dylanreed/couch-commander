// ABOUTME: Polls Plex for watched episodes and moves matching watchlist entries forward.
// ABOUTME: Keeps what Plex holds in memory, so pages can link to it without a request.

import { prisma } from '../lib/db';
import type { EpisodeRef } from './episodes';
import {
  fetchEpisodes,
  fetchMachineIdentifier,
  fetchShowsByTmdbId,
  isPlexConfigured,
  PlexError,
  type PlexEpisode,
  type PlexShow,
} from './plex';
import { recordWatched, type WatchedEpisode } from './progress';
import { refreshSchedule } from './scheduler';
import { getSettings, updateSettings } from './settings';

const DEFAULT_SYNC_MINUTES = 5;
const MAX_SYNC_MINUTES = 24 * 60;

let machineIdentifier: string | null = null;
let showsByTmdbId = new Map<number, PlexShow[]>();
// Plex key of each episode, by show key. Read again when the episode count changes.
const episodeKeys = new Map<string, { episodeCount: number; keys: Map<string, string> }>();

let lastError: { message: string; at: Date } | null = null;
let currentRun: Promise<void> | null = null;
let timer: NodeJS.Timeout | undefined;
let stopping = new AbortController();

function episodeId({ season, episode }: EpisodeRef): string {
  return `${season}:${episode}`;
}

function rememberEpisodes(show: PlexShow, episodes: PlexEpisode[]): void {
  episodeKeys.set(show.ratingKey, {
    episodeCount: show.episodeCount,
    keys: new Map(episodes.map((e) => [episodeId(e), e.ratingKey])),
  });
}

// Watched episodes of one show since the last sync. Asks Plex for the episode
// list only when the show was viewed since then or its episodes changed.
async function viewedSince(since: Date | null, shows: PlexShow[], signal: AbortSignal): Promise<WatchedEpisode[]> {
  const viewed: WatchedEpisode[] = [];
  for (const show of shows) {
    const wasViewed =
      since !== null && show.watchedCount > 0 && !(show.lastViewedAt && show.lastViewedAt < since);
    if (!wasViewed && episodeKeys.get(show.ratingKey)?.episodeCount === show.episodeCount) continue;

    const episodes = await fetchEpisodes(show.ratingKey, signal);
    rememberEpisodes(show, episodes);
    if (!since) continue;
    for (const { season, episode, watched, viewedAt } of episodes) {
      if (watched && viewedAt && viewedAt >= since) viewed.push({ season, episode, viewedAt });
    }
  }
  return viewed;
}

async function runSync(signal: AbortSignal): Promise<void> {
  // Plex stores whole seconds. Taking the start of the run means that a view
  // during the run is found by the next one.
  const startedAt = new Date(Math.floor(Date.now() / 1000) * 1000);
  const { plexSyncedAt } = await getSettings();

  machineIdentifier ??= await fetchMachineIdentifier(signal);
  showsByTmdbId = await fetchShowsByTmdbId(signal);

  const entries = await prisma.watchlistEntry.findMany({
    where: { status: { not: 'dropped' } },
    include: { show: true },
  });

  const failures: string[] = [];
  let moved = false;
  try {
    for (const entry of entries) {
      try {
        const viewed = await viewedSince(plexSyncedAt, showsByTmdbId.get(entry.show.tmdbId) ?? [], signal);
        if (viewed.length > 0 && (await recordWatched(entry.id, viewed))) moved = true;
      } catch (error) {
        if (error instanceof PlexError && !error.oneRequest) throw error;
        failures.push(`${entry.show.title}: ${(error as Error).message}`);
      }
    }
  } finally {
    if (moved) await refreshSchedule();
  }

  if (failures.length > 0) throw new Error(failures.join('; '));
  await updateSettings({ plexSyncedAt: startedAt });
}

// Runs one sync, or joins the one that is already running. Never throws.
export function syncPlex(): Promise<void> {
  if (!isPlexConfigured()) return Promise.resolve();
  const { signal } = stopping;
  currentRun ??= runSync(signal)
    .then(() => { lastError = null; })
    .catch((error: Error) => {
      if (signal.aborted) return;
      // Database errors span several lines; the last one says what happened
      const message = error.message.trim().split('\n').pop()!;
      // One line for as long as the same problem lasts
      if (lastError?.message !== message) console.error(`Plex sync failed: ${message}`);
      lastError = { message, at: new Date() };
    })
    .finally(() => { currentRun = null; });
  return currentRun;
}

function getSyncMinutes(): number {
  const minutes = Number(process.env.PLEX_SYNC_MINUTES);
  return minutes > 0 ? Math.min(minutes, MAX_SYNC_MINUTES) : DEFAULT_SYNC_MINUTES;
}

// Syncs now, and again some minutes after each run has ended.
export function startPlexSync(): void {
  if (!isPlexConfigured()) return;
  const { signal } = stopping;
  const run = async () => {
    await syncPlex();
    if (!signal.aborted) timer = setTimeout(run, getSyncMinutes() * 60_000);
  };
  void run();
}

// Stops the timer, cancels open requests, waits for the run to end, and
// forgets what was read from Plex.
export async function stopPlexSync(): Promise<void> {
  clearTimeout(timer);
  stopping.abort();
  await currentRun;
  stopping = new AbortController();
  machineIdentifier = null;
  showsByTmdbId = new Map();
  episodeKeys.clear();
  lastError = null;
}

export async function getPlexStatus() {
  const { plexSyncedAt } = await getSettings();
  return { connected: isPlexConfigured(), lastSyncedAt: plexSyncedAt, lastError };
}

// Address that opens the episode in Plex, or the show when Plex does not have
// the episode. Null when the show is not in Plex.
export function plexLink(tmdbId: number, at: EpisodeRef): string | null {
  const shows = showsByTmdbId.get(tmdbId);
  if (!isPlexConfigured() || !machineIdentifier || !shows) return null;
  const episodeKey = shows.map((show) => episodeKeys.get(show.ratingKey)?.keys.get(episodeId(at))).find(Boolean);
  const key = encodeURIComponent(`/library/metadata/${episodeKey ?? shows[0].ratingKey}`);
  return `https://app.plex.tv/desktop/#!/server/${encodeURIComponent(machineIdentifier)}/details?key=${key}`;
}
