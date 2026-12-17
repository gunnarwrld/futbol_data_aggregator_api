import { Router } from 'express';
import { MatchStatus } from '@prisma/client';
import { z } from 'zod';
import { matchController } from '../../controllers/match.controller.js';
import { cacheMiddleware } from '../../middleware/cache.js';
import { requireApiKey } from '../../middleware/requireApiKey.js';
import { validateRequest } from '../../middleware/validateRequest.js';

/**
 * `?status=` must be a `MatchStatus` value, or empty for no filter. Other
 * query parameters pass through unchanged to the controller.
 */
const matchListQuerySchema = z.looseObject({
  status: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.enum(MatchStatus).optional(),
  ),
});

const router = Router();

// Live matches — short cache TTL (30 seconds)
router.get('/live', cacheMiddleware(30, 'matches:live'), matchController.findLiveMatches);

// Cache individual match for 60 seconds (they update often)
router.get('/:id', cacheMiddleware(60, 'matches'), matchController.findById);

router
  .route('/')
  .get(
    validateRequest('query', matchListQuerySchema),
    cacheMiddleware(120, 'matches'),
    matchController.findAll,
  )
  .post(requireApiKey, matchController.create);

router
  .route('/:id')
  .get(matchController.findById)
  .put(requireApiKey, matchController.update)
  .delete(requireApiKey, matchController.delete);

export { router as matchRouter };
