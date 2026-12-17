import { type Request, type Response, type NextFunction } from 'express';
import { ZodError, type ZodType } from 'zod';
import { AppError } from '../utils/AppError.js';

/**
 * Request validation targets.
 */
type ValidationTarget = 'body' | 'query' | 'params';

/**
 * Generic request validation middleware factory using Zod schemas.
 *
 * Validates the specified part of the request (body, query, or params)
 * against a Zod schema. On failure, throws an AppError with structured
 * validation details.
 *
 * @example
 * ```ts
 * const createLeagueSchema = z.object({
 *   name: z.string().min(1).max(100),
 *   country: z.string().min(1).max(100),
 *   season: z.number().int().min(2000).max(2100),
 * });
 *
 * router.post(
 *   '/leagues',
 *   validateRequest('body', createLeagueSchema),
 *   leagueController.create,
 * );
 * ```
 */
export const validateRequest = (target: ValidationTarget, schema: ZodType) => {
  return (req: Request, _res: Response, next: NextFunction): void => {
    try {
      const parsed = schema.parse(req[target]);

      // Replace the raw data with the parsed (and possibly transformed) data.
      // Express 5 defines req.query as a getter only, so plain assignment
      // throws; an own property on the request shadows it.
      Object.defineProperty(req, target, {
        value: parsed,
        writable: true,
        enumerable: true,
        configurable: true,
      });

      next();
    } catch (error) {
      if (error instanceof ZodError) {
        // Clients receive flattened field errors. treeifyError() is a different shape.
        // eslint-disable-next-line @typescript-eslint/no-deprecated
        const details = error.flatten().fieldErrors;
        next(AppError.badRequest('Validation failed', details));
        return;
      }
      next(error);
    }
  };
};
