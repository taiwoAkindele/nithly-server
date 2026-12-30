/**
 * The longest a report's query may run. MongoDB stops it there, and the answer is that counting
 * took too long (`Errors` in http.ts), never a number that looks like a result.
 */
export const queryLimit = { maxTimeMS: 15_000 } as const;
