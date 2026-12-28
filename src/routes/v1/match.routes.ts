import { Router } from 'express';
import { matchController } from '../../controllers/match.controller.js';
import { cacheMiddleware } from '../../middleware/cache.js';
import { requireApiKey } from '../../middleware/requireApiKey.js';

const MATCH_LIST_QUERY = [
  'page',
  'limit',
  'sortBy',
  'sortOrder',
  'leagueId',
  'teamId',
  'status',
  'startDate',
  'endDate',
] as const;

const router = Router();

// Live matches — short cache TTL (30 seconds)
router.get('/live', cacheMiddleware(30, 'matches:live', []), matchController.findLiveMatches);

// Cache individual match for 60 seconds (they update often)
router.get('/:id', cacheMiddleware(60, 'matches', []), matchController.findById);

router
  .route('/')
  .get(cacheMiddleware(120, 'matches', MATCH_LIST_QUERY), matchController.findAll)
  .post(requireApiKey, matchController.create);

router
  .route('/:id')
  .put(requireApiKey, matchController.update)
  .delete(requireApiKey, matchController.delete);

export { router as matchRouter };
