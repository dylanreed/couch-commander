// ABOUTME: Page routes for the one-time Plex catch-up.
// ABOUTME: Lists shows whose position differs from Plex and applies the ticked rows.

import { Router, Response } from 'express';
import { isPlexConfigured, PlexError } from '../services/plex';
import {
  applyCatchUp,
  listCatchUp,
  type CatchUpChoice,
  type CatchUpList,
  type CatchUpResult,
  type CatchUpRow,
} from '../services/plexCatchUp';

const router = Router();

function renderWithLayout(
  res: Response,
  page: string,
  data: Record<string, unknown>
) {
  res.render(`pages/${page}`, data, (err, body) => {
    if (err) {
      console.error(err);
      return res.status(500).send('Error rendering page');
    }
    res.render('layouts/main', { ...data, body });
  });
}

// A row carries what the page showed: entry, position, status, latest watched
// episode. This lets Apply notice a show that changed in the meantime.
function toRowValue({ entryId, position, status, latestWatched }: CatchUpRow): string {
  return [entryId, position.season, position.episode, status, latestWatched.season, latestWatched.episode].join('-');
}

function parseRowValue(value: unknown): CatchUpChoice | null {
  const match = typeof value === 'string' && value.match(/^(\d+)-(\d+)-(\d+)-([a-z]+)-(\d+)-(\d+)$/);
  if (!match) return null;
  return {
    entryId: Number(match[1]),
    position: { season: Number(match[2]), episode: Number(match[3]) },
    status: match[4],
    latestWatched: { season: Number(match[5]), episode: Number(match[6]) },
  };
}

// The time at which the page was loaded, as the form sends it back
function parseLoadedAt(value: unknown): Date | null {
  if (typeof value !== 'string' || !/^\d{1,15}$/.test(value) || Number(value) > Date.now()) return null;
  return new Date(Number(value));
}

async function renderCatchUp(res: Response, result: CatchUpResult | null) {
  const loadedAt = Date.now();
  let list: CatchUpList = { rows: [], unchecked: [] };
  let error: string | null = null;
  try {
    list = await listCatchUp();
  } catch (err) {
    if (!(err instanceof PlexError)) console.error('Plex catch-up error:', err);
    error = err instanceof PlexError ? err.message : 'The comparison failed';
    if (err instanceof PlexError && err.scope === 'noAnswer') error += '. It may be busy or off; try again in a minute.';
  }
  renderWithLayout(res, 'plex-catch-up', { title: 'Plex catch-up', ...list, error, result, loadedAt, toRowValue });
}

router.use((_req, res, next) => {
  if (isPlexConfigured()) return next();
  res.status(404);
  renderWithLayout(res, 'error', { title: 'Not found', message: 'This page does not exist' });
});

router.get('/catch-up', async (_req, res) => {
  await renderCatchUp(res, null);
});

router.post('/catch-up', async (req, res) => {
  const values: unknown[] = [req.body?.rows ?? []].flat();
  const choices = values.map(parseRowValue);
  const loadedAt = parseLoadedAt(req.body?.loadedAt);
  if (choices.includes(null) || !loadedAt) return res.status(400).json({ error: 'Invalid form' });
  await renderCatchUp(res, await applyCatchUp(choices as CatchUpChoice[], loadedAt));
});

export default router;
