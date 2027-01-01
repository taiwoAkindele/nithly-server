import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { map } from 'rxjs';

/**
 * Dashboards already open in a browser, or not yet deployed, keep working while the server is
 * ahead of them. They check responses strictly: a permission, role or field they don't know makes
 * them refuse the whole answer.
 *
 * So a dashboard says which contract it reads, in the Accept header: `application/json;v=3`.
 * Accept is a header browsers send across origins without a preflight, and servers from before
 * this ignore it, so either side can be deployed first. A request that says nothing is an older
 * dashboard and gets the answer it was built for: the same facts, without what it can't read.
 * This only ever removes detail. Authorization never depends on it.
 *
 * 2: administrators, contacts, campaigns and automation. 3: how often a workflow ran. 4: a
 * confirmation's own sender name.
 */
export const dashboardContract = 4;

const OLDER_DASHBOARDS = 'nithly:older-dashboards';
/** `reads`: which contract the caller reads, for a route that has changed more than once. */
type Project = (body: unknown, reads: number) => unknown;

/** Which contract the caller reads: 1 unless it says otherwise. */
export const contractOf = (request: Pick<Request, 'headers'>) => {
  const [, version] = /^application\/json;\s?v=(\d{1,3})$/.exec(request.headers.accept ?? '') ?? [];
  return version === undefined ? 1 : Number(version);
};

/** What a route answers a dashboard from before contract `before`. */
export const ForOlderDashboards = (project: Project, before = 2) =>
  SetMetadata(OLDER_DASHBOARDS, { project, before });

@Injectable()
export class OlderDashboards implements NestInterceptor {
  constructor(private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler) {
    const older = this.reflector.get<{ project: Project; before: number } | undefined>(
      OLDER_DASHBOARDS,
      context.getHandler(),
    );
    const reads = contractOf(context.switchToHttp().getRequest<Request>());
    if (!older || reads >= older.before) {
      return next.handle();
    }
    return next.handle().pipe(map((body) => older.project(body, reads)));
  }
}

/** Every permission contract 1 knew. Fixed: that contract no longer changes. */
const knownPermissions: ReadonlySet<string> = new Set([
  'workspace.read',
  'workspace.update',
  'members.read',
  'members.invite',
  'members.remove',
  'invitations.read',
  'invitations.manage',
  'websites.read',
  'websites.create',
  'websites.update',
  'websites.verify',
  'websites.lifecycle',
  'integrations.manage',
  'forms.read',
  'forms.manage',
  'submissions.read',
  'submissions.manage',
  'submissions.export',
  'submissions.delete',
  'privacy.read',
  'privacy.manage',
  'reports.read',
]);

type Row = Record<string, unknown>;
const without = (row: Row, ...keys: string[]) =>
  Object.fromEntries(Object.entries(row).filter(([key]) => !keys.includes(key)));
/** Contract 1 had owners and members; an administrator's permissions still say what they can do. */
const knownRole = (role: unknown) => (role === 'administrator' ? 'member' : role);

const workspace = (row: Row) => ({
  ...row,
  role: knownRole(row['role']),
  permissions: (row['permissions'] as string[]).filter((name) => knownPermissions.has(name)),
});
const person = (row: Row) => ({
  ...without(row, 'contactAccess', 'campaignAccess', 'automationAccess'),
  role: knownRole(row['role']),
});

/** Campaign rows of a report, without the campaign each name belongs to. */
const campaignCounts = (body: Row) =>
  (body['campaigns'] as Row[]).map((row) => without(row, 'record'));

/** A workflow before 4, which had no sender's name, and before 3, which didn't count runs. */
const unnamed = (row: Row) => ({
  ...row,
  actions: (row['actions'] as Row[]).map((action) => without(action, 'fromName')),
});
const workflow = (body: Row, reads: number) => ({
  ...(reads < 3 ? without(body, 'runs') : body),
  draft: unnamed(body['draft'] as Row),
  published: body['published'] && unnamed(body['published'] as Row),
});

/** The projections older contracts need, by what the route returns. */
export const olderDashboard = {
  workspace: (body: unknown) => workspace(body as Row),
  workspaces: (body: unknown) => (body as Row[]).map(workspace),
  people: (body: unknown) => (body as Row[]).map(person),
  peoplePage: (body: unknown) => ({
    ...(body as Row),
    items: ((body as Row)['items'] as Row[]).map(person),
  }),
  form: (body: unknown) => without(body as Row, 'contactMapping'),
  privacy: (body: unknown) => without(body as Row, 'contactRetentionDays'),
  personalData: (body: unknown) => without(body as Row, 'contact', 'unsubscribed'),
  personalDataDeleted: (body: unknown) => without(body as Row, 'contacts'),
  reportingSettings: (body: unknown) => without(body as Row, 'currency'),
  memberAccess: (body: unknown) => without(body as Row, 'campaignAccess', 'automationAccess'),
  traffic: (body: unknown) => ({
    ...without(body as Row, 'conversion', 'sharedVisitsFrom', 'gaps', 'possibleGaps'),
    campaigns: campaignCounts(body as Row),
  }),
  websiteAnalytics: (body: unknown) => ({
    ...without(body as Row, 'hiddenPaths'),
    environments: ((body as Row)['environments'] as Row[]).map((row) => ({
      ...without(row, 'missedDays', 'doubtedDays'),
      usage: without(row['usage'] as Row, 'resetsAt'),
    })),
  }),
  attribution: (body: unknown) => ({
    ...without(body as Row, 'gaps'),
    campaigns: campaignCounts(body as Row),
  }),
  workflow: (body: unknown, reads: number) => workflow(body as Row, reads),
  workflowPage: (body: unknown) => ({
    ...(body as Row),
    items: ((body as Row)['items'] as Row[]).map((row) => without(row, 'runs')),
  }),
} satisfies Record<string, Project>;
