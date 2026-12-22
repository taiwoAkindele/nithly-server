import type {
  InvitationDirectoryRow,
  InvitationPageQuery,
  MemberDirectoryRow,
  MemberPageQuery,
} from '@nithly/contracts';
import type { AggregateOptions, Document } from 'mongodb';
import type { UsersRepository } from '../../core/users.repository.js';
import type { WorkspacesRepository } from '../../core/workspaces.repository.js';
import type { InvitationsRepository } from './invitations.repository.js';

const profile = (localField: string) => ({
  $lookup: {
    from: 'users',
    localField,
    foreignField: '_id',
    pipeline: [{ $project: { email: 1, firstName: 1, lastName: 1 } }],
    as: 'profile',
  },
});

const profileName = {
  $trim: {
    input: {
      $concat: [
        { $ifNull: ['$profile.firstName', ''] },
        ' ',
        { $ifNull: ['$profile.lastName', ''] },
      ],
    },
  },
};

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

type MemberRow = Omit<MemberDirectoryRow, 'joinedAt'> & { joinedAt?: Date };
type InviteRow = Omit<InvitationDirectoryRow, 'sentAt' | 'expiresAt' | 'inviter'> & {
  invitedBy?: string;
  sentAt?: Date;
  expiresAt: Date;
};

export const readMembers = async (
  workspaces: WorkspacesRepository,
  orgId: string,
  query: MemberPageQuery,
) => {
  const result = await paginate<MemberRow>(
    (pipeline, options) =>
      workspaces.memberships
        .aggregate<{ items: MemberRow[]; count: { total: number }[] }>(pipeline, options)
        .toArray(),
    [
      { $match: { orgId, ...(query.role && { role: query.role }) } },
      profile('userId'),
      { $unwind: '$profile' },
      { $set: { name: profileName, email: '$profile.email' } },
      ...matchesText(query.q, ['name', 'email']),
      {
        $set: {
          nameOrder: { $toLower: { $cond: [{ $eq: ['$name', ''] }, '$email', '$name'] } },
          emailOrder: { $toLower: '$email' },
        },
      },
    ],
    query,
    { name: 'nameOrder', email: 'emailOrder', role: 'role', joinedAt: 'joinedAt' }[query.sort],
    { _id: 0, id: '$_id', email: 1, role: 1, name: 1, joinedAt: 1 },
  );
  return {
    ...result,
    items: result.items.map(({ name, joinedAt, ...row }) => ({
      ...row,
      name: name || null,
      joinedAt: joinedAt?.toISOString() ?? null,
    })),
  };
};

export const readInvitations = async (
  stores: { invitations: InvitationsRepository; users: UsersRepository },
  orgId: string,
  query: InvitationPageQuery,
) => {
  const now = new Date();
  const result = await paginate<InviteRow>(
    (pipeline, options) =>
      stores.invitations.invitationHistory
        .aggregate<{ items: InviteRow[]; count: { total: number }[] }>(pipeline, options)
        .toArray(),
    [
      { $match: { orgId, purgeAt: { $gt: now } } },
      { $project: { email: 1, state: 1, invitedBy: 1, sentAt: 1, expiresAt: 1, delivery: 1 } },
      {
        $unionWith: {
          coll: stores.invitations.invitations.collectionName,
          pipeline: [
            { $match: { orgId, expiresAt: { $gt: now } } },
            { $project: { email: 1, expiresAt: 1 } },
            {
              $lookup: {
                from: stores.invitations.invitationHistory.collectionName,
                localField: '_id',
                foreignField: '_id',
                pipeline: [{ $match: { orgId } }, { $project: { _id: 1 } }],
                as: 'history',
              },
            },
            { $match: { 'history.0': { $exists: false } } },
            { $project: { email: 1, expiresAt: 1, state: { $literal: 'pending' } } },
          ],
        },
      },
      {
        $set: {
          status: {
            $cond: [
              { $and: [{ $eq: ['$state', 'pending'] }, { $lte: ['$expiresAt', now] }] },
              'expired',
              '$state',
            ],
          },
        },
      },
      ...(query.status === 'all' ? [] : [{ $match: { status: query.status } }]),
      ...matchesText(query.q, ['email']),
    ],
    query,
    query.sort,
    {
      _id: 0,
      id: '$_id',
      email: 1,
      role: { $literal: 'member' },
      status: 1,
      invitedBy: 1,
      sentAt: 1,
      expiresAt: 1,
      delivery: { $ifNull: ['$delivery', null] },
    },
  );
  const inviterIds = result.items.flatMap((row) => (row.invitedBy ? [row.invitedBy] : []));
  const inviters = await stores.users.users
    .find({ _id: { $in: inviterIds } }, { projection: { email: 1, firstName: 1, lastName: 1 } })
    .toArray();
  const names = new Map(
    inviters.map(({ _id, email, firstName, lastName }) => [
      _id,
      [firstName, lastName].filter(Boolean).join(' ').trim() || email,
    ]),
  );
  return {
    ...result,
    items: result.items.map(({ invitedBy, sentAt, expiresAt, ...row }) => ({
      ...row,
      inviter: invitedBy ? (names.get(invitedBy) ?? null) : null,
      sentAt: sentAt?.toISOString() ?? null,
      expiresAt: expiresAt.toISOString(),
    })),
  };
};
