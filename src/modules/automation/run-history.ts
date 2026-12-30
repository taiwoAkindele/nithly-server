import { Injectable } from '@nestjs/common';
import {
  automationLimits,
  defaultReportingTimeZone,
  type RunAction,
  type SearchWorkflowRuns,
  type WorkflowRun,
  type WorkflowRunPage,
} from '@nithly/contracts';
import type { Filter } from 'mongodb';
import { addDays, startOfDay } from '../../common/calendar.js';
import { ApiException } from '../../common/http.js';
import { queryLimit } from '../../common/query-limit.js';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import { AccessService, allows } from '../../platform/access/access.service.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { ContactTagging } from '../contacts/index.js';
import { CustomerEmail, messageIdOf } from '../messaging/index.js';
import { FormCatalog } from '../form-catalog/index.js';
import { ResponseRecords } from '../submissions/index.js';
import { AutomationRepository, type StoredRun } from './automation.repository.js';

/** Responses of one person looked up at once: more than anyone sends, and always bounded. */
const personResponses = 200;
const runMissing = () => new ApiException(404, 'not_found', 'Run not found.');

/** What workflows did, for the people allowed to know. */
@Injectable()
export class RunHistory {
  constructor(
    private readonly repository: AutomationRepository,
    private readonly access: AccessService,
    private readonly workspaces: WorkspacesRepository,
    private readonly forms: FormCatalog,
    private readonly responses: ResponseRecords,
    private readonly tagging: ContactTagging,
    private readonly email: CustomerEmail,
  ) {}

  /**
   * Finding runs by a response, an address or a contact says something about that person, so each
   * also needs the permission that shows it. Runs themselves name nobody.
   */
  private async subjects(
    scope: WorkspaceScope,
    orgId: string,
    userId: string,
    { submissionId, email, contactId }: SearchWorkflowRuns,
  ) {
    if (submissionId || email) {
      await this.access.require(orgId, userId, 'submissions.read');
    }
    if (contactId) {
      await this.access.require(orgId, userId, 'contacts.read');
    }
    const lists = [
      ...(submissionId ? [[submissionId]] : []),
      ...(email ? [await this.responses.idsOf(scope, email, personResponses)] : []),
      ...(contactId ? [await this.tagging.responsesOf(scope, contactId, personResponses)] : []),
    ];
    return lists.length === 0
      ? undefined
      : lists.reduce((found, list) => found.filter((id) => list.includes(id)));
  }

  async search(orgId: string, userId: string, query: SearchWorkflowRuns): Promise<WorkflowRunPage> {
    const scope = await this.access.require(orgId, userId, 'automation.read');
    const subjects = await this.subjects(scope, orgId, userId, query);
    const { from, to } = query;
    const workspace =
      from || to
        ? await this.workspaces
            .organizations(scope)
            .findOne({}, { projection: { reportingTimeZone: 1 } })
        : null;
    const timeZone = workspace?.reportingTimeZone ?? defaultReportingTimeZone;
    const filter: Filter<StoredRun> = {
      ...(query.workflowId && { workflowId: query.workflowId }),
      ...(query.formId && { formId: query.formId }),
      ...(query.status && { status: query.status }),
      ...(query.action && { 'actions.type': query.action }),
      ...(subjects && { subjectId: { $in: subjects } }),
      ...((from || to) && {
        createdAt: {
          ...(from && { $gte: startOfDay(from, timeZone) }),
          ...(to && { $lt: startOfDay(addDays(to, 1), timeZone) }),
        },
      }),
    };
    const runs = this.repository.runs(scope);
    const counted = await runs.countDocuments(filter, {
      limit: automationLimits.runsCounted + 1,
      ...queryLimit,
    });
    const total = Math.min(counted, automationLimits.runsCounted);
    const { pageSize } = query;
    const page = Math.min(query.page, Math.max(1, Math.ceil(total / pageSize)));
    const found = await runs
      .find(filter, {
        sort: { createdAt: -1, _id: -1 },
        skip: (page - 1) * pageSize,
        limit: pageSize,
        ...queryLimit,
      })
      .toArray();
    return {
      items: await this.describe(scope, found),
      total,
      capped: counted > total,
      page,
      pageSize,
    };
  }

  async detail(orgId: string, userId: string, runId: string): Promise<WorkflowRun> {
    const scope = await this.access.require(orgId, userId, 'automation.read');
    const run = await this.repository.runs(scope).findOne({ _id: runId });
    const [described] = run ? await this.describe(scope, [run]) : [];
    if (!described) {
      throw runMissing();
    }
    return described;
  }

  private async describe(scope: WorkspaceScope, runs: StoredRun[]): Promise<WorkflowRun[]> {
    if (runs.length === 0) {
      return [];
    }
    const [workflows, forms, deliveryOf] = await Promise.all([
      this.repository
        .workflows(scope)
        .find(
          { _id: { $in: [...new Set(runs.map(({ workflowId }) => workflowId))] } },
          { projection: { name: 1 } },
        )
        .toArray(),
      this.forms.labels(
        scope,
        runs.flatMap(({ formId }) => formId ?? []),
      ),
      this.email.deliveries(
        scope,
        runs.flatMap(({ _id, actions }) =>
          actions.flatMap(({ id, type }) =>
            type === 'email.confirmation' ? [messageIdOf(_id, id)] : [],
          ),
        ),
      ),
    ]);
    const readsResponses = allows(scope.membership, 'submissions.read');
    const now = new Date();
    return runs.map((run) => {
      const workflow = workflows.find(({ _id }) => _id === run.workflowId);
      const form = forms.find(({ _id }) => _id === run.formId);
      return {
        id: run._id,
        workflow: workflow ? { id: workflow._id, name: workflow.name } : null,
        version: run.version,
        form: form ? { id: form._id, name: form.name } : null,
        submissionId: readsResponses ? run.subjectId : null,
        source: run.source,
        occurredAt: run.occurredAt.toISOString(),
        createdAt: run.createdAt.toISOString(),
        finishedAt: run.finishedAt?.toISOString() ?? null,
        status: run.status,
        actions: run.actions.map((action): RunAction => ({
          id: action.id,
          type: action.type,
          status: action.status,
          reason: action.reason ?? null,
          attempts: action.attempts,
          startedAt: action.startedAt?.toISOString() ?? null,
          finishedAt: action.finishedAt?.toISOString() ?? null,
          nextAttemptAt:
            action.nextAttemptAt && action.nextAttemptAt > now
              ? action.nextAttemptAt.toISOString()
              : null,
          delivery:
            action.type === 'email.confirmation'
              ? deliveryOf(messageIdOf(run._id, action.id))
              : null,
        })),
      };
    });
  }
}
