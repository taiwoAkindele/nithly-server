/** What a count covers: some campaign names, one website, a time. Anything left out isn't limited. */
export type CountFilter = {
  names?: readonly string[] | undefined;
  websiteId?: string | undefined;
  first?: Date | undefined;
  last?: Date | undefined;
};

/** The five tags results are grouped by, null where a link carried none. */
export type ResultTags = {
  source: string | null;
  medium: string | null;
  campaign: string | null;
  content: string | null;
  term: string | null;
};

/** Where each tag is under `path`. */
export const tagFields = (path: string) =>
  Object.fromEntries(
    (['source', 'medium', 'campaign', 'content', 'term'] as const).map((key) => [
      key,
      `$${path}.${key}`,
    ]),
  );
/** The tags under `path`, as a group key: a tag that is missing is null. */
export const tagsAt = (path: string) =>
  Object.fromEntries(
    Object.entries(tagFields(path)).map(([key, field]) => [key, { $ifNull: [field, null] }]),
  );

/** A time range on a field, or nothing for all time. */
export const within = (field: string, { first, last }: Pick<CountFilter, 'first' | 'last'>) =>
  first || last ? { [field]: { ...(first && { $gte: first }), ...(last && { $lt: last }) } } : {};
