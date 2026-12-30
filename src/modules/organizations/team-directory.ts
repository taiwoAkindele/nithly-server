import type {
  InvitationDirectoryRow,
  InvitationPageQuery,
  MemberDirectoryRow,
  MemberPageQuery,
} from '@nithly/contracts';
import { matchesText, paginate } from '../../common/pagination.js';
import type { UsersRepository } from '../../core/users.repository.js';
import type { WorkspacesRepository } from '../../core/workspaces.repository.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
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

/** The stored mark read as a role (see Membership.administrator). */
const storedRole = (base: unknown) => ({
  $cond: [{ $eq: ['$administrator', true] }, 'administrator', base],
});
const roleFilter = {
  owner: { role: 'owner' },
  administrator: { role: 'member', administrator: true },
  member: { role: 'member', administrator: { $ne: true } },
} as const;

type MemberRow = Omit<MemberDirectoryRow, 'joinedAt'> & { joinedAt?: Date };
type InviteRow = Omit<InvitationDirectoryRow, 'sentAt' | 'expiresAt' | 'inviter'> & {
  invitedBy?: string;
  sentAt?: Date;
  expiresAt: Date;
};

export const readMembers = async (
  workspaces: WorkspacesRepository,
  scope: WorkspaceScope,
  query: MemberPageQuery,
) => {
  const { orgId } = scope;
  const result = await paginate<MemberRow>(
    (pipeline, options) =>
      workspaces
        .memberships(scope)
        .aggregate<{ items: MemberRow[]; count: { total: number }[] }>(pipeline, options)
        .toArray(),
    [
      { $match: { orgId, ...(query.role && roleFilter[query.role]) } },
      profile('userId'),
      { $unwind: '$profile' },
      { $set: { name: profileName, email: '$profile.email', role: storedRole('$role') } },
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
    {
      _id: 0,
      id: '$_id',
      email: 1,
      role: 1,
      name: 1,
      joinedAt: 1,
      contactAccess: { $ifNull: ['$contactAccess', null] },
      campaignAccess: { $ifNull: ['$campaignAccess', null] },
      automationAccess: { $ifNull: ['$automationAccess', null] },
    },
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
  scope: WorkspaceScope,
  query: InvitationPageQuery,
) => {
  const { orgId } = scope;
  const now = new Date();
  const history = stores.invitations.invitationHistory(scope);
  const result = await paginate<InviteRow>(
    (pipeline, options) =>
      history
        .aggregate<{ items: InviteRow[]; count: { total: number }[] }>(pipeline, options)
        .toArray(),
    [
      { $match: { orgId, purgeAt: { $gt: now } } },
      {
        $project: {
          email: 1,
          state: 1,
          invitedBy: 1,
          sentAt: 1,
          expiresAt: 1,
          delivery: 1,
          administrator: 1,
          contactAccess: 1,
          campaignAccess: 1,
          automationAccess: 1,
        },
      },
      {
        $unionWith: {
          coll: stores.invitations.invitations(scope).collectionName,
          pipeline: [
            { $match: { orgId, expiresAt: { $gt: now } } },
            { $project: { email: 1, expiresAt: 1 } },
            {
              $lookup: {
                from: history.collectionName,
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
      role: storedRole('member'),
      contactAccess: { $ifNull: ['$contactAccess', null] },
      campaignAccess: { $ifNull: ['$campaignAccess', null] },
      automationAccess: { $ifNull: ['$automationAccess', null] },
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
