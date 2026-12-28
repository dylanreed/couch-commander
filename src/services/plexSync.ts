// ABOUTME: Polls Plex for watched episodes and moves matching watchlist entries forward.
// ABOUTME: Keeps what Plex holds in memory, so pages can link to it without a request.

import { prisma } from '../lib/db';
import { compareEpisodes, type EpisodeRef } from './episodes';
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
import type { WatchlistEntryWithShow } from './watchlist';

const DEFAULT_SYNC_MINUTES = 5;
const MAX_SYNC_MINUTES = 24 * 60;
// Views are read again this far back, in case the clocks of Plex and this app
// differ. Reading a view twice changes nothing.
const CLOCK_MARGIN_MS = 2 * 60_000;
const MAX_MISSED_ANSWERS = 2;

let machineIdentifier: string | null = null;
let showsByTmdbId = new Map<number, PlexShow[]>();
// Plex key of each episode, by show key. Read again when the episode count changes.
const episodeKeys = new Map<string, { episodeCount: number; keys: Map<string, string> }>();

// Watchlist entries whose last try failed, the one tried longest ago first
const failedEntryIds = new Set<number>();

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

interface RecentViews {
  watched: WatchedEpisode[];
  // Time of the oldest episode that is still in progress, if any
  inProgressAt: Date | null;
  askedPlex: boolean;
}

// What was viewed of one show since its last sync. Asks Plex for the episode
// list only when the show was viewed since then or its episodes changed.
async function readRecentViews(entry: SyncEntry, shows: PlexShow[], signal: AbortSignal): Promise<RecentViews> {
  const since = entry.plexSyncedAt;
  const position = { season: entry.currentSeason, episode: entry.currentEpisode };
  const views: RecentViews = { watched: [], inProgressAt: null, askedPlex: false };
  for (const show of shows) {
    const wasViewed = show.lastViewedAt ? show.lastViewedAt >= since : show.watchedCount > 0;
    if (!wasViewed && episodeKeys.get(show.ratingKey)?.episodeCount === show.episodeCount) continue;

    const episodes = await fetchEpisodes(show.ratingKey, signal);
    rememberEpisodes(show, episodes);
    views.askedPlex = true;
    for (const { season, episode, watched, inProgress, viewedAt } of episodes) {
      if (!viewedAt || viewedAt < since || compareEpisodes({ season, episode }, position) < 0) continue;
      if (watched) views.watched.push({ season, episode, viewedAt });
      if (inProgress && !(views.inProgressAt && views.inProgressAt < viewedAt)) views.inProgressAt = viewedAt;
    }
  }
  return views;
}

type SyncEntry = WatchlistEntryWithShow & { plexSyncedAt: Date };

// Entries to sync, each with the time from which views count. Nothing before
// the first connection counts, nor before the show was added to the watchlist.
async function loadEntries(startedAt: Date): Promise<SyncEntry[]> {
  const { plexSyncedAt: lastSyncedAt } = await getSettings();
  if (!lastSyncedAt) {
    await prisma.watchlistEntry.updateMany({ data: { plexSyncedAt: startedAt } });
    await updateSettings({ plexSyncedAt: startedAt });
  }

  const entries = await prisma.watchlistEntry.findMany({
    where: { status: { not: 'dropped' } },
    include: { show: true },
  });
  const ready: SyncEntry[] = [];
  for (const entry of entries) {
    let { plexSyncedAt } = entry;
    if (!plexSyncedAt) {
      plexSyncedAt = new Date(Math.max(entry.createdAt.getTime(), (lastSyncedAt ?? startedAt).getTime()));
      await prisma.watchlistEntry.updateMany({
        where: { id: entry.id, plexSyncedAt: null },
        data: { plexSyncedAt },
      });
    }
    ready.push({ ...entry, plexSyncedAt });
  }
  // Shows that failed go last, so they cannot keep others waiting
  const byId = new Map(ready.map((entry) => [entry.id, entry]));
  const failed: SyncEntry[] = [];
  for (const id of failedEntryIds) {
    const entry = byId.get(id);
    if (entry) failed.push(entry);
    else failedEntryIds.delete(id);
  }
  return [...ready.filter((entry) => !failedEntryIds.has(entry.id)), ...failed];
}

// Only moves times forward: a later time was set by a manual change.
async function saveSyncTimes(times: Map<number, Date>): Promise<void> {
  const idsByTime = new Map<number, number[]>();
  for (const [id, time] of times) {
    idsByTime.set(time.getTime(), [...(idsByTime.get(time.getTime()) ?? []), id]);
  }
  for (const [time, ids] of idsByTime) {
    const plexSyncedAt = new Date(time);
    await prisma.watchlistEntry.updateMany({
      where: { id: { in: ids }, plexSyncedAt: { lt: plexSyncedAt } },
      data: { plexSyncedAt },
    });
  }
}

async function runSync(signal: AbortSignal): Promise<void> {
  // Plex stores whole seconds. Taking the start of the run means that a view
  // during the run is found by the next one.
  const startedAt = new Date(Math.floor(Date.now() / 1000) * 1000);
  const syncedUntil = new Date(startedAt.getTime() - CLOCK_MARGIN_MS);

  machineIdentifier ??= await fetchMachineIdentifier(signal);
  showsByTmdbId = await fetchShowsByTmdbId(signal);

  const entries = await loadEntries(startedAt);
  const syncTimes = new Map<number, Date>();
  const failures: string[] = [];
  let missedAnswers = 0; // In a row
  let moved = false;
  try {
    for (const entry of entries) {
      try {
        const views = await readRecentViews(entry, showsByTmdbId.get(entry.show.tmdbId) ?? [], signal);
        if (views.askedPlex) missedAnswers = 0;
        if (views.watched.length > 0 && (await recordWatched(entry.id, views.watched))) moved = true;
        // An episode in progress stays in view, so that its end is not missed
        const { inProgressAt } = views;
        syncTimes.set(entry.id, inProgressAt && inProgressAt < syncedUntil ? inProgressAt : syncedUntil);
        failedEntryIds.delete(entry.id);
      } catch (error) {
        if (signal.aborted) throw error;
        if (error instanceof PlexError && error.scope === 'server') throw error;
        failures.push(`${entry.show.title}: ${(error as Error).message}`);
        failedEntryIds.delete(entry.id);
        failedEntryIds.add(entry.id);
        if (error instanceof PlexError && error.scope === 'noAnswer') {
          missedAnswers++;
          if (missedAnswers === MAX_MISSED_ANSWERS) throw new Error(failures.join('; '));
        } else if (error instanceof PlexError) {
          missedAnswers = 0;
        }
      }
    }
  } finally {
    await saveSyncTimes(syncTimes);
    if (moved) await refreshSchedule();
  }

  await updateSettings({ plexSyncedAt: startedAt });
  if (failures.length > 0) throw new Error(failures.join('; '));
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
  failedEntryIds.clear();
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
