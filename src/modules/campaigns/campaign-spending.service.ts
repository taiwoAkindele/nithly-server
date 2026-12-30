import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type {
  campaignExpenseInput,
  CampaignExpense,
  CampaignExpenses,
  saveCampaignBudget,
  updateCampaignExpense,
} from '@nithly/contracts';
import type { ClientSession } from 'mongodb';
import type { z } from 'zod';
import { ApiException } from '../../common/http.js';
import { duplicateOn } from '../../database/database.js';
import { AccessService } from '../../platform/access/access.service.js';
import { People } from '../../platform/access/people.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import {
  type Campaign,
  type CampaignExpense as StoredExpense,
  campaignIndexes,
  CampaignsRepository,
} from '../campaign-catalog/campaigns.repository.js';
import { campaignStale } from './campaigns.service.js';
import { campaignArchived, type Change, CampaignWork } from './campaign-work.js';

const expenseMissing = () => new ApiException(404, 'not_found', 'Expense not found.');

/** Budgets and expenses. Every route here needs its own permission, never just campaigns'. */
@Injectable()
export class CampaignSpending {
  constructor(
    private readonly repository: CampaignsRepository,
    private readonly work: CampaignWork,
    private readonly access: AccessService,
    private readonly people: People,
  ) {}

  async setBudget(change: Change, campaignId: string, input: z.infer<typeof saveCampaignBudget>) {
    await this.work.change(
      change,
      'campaigns.budget.manage',
      campaignId,
      async (scope, campaign, session) => {
        if (campaign.revision !== input.revision) {
          throw campaignStale();
        }
        const { amount } = input;
        const currency =
          amount === null
            ? campaign.currency
            : await this.work.currencyFor(change, scope, campaign, input.currency, session);
        await this.repository.campaigns(scope).updateOne(
          { _id: campaignId },
          {
            $set: {
              ...(amount !== null && { budget: amount }),
              ...(currency && { currency }),
              updatedAt: new Date(),
              updatedBy: change.userId,
            },
            ...(amount === null && { $unset: { budget: true as const } }),
            $inc: { revision: 1 },
          },
          { session },
        );
        // That it changed, not by how much: the audit trail has more readers than budgets do.
        await this.work.record(session, change, 'campaign.budget_changed', campaignId, {
          set: amount !== null,
        });
      },
    );
  }

  async expenses(
    orgId: string,
    userId: string,
    campaignId: string,
    { page, pageSize }: { page: number; pageSize: number },
  ): Promise<CampaignExpenses> {
    const scope = await this.access.require(orgId, userId, 'campaigns.budget.read');
    const campaign = await this.work.find(scope, campaignId);
    const expenses = this.repository.expenses(scope);
    const [total, found, money] = await Promise.all([
      expenses.countDocuments({ campaignId }),
      expenses
        .find(
          { campaignId },
          { sort: { date: -1, _id: 1 }, skip: (page - 1) * pageSize, limit: pageSize },
        )
        .toArray(),
      this.work.money(scope, [campaign]),
    ]);
    const shown = money(campaign);
    if (!shown) {
      throw expenseMissing();
    }
    return { items: await this.views(found), total, page, pageSize, money: shown };
  }

  private async views(expenses: StoredExpense[]): Promise<CampaignExpense[]> {
    const person = await this.people.find(expenses.map(({ addedBy }) => addedBy));
    return expenses.map(({ _id, amount, date, description, channel, addedBy, addedAt }) => ({
      id: _id,
      amount,
      date,
      description,
      channel: channel ?? null,
      addedBy: person(addedBy),
      addedAt: addedAt.toISOString(),
    }));
  }

  async add(
    change: Change,
    campaignId: string,
    input: z.infer<typeof campaignExpenseInput>,
  ): Promise<{ id: string }> {
    await this.work.limit(change.userId);
    const { amount, date, description, channel, operationId } = input;
    try {
      return await this.work.transaction(
        change,
        'campaigns.budget.manage',
        async (scope, session) => {
          const expenses = this.repository.expenses(scope);
          const prior = await expenses.findOne({ operationId }, { session });
          if (prior) {
            return { id: prior._id };
          }
          const campaign = await this.work.lock(scope, campaignId, session);
          if (campaign.archivedAt) {
            throw campaignArchived();
          }
          const currency = await this.work.currencyFor(
            change,
            scope,
            campaign,
            input.currency,
            session,
          );
          await this.keepCurrency(scope, campaign, currency, session);
          const _id = randomUUID();
          await expenses.insertOne(
            {
              _id,
              orgId: scope.orgId,
              campaignId,
              amount,
              date,
              description,
              ...(channel && { channel }),
              addedBy: change.userId,
              addedAt: new Date(),
              operationId,
            },
            { session },
          );
          await this.work.record(session, change, 'campaign.expense_added', campaignId, {
            expenseId: _id,
          });
          return { id: _id };
        },
      );
    } catch (error) {
      if (duplicateOn(error, campaignIndexes.expenseOperation)) {
        return this.add(change, campaignId, input);
      }
      throw error;
    }
  }

  private async keepCurrency(
    scope: WorkspaceScope,
    campaign: Campaign,
    currency: NonNullable<Campaign['currency']>,
    session: ClientSession,
  ) {
    if (!campaign.currency) {
      await this.repository
        .campaigns(scope)
        .updateOne({ _id: campaign._id }, { $set: { currency } }, { session });
    }
  }

  async update(
    change: Change,
    campaignId: string,
    expenseId: string,
    input: z.infer<typeof updateCampaignExpense>,
  ) {
    const { channel, ...rest } = input;
    const given = Object.fromEntries(
      Object.entries(rest).filter(([, value]) => value !== undefined),
    );
    await this.work.change(
      change,
      'campaigns.budget.manage',
      campaignId,
      async (scope, _campaign, session) => {
        const changes = {
          ...(Object.keys({ ...given, ...(channel && { channel }) }).length > 0 && {
            $set: { ...given, ...(channel && { channel }) },
          }),
          ...(channel === null && { $unset: { channel: true as const } }),
        };
        const expenses = this.repository.expenses(scope);
        const found = await expenses.findOne({ _id: expenseId, campaignId }, { session });
        if (!found) {
          throw expenseMissing();
        }
        if (Object.keys(changes).length === 0) {
          return;
        }
        await expenses.updateOne({ _id: expenseId }, changes, { session });
        await this.work.record(session, change, 'campaign.expense_changed', campaignId, {
          expenseId,
        });
      },
    );
  }

  async remove(change: Change, campaignId: string, expenseId: string) {
    await this.work.change(
      change,
      'campaigns.budget.manage',
      campaignId,
      async (scope, _campaign, session) => {
        const { deletedCount } = await this.repository
          .expenses(scope)
          .deleteOne({ _id: expenseId, campaignId }, { session });
        if (deletedCount === 0) {
          throw expenseMissing();
        }
        await this.work.record(session, change, 'campaign.expense_removed', campaignId, {
          expenseId,
        });
      },
    );
  }
}
