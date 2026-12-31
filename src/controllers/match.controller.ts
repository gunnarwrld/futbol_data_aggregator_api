import { type Request, type Response } from 'express';
import { matchService } from '../services/match.service.js';
import {
  isMatchStatus,
  MATCH_STATUSES,
  type MatchStatus,
} from '../integrations/footballDataMatch.js';
import { AppError } from '../utils/AppError.js';
import { apiResponse } from '../utils/apiResponse.js';
import { catchAsync } from '../utils/catchAsync.js';
import { invalidateCache } from '../middleware/cache.js';

/** `Match.status` is a database enum, so an unknown value has to stop here with a 400. */
function readStatus(value: unknown): MatchStatus | undefined {
  if (value === undefined || value === '') return undefined;
  if (isMatchStatus(value)) return value;
  throw AppError.badRequest(`status must be one of: ${MATCH_STATUSES.join(', ')}`);
}

/** Checks the status of a match to write. A missing status is left to the database. */
function checkBodyStatus(body: unknown): void {
  if (typeof body !== 'object' || body === null || !('status' in body)) return;
  if (typeof body.status === 'string' && !isMatchStatus(body.status)) {
    throw AppError.badRequest(`status must be one of: ${MATCH_STATUSES.join(', ')}`);
  }
}

export const matchController = {
  findAll: catchAsync(async (req: Request, res: Response): Promise<void> => {
    const page = Number(req.query.page) || 1;
    const limit = Math.min(Number(req.query.limit) || 20, 100);
    const sortBy = (req.query.sortBy as string) || 'matchDate';
    const requestedOrder = req.query.sortOrder;
    const sortOrder = (
      requestedOrder === undefined || requestedOrder === '' ? 'desc' : requestedOrder
    ) as 'asc' | 'desc';

    const filters = {
      leagueId: req.query.leagueId as string | undefined,
      teamId: req.query.teamId as string | undefined,
      status: readStatus(req.query.status),
      startDate: req.query.startDate ? new Date(req.query.startDate as string) : undefined,
      endDate: req.query.endDate ? new Date(req.query.endDate as string) : undefined,
    };

    const result = await matchService.findAll({ page, limit, sortBy, sortOrder }, filters);

    apiResponse.paginated(res, result.data, {
      page: result.page,
      limit: result.limit,
      total: result.total,
      totalPages: result.totalPages,
    });
  }),

  findLiveMatches: catchAsync(async (_req: Request, res: Response): Promise<void> => {
    const liveMatches = await matchService.findLiveMatches();
    apiResponse.success(res, 200, liveMatches);
  }),

  findById: catchAsync(async (req: Request, res: Response): Promise<void> => {
    const id = req.params.id as string;
    const match = await matchService.findById(id);
    apiResponse.success(res, 200, match);
  }),

  create: catchAsync(async (req: Request, res: Response): Promise<void> => {
    checkBodyStatus(req.body);
    const match = await matchService.create(req.body as Parameters<typeof matchService.create>[0]);
    await invalidateCache('matches:*');
    apiResponse.created(res, match);
  }),

  update: catchAsync(async (req: Request, res: Response): Promise<void> => {
    const id = req.params.id as string;
    checkBodyStatus(req.body);
    const match = await matchService.update(
      id,
      req.body as Parameters<typeof matchService.update>[1],
    );
    await invalidateCache('matches:*');
    apiResponse.success(res, 200, match);
  }),

  delete: catchAsync(async (req: Request, res: Response): Promise<void> => {
    const id = req.params.id as string;
    await matchService.delete(id);
    await invalidateCache('matches:*');
    apiResponse.noContent(res);
  }),
};
