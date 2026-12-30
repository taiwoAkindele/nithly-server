import { Injectable, type OnModuleInit } from '@nestjs/common';
import {
  type CampaignExportRequest,
  campaignLimits,
  type CampaignMoney,
  type CampaignState,
  type ResponseExport,
} from '@nithly/contracts';
import type { Response } from 'express';
import { csvHeaders, csvLine, csvStart } from '../../common/csv.js';
import { ApiException } from '../../common/http.js';
import { AccessService, allows } from '../../platform/access/access.service.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { CampaignsRepository } from '../campaign-catalog/campaigns.repository.js';
import { Responses } from '../responses/index.js';
import { campaignFilter, Campaigns, campaignSortKey } from './campaigns.service.js';
import { CampaignWork } from './campaign-work.js';

const batch = 200;
const states: Record<CampaignState, string> = {
  draft: 'Draft',
  scheduled: 'Scheduled',
  active: 'Active',
  ended: 'Ended',
  archived: 'Archived',
};
const major = (amount: number | null, currency: CampaignMoney['currency']) =>
  amount === null || !currency ? '' : (amount / 10 ** currency.digits).toFixed(currency.digits);

/**
 * Campaigns as a CSV file, through the same single-use download as responses. Money is written
 * only for people who may see budgets, checked when the file is made, not when it was asked for.
 */
@Injectable()
export class CampaignExports implements OnModuleInit {
  constructor(
    private readonly repository: CampaignsRepository,
    private readonly campaigns: Campaigns,
    private readonly work: CampaignWork,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly responses: Responses,
  ) {}

  onModuleInit() {
    this.responses.registerDownload('campaigns', async (ticket, { userId, session, requestId }) => {
      const scope = await this.access.require(ticket.orgId, userId, 'campaigns.read', { session });
      const money = allows(scope.membership, 'campaigns.budget.read');
      await this.audit.record(session, {
        scope: 'workspace',
        orgId: ticket.orgId,
        actorUserId: userId,
        action: 'campaigns.exported',
        resource: { type: 'workspace', id: ticket.orgId },
        requestId,
        details: { campaigns: ticket.campaignIds.length, budgets: money },
      });
      return (response) => this.stream(scope, ticket.campaignIds, money, response);
    });
  }

  async create(
    orgId: string,
    userId: string,
    request: CampaignExportRequest,
  ): Promise<ResponseExport> {
    const scope = await this.access.require(orgId, userId, 'campaigns.read');
    const { today } = await this.work.workspace(scope);
    const found = await this.repository
      .campaigns(scope)
      .aggregate<{ _id: string }>([
        ...campaignFilter(request, userId, today),
        {
          $sort: {
            [campaignSortKey(request.sort)]: request.direction === 'asc' ? 1 : -1,
            _id: 1,
          },
        },
        { $limit: campaignLimits.exportRows + 1 },
        { $project: { _id: 1 } },
      ])
      .toArray();
    if (found.length > campaignLimits.exportRows) {
      throw new ApiException(
        422,
        'export_too_large',
        `An export can have ${campaignLimits.exportRows.toLocaleString('en')} campaigns. Filter the list first.`,
      );
    }
    if (found.length === 0) {
      throw new ApiException(422, 'validation_failed', 'There are no campaigns to export.');
    }
    return this.responses.issueDownload(
      scope,
      userId,
      { kind: 'campaigns', campaignIds: found.map(({ _id }) => _id) },
      found.length,
    );
  }

  private async stream(
    scope: WorkspaceScope,
    campaignIds: string[],
    money: boolean,
    response: Response,
  ) {
    csvHeaders(response, `campaigns-${new Date().toISOString().slice(0, 10)}.csv`);
    response.write(
      `${csvStart}${csvLine([
        'Name',
        'State',
        'Objective',
        'Owner',
        'Starts',
        'Ends',
        'Visits',
        'Conversions',
        'New contacts',
        ...(money ? ['Currency', 'Budget', 'Spent'] : []),
        'Created (UTC)',
      ])}`,
    );
    for (let at = 0; at < campaignIds.length && !response.destroyed; at += batch) {
      const ids = campaignIds.slice(at, at + batch);
      const found = await this.repository
        .campaigns(scope)
        .find({ _id: { $in: ids } })
        .toArray();
      const order = new Map(ids.map((id, index) => [id, index]));
      found.sort((one, other) => (order.get(one._id) ?? 0) - (order.get(other._id) ?? 0));
      for (const row of await this.campaigns.rows(scope, found)) {
        response.write(
          csvLine([
            row.name,
            states[row.state],
            row.objective ?? '',
            row.owner?.email ?? '',
            row.startsOn ?? '',
            row.endsOn ?? '',
            String(row.results.visits),
            String(row.results.conversions),
            String(row.results.newContacts),
            ...(money
              ? [
                  row.money?.currency?.code ?? '',
                  major(row.money?.budget ?? null, row.money?.currency ?? null),
                  major(row.money?.spent ?? null, row.money?.currency ?? null),
                ]
              : []),
            row.createdAt,
          ]),
        );
      }
    }
    response.end();
  }
}
