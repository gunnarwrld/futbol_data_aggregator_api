import { type PaginationOptions } from '../types/index.js';

type SortDirection = PaginationOptions['sortOrder'];

/**
 * Prisma `orderBy` for paginated lists.
 *
 * Rows with the same sort value have no defined order in PostgreSQL, so two
 * pages could repeat one row and skip another. The id breaks the tie.
 */
export function stableOrderBy(
  options: Pick<PaginationOptions, 'sortBy' | 'sortOrder'>,
): Record<string, SortDirection>[] {
  return [{ [options.sortBy]: options.sortOrder }, { id: 'asc' }];
}
