import type { AggregateOptions, Document } from 'mongodb';

/** A case-insensitive substring match on the given fields, with the search text taken literally. */
export const matchesText = (q: string, fields: string[]): Document[] => {
  if (!q) {
    return [];
  }
  const literal = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return [
    { $match: { $or: fields.map((field) => ({ [field]: { $regex: literal, $options: 'i' } })) } },
  ];
};

type Page<Row> = { items: Row[]; total: number; page: number; pageSize: number };
type PageQuery = { page: number; pageSize: number; direction: 'asc' | 'desc' };

export const paginate = async <Row>(
  aggregate: (
    pipeline: Document[],
    options: AggregateOptions,
  ) => Promise<
    {
      items: Row[];
      count: { total: number }[];
    }[]
  >,
  pipeline: Document[],
  query: PageQuery,
  sortKey: string,
  projection: Document,
): Promise<Page<Row>> => {
  const read = async (page: number) => {
    const [result] = await aggregate(
      [
        ...pipeline,
        {
          $facet: {
            items: [
              { $sort: { [sortKey]: query.direction === 'asc' ? 1 : -1, _id: 1 } },
              { $skip: (page - 1) * query.pageSize },
              { $limit: query.pageSize },
              { $project: projection },
            ],
            count: [{ $count: 'total' }],
          },
        },
      ],
      { maxTimeMS: 5000 },
    );
    return { items: result?.items ?? [], total: result?.count[0]?.total ?? 0 };
  };

  const result = await read(query.page);
  const page = Math.min(query.page, Math.max(1, Math.ceil(result.total / query.pageSize)));
  return { ...(page === query.page ? result : await read(page)), page, pageSize: query.pageSize };
};
