import { Router } from 'express';
import { statusController } from '../../controllers/status.controller.js';

/**
 * Status Route: /api/v1/status
 *
 * Not cached, so it always shows the stored state. `/health` stays free of
 * database calls because it is polled every few seconds.
 */
const router = Router();

router.get('/', statusController.get);

export { router as statusRouter };
