import { type Request, type Response } from 'express';
import { statusService } from '../services/status.service.js';
import { apiResponse } from '../utils/apiResponse.js';
import { catchAsync } from '../utils/catchAsync.js';

export const statusController = {
  get: catchAsync(async (_req: Request, res: Response): Promise<void> => {
    apiResponse.success(res, 200, await statusService.getStatus());
  }),
};
