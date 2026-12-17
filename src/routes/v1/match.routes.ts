import { Router } from 'express';
import { MatchStatus } from '@prisma/client';
import { z } from 'zod';
import { matchController } from '../../controllers/match.controller.js';
import { INT4_MAX } from '../../integrations/apiFootball.schemas.js';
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

/** Score column value: a non-negative int4, or null while there is no score. */
const scoreSchema = z.int().min(0).max(INT4_MAX).nullable().optional();

/**
 * Match write bodies. Only `status` and the score fields are checked; other
 * fields pass through unchanged, as before. A bad value is a 400 instead of a
 * Prisma validation error (500).
 */
const matchScoresSchema = {
  homeScore: scoreSchema,
  awayScore: scoreSchema,
  penaltyHome: scoreSchema,
  penaltyAway: scoreSchema,
};

const createMatchBodySchema = z.looseObject({
  status: z.enum(MatchStatus),
  ...matchScoresSchema,
});

const updateMatchBodySchema = z.looseObject({
  status: z.enum(MatchStatus).optional(),
  ...matchScoresSchema,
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
  .post(requireApiKey, validateRequest('body', createMatchBodySchema), matchController.create);

router
  .route('/:id')
  .get(matchController.findById)
  .put(requireApiKey, validateRequest('body', updateMatchBodySchema), matchController.update)
  .delete(requireApiKey, matchController.delete);

export { router as matchRouter };
