// ABOUTME: Small local HTTP server that answers like a Plex Media Server.
// ABOUTME: Lets the Plex tests use real requests without a real Plex server.

import http from 'http';
import type { AddressInfo } from 'net';

export const PLEX_TOKEN = 'secret-test-token';
export const MACHINE_ID = 'machine-1';

export interface PlexTestEpisode {
  season: number;
  episode: number;
  viewCount?: number;
  viewedAt?: Date;
  viewOffset?: number;
}

export interface PlexTestShow {
  ratingKey: string;
  title: string;
  guids: string[];
  episodes: PlexTestEpisode[];
  viewedAt?: Date; // A time that no episode explains
}

const seconds = (date: Date) => Math.floor(date.getTime() / 1000);

export async function startPlexServer() {
  const state = {
    sections: { 1: [], 2: [] } as Record<string, PlexTestShow[]>,
    requests: [] as string[],
    writes: 0,
    status: 200, // Any other value is returned for every request
    failFor: '', // Path that answers with an error
    hang: false,
    hangFor: [] as string[], // Paths that never answer
    beforeAnswer: null as ((path: string) => Promise<unknown>) | null,
    rawAnswers: {} as Record<string, unknown>, // Path -> whole body
  };
  const allShows = () => Object.values(state.sections).flat();

  function answer(path: string): Record<string, unknown> | null {
    if (path === '/identity') return { machineIdentifier: MACHINE_ID };
    if (path === '/library/sections') {
      return {
        Directory: [
          { key: '9', type: 'movie' },
          ...Object.keys(state.sections).map((key) => ({ key, type: 'show' })),
        ],
      };
    }
    const section = path.match(/^\/library\/sections\/(\d+)\/all\?includeGuids=1$/);
    if (section && state.sections[section[1]]) {
      return {
        size: state.sections[section[1]].length,
        Metadata: state.sections[section[1]].map((show) => {
          const viewed = [show, ...show.episodes].filter((e) => e.viewedAt).map((e) => seconds(e.viewedAt!));
          return {
            ratingKey: show.ratingKey,
            title: show.title,
            leafCount: show.episodes.length,
            viewedLeafCount: show.episodes.filter((e) => e.viewCount).length,
            ...(show.guids.length > 0 ? { Guid: show.guids.map((id) => ({ id })) } : {}),
            ...(viewed.length > 0 ? { lastViewedAt: Math.max(...viewed) } : {}),
          };
        }),
      };
    }
    const leaves = path.match(/^\/library\/metadata\/(\w+)\/allLeaves$/);
    const show = leaves && allShows().find((s) => s.ratingKey === leaves[1]);
    if (show) {
      return {
        Metadata: show.episodes.map((e) => ({
          ratingKey: `${show.ratingKey}${e.season}${String(e.episode).padStart(2, '0')}`,
          parentIndex: e.season,
          index: e.episode,
          ...(e.viewCount ? { viewCount: e.viewCount } : {}),
          ...(e.viewOffset ? { viewOffset: e.viewOffset } : {}),
          ...(e.viewedAt ? { lastViewedAt: seconds(e.viewedAt) } : {}),
        })),
      };
    }
    return null;
  }

  const server = http.createServer(async (req, res) => {
    state.requests.push(req.url!);
    await state.beforeAnswer?.(req.url!);
    if (req.method !== 'GET') state.writes++;
    if (state.hang || state.hangFor.includes(req.url!)) return;
    if (state.status !== 200) return res.writeHead(state.status).end();
    if (req.headers['x-plex-token'] !== PLEX_TOKEN) return res.writeHead(401).end();
    if (req.headers.accept !== 'application/json') return res.writeHead(200).end('<MediaContainer/>');
    if (req.url! in state.rawAnswers) return res.writeHead(200).end(JSON.stringify(state.rawAnswers[req.url!]));
    const body = req.url === state.failFor ? null : answer(req.url!);
    if (!body) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ MediaContainer: body }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    state,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

export function episodes(season: number, count: number): PlexTestEpisode[] {
  return Array.from({ length: count }, (_, i) => ({ season, episode: i + 1 }));
}
