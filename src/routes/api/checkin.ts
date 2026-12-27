// ABOUTME: API route for daily check-in functionality.
// ABOUTME: Marks episodes as watched/skipped, moves shows forward and refreshes the schedule.

import { Router } from 'express';
import { checkIn, type CheckinStatus } from '../../services/progress';

const router = Router();

router.post('/', async (req, res) => {
  const updates = new Map<number, CheckinStatus>();

  // Parse form data: ep_123=watched or ep_123=skipped
  for (const [key, value] of Object.entries(req.body ?? {})) {
    if (key.startsWith('ep_')) {
      const id = Number(key.replace('ep_', ''));
      if (!Number.isInteger(id) || (value !== 'watched' && value !== 'skipped')) {
        return res.status(400).json({ error: 'Each episode must be watched or skipped' });
      }
      updates.set(id, value);
    }
  }

  res.render('partials/checkin-result', await checkIn(updates));
});

export default router;
