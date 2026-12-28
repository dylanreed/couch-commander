// ABOUTME: Read-only client for the Plex Media Server that is set by PLEX_URL and PLEX_TOKEN.
// ABOUTME: Lists shows by TMDB id and the episodes of a show with the owner's viewing state.

import type { EpisodeRef } from './episodes';

const PLEX_TIMEOUT_MS = 10_000;

export interface PlexShow {
  ratingKey: string;
  episodeCount: number;
  watchedCount: number;
  lastViewedAt: Date | null;
}

export interface PlexEpisode extends EpisodeRef {
  ratingKey: string;
  watched: boolean;
  viewedAt: Date | null;
}

// The message is safe to log and to show: it never holds the token or address.
export class PlexError extends Error {
  // True when only this one request failed, so others may still work
  constructor(message: string, readonly oneRequest = false) {
    super(message);
  }
}

interface PlexMetadata {
  ratingKey: string;
  Guid?: { id: string }[];
  leafCount?: number;
  viewedLeafCount?: number;
  lastViewedAt?: number;
  parentIndex?: number;
  index?: number;
  viewCount?: number;
}

interface PlexContainer {
  machineIdentifier?: string;
  Directory?: { key: string; type: string }[];
  Metadata?: PlexMetadata[];
}

export function isPlexConfigured(): boolean {
  return Boolean(process.env.PLEX_URL && process.env.PLEX_TOKEN);
}

async function plexGet(path: string, signal?: AbortSignal): Promise<PlexContainer> {
  const timeout = AbortSignal.timeout(PLEX_TIMEOUT_MS);
  let response: Response;
  let body: string;
  try {
    response = await fetch(`${process.env.PLEX_URL!.replace(/\/+$/, '')}${path}`, {
      headers: { Accept: 'application/json', 'X-Plex-Token': process.env.PLEX_TOKEN! },
      // Following a redirect could send the token to another server
      redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    body = await response.text();
  } catch {
    throw new PlexError(timeout.aborted ? 'Plex did not answer in time' : 'Plex could not be reached');
  }
  if (response.status === 401) throw new PlexError('Plex refused the token');
  if (!response.ok) throw new PlexError(`Plex answered with HTTP ${response.status}`, true);
  try {
    return JSON.parse(body).MediaContainer ?? {};
  } catch {
    throw new PlexError('Plex sent an answer that is not JSON', true);
  }
}

function toDate(seconds: number | undefined): Date | null {
  return seconds ? new Date(Number(seconds) * 1000) : null;
}

export async function fetchMachineIdentifier(signal?: AbortSignal): Promise<string> {
  const { machineIdentifier } = await plexGet('/identity', signal);
  if (!machineIdentifier) throw new PlexError('Plex sent no server identifier');
  return machineIdentifier;
}

// All shows by TMDB id. A show can be in more than one library section.
export async function fetchShowsByTmdbId(signal?: AbortSignal): Promise<Map<number, PlexShow[]>> {
  const { Directory: sections = [] } = await plexGet('/library/sections', signal);
  const byTmdbId = new Map<number, PlexShow[]>();
  for (const section of sections.filter((s) => s.type === 'show')) {
    const { Metadata: shows = [] } = await plexGet(
      `/library/sections/${encodeURIComponent(section.key)}/all?includeGuids=1`,
      signal
    );
    for (const show of shows) {
      for (const { id } of show.Guid ?? []) {
        const match = id.match(/^tmdb:\/\/(\d+)$/);
        if (!match) continue;
        const tmdbId = Number(match[1]);
        byTmdbId.set(tmdbId, [
          ...(byTmdbId.get(tmdbId) ?? []),
          {
            ratingKey: String(show.ratingKey),
            episodeCount: Number(show.leafCount ?? 0),
            watchedCount: Number(show.viewedLeafCount ?? 0),
            lastViewedAt: toDate(show.lastViewedAt),
          },
        ]);
      }
    }
  }
  return byTmdbId;
}

// Regular episodes of a show. Specials (season 0) are left out.
export async function fetchEpisodes(ratingKey: string, signal?: AbortSignal): Promise<PlexEpisode[]> {
  const { Metadata: episodes = [] } = await plexGet(
    `/library/metadata/${encodeURIComponent(ratingKey)}/allLeaves`,
    signal
  );
  return episodes
    .filter((e) => Number(e.parentIndex) > 0 && Number(e.index) > 0)
    .map((e) => ({
      ratingKey: String(e.ratingKey),
      season: Number(e.parentIndex),
      episode: Number(e.index),
      watched: Number(e.viewCount ?? 0) > 0,
      viewedAt: toDate(e.lastViewedAt),
    }));
}
