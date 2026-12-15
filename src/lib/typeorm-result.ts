export interface PostgresMutationResult<T> {
  rows: T[];
  affected: number;
}

/**
 * TypeORM's PostgreSQL driver returns `[rows, affectedRowCount]` for raw UPDATE/DELETE
 * statements, including when `RETURNING` is present (e.g. `[[], 0]` or `[[row], 1]`).
 * Fails closed if the driver response shape is unexpected.
 */
export function parsePostgresMutationResult<T>(result: unknown): PostgresMutationResult<T> {
  if (
    Array.isArray(result) &&
    result.length === 2 &&
    Array.isArray(result[0]) &&
    typeof result[1] === 'number' &&
    Number.isInteger(result[1]) &&
    result[1] >= 0
  ) {
    return {
      rows: result[0] as T[],
      affected: result[1],
    };
  }

  throw new Error('Unexpected PostgreSQL mutation result shape from TypeORM query.');
}
