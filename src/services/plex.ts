// ABOUTME: Read-only client for the Plex Media Server that is set by PLEX_URL and PLEX_TOKEN.
// ABOUTME: Lists shows by TMDB id and the episodes of a show with the owner's viewing state.

import type { EpisodeRef } from './episodes';

// A busy disk can hold up a list that Plex has not cached for many seconds
const LIST_TIMEOUT_MS = 60_000;
const EPISODES_TIMEOUT_MS = 30_000;

// Some shows are one show in Plex and several in TMDB. A part is one of those
// TMDB shows, which numbers its seasons from 1 again.
interface ShowPart {
  plexTmdbId: number; // The TMDB id that Plex has for the whole show
  tmdbId: number;
  seasonsBefore: number;
  episodesPerSeason: number; // Plex numbers extras after these
}

const SHOW_PARTS: ShowPart[] = [
  // The Great British Bake Off, the Channel 4 years
  { plexTmdbId: 34549, tmdbId: 87012, seasonsBefore: 7, episodesPerSeason: 10 },
];

export interface PlexShow {
  id: string; // Differs between a whole show and a part of it
  ratingKey: string;
  title: string;
  year: number | null;
  part?: ShowPart;
  episodeCount: number;
  watchedCount: number;
  lastViewedAt: Date | null;
}

export interface PlexEpisode extends EpisodeRef {
  ratingKey: string;
  watched: boolean;
  inProgress: boolean; // Started and not finished, so not watched
  viewedAt: Date | null;
}

// The message is safe to log and to show: it never holds the token or address.
export class PlexError extends Error {
  // server: no request can work. noAnswer: Plex was too slow or not there.
  // request: Plex works, but this one request failed.
  constructor(message: string, readonly scope: 'server' | 'noAnswer' | 'request') {
    super(message);
  }
}

interface PlexMetadata {
  ratingKey: string;
  title?: string;
  year?: number;
  Guid?: { id: string }[];
  leafCount?: number;
  viewedLeafCount?: number;
  lastViewedAt?: number;
  parentIndex?: number;
  index?: number;
  viewCount?: number;
  viewOffset?: number;
}

interface PlexContainer {
  size?: number;
  machineIdentifier?: string;
  Directory?: { key: string; type: string }[];
  Metadata?: PlexMetadata[];
}

export function isPlexConfigured(): boolean {
  return Boolean(process.env.PLEX_URL && process.env.PLEX_TOKEN);
}

async function plexGet(path: string, timeoutMs: number, signal?: AbortSignal): Promise<PlexContainer> {
  const timeout = AbortSignal.timeout(timeoutMs);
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
    const isTooSlow = timeout.aborted || signal?.reason?.name === 'TimeoutError';
    throw new PlexError(isTooSlow ? 'Plex did not answer in time' : 'Plex could not be reached', 'noAnswer');
  }
  if (response.status === 401) throw new PlexError('Plex refused the token', 'server');
  if (!response.ok) throw new PlexError(`Plex answered with HTTP ${response.status}`, 'request');
  const container = parseContainer(body);
  if (!container) throw new PlexError('Plex sent an answer that could not be read', 'request');
  return container;
}

function parseContainer(body: string): PlexContainer | null {
  try {
    return JSON.parse(body)?.MediaContainer ?? null;
  } catch {
    return null;
  }
}

function toDate(seconds: number | undefined): Date | null {
  return seconds ? new Date(Number(seconds) * 1000) : null;
}

export async function fetchMachineIdentifier(signal?: AbortSignal): Promise<string> {
  const { machineIdentifier } = await plexGet('/identity', LIST_TIMEOUT_MS, signal);
  if (!machineIdentifier) throw new PlexError('Plex sent no server identifier', 'server');
  return machineIdentifier;
}

// All shows by TMDB id. A show can be in more than one library section.
export async function fetchShowsByTmdbId(signal?: AbortSignal): Promise<Map<number, PlexShow[]>> {
  const { Directory = [] } = await plexGet('/library/sections', LIST_TIMEOUT_MS, signal);
  const sections = Directory.filter((s) => s.type === 'show');
  if (sections.length === 0) throw new PlexError('Plex lists no library with shows', 'server');
  const byTmdbId = new Map<number, PlexShow[]>();
  for (const section of sections) {
    const { size, Metadata: shows = [] } = await plexGet(
      `/library/sections/${encodeURIComponent(section.key)}/all?includeGuids=1`,
      LIST_TIMEOUT_MS,
      signal
    );
    if (Number(size) !== shows.length) throw new PlexError('Plex sent an incomplete list of shows', 'request');
    for (const show of shows) {
      for (const { id } of show.Guid ?? []) {
        const match = id.match(/^tmdb:\/\/(\d+)$/);
        if (!match) continue;
        const tmdbId = Number(match[1]);
        const whole: PlexShow = {
          id: String(show.ratingKey),
          ratingKey: String(show.ratingKey),
          title: show.title ?? '',
          year: show.year ?? null,
          episodeCount: Number(show.leafCount ?? 0),
          watchedCount: Number(show.viewedLeafCount ?? 0),
          lastViewedAt: toDate(show.lastViewedAt),
        };
        byTmdbId.set(tmdbId, [...(byTmdbId.get(tmdbId) ?? []), whole]);
        for (const part of SHOW_PARTS.filter((p) => p.plexTmdbId === tmdbId)) {
          const id = `${whole.id}/${part.tmdbId}`;
          byTmdbId.set(part.tmdbId, [...(byTmdbId.get(part.tmdbId) ?? []), { ...whole, id, part }]);
        }
      }
    }
  }
  return byTmdbId;
}

// Regular episodes of a show, numbered as in TMDB. Specials (season 0) are
// left out, and so is what does not belong to the part of a show.
export async function fetchEpisodes({ ratingKey, part }: PlexShow, signal?: AbortSignal): Promise<PlexEpisode[]> {
  const { Metadata: episodes = [] } = await plexGet(
    `/library/metadata/${encodeURIComponent(ratingKey)}/allLeaves`,
    EPISODES_TIMEOUT_MS,
    signal
  );
  const seasonsBefore = part?.seasonsBefore ?? 0;
  const lastEpisode = part?.episodesPerSeason ?? Infinity;
  return episodes
    .filter((e) => Number(e.parentIndex) > seasonsBefore && Number(e.index) > 0 && Number(e.index) <= lastEpisode)
    .map((e) => ({
      ratingKey: String(e.ratingKey),
      season: Number(e.parentIndex) - seasonsBefore,
      episode: Number(e.index),
      watched: Number(e.viewCount ?? 0) > 0 && !e.viewOffset,
      inProgress: Number(e.viewOffset ?? 0) > 0,
      viewedAt: toDate(e.lastViewedAt),
    }));
}
