import { Injectable, type OnModuleInit } from '@nestjs/common';
import {
  type contactExportRequest,
  contactLimits,
  type ContactRow,
  type ResponseExport,
} from '@nithly/contracts';
import type { Response } from 'express';
import type { z } from 'zod';
import { csvHeaders, csvLine, csvStart } from '../../common/csv.js';
import { ApiException } from '../../common/http.js';
import { AccessService } from '../../platform/access/access.service.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Responses } from '../responses/index.js';
import { ContactPresenter } from './contact-presenter.js';
import { CampaignContacts, contactFilter, contactOrder } from './contacts.service.js';
import { type Contact, ContactsRepository } from './contacts.repository.js';

const batch = 500;
const statuses: Record<Contact['status'], string> = {
  new: 'New',
  contacted: 'Contacted',
  qualified: 'Qualified',
  customer: 'Customer',
  not_a_fit: 'Not a fit',
};
const marketing: Record<ContactRow['marketing'], string> = {
  subscribed: 'Subscribed',
  unsubscribed: 'Unsubscribed',
  not_set: 'Not set',
};
const origins: Record<Contact['origin'], string> = {
  form: 'Form',
  manual: 'Added by the team',
  import: 'Imported',
};
const source = (item: ContactRow['originalSource']) =>
  item
    ? [item.source ?? item.referrerHost ?? item.channel, item.campaign].filter(Boolean).join(' / ')
    : '';

/**
 * Contacts as a CSV file, through the same single-use download as responses: chosen now, by
 * identifier, and read when the code is used. Restricted contacts are left out.
 */
@Injectable()
export class ContactExports implements OnModuleInit {
  constructor(
    private readonly repository: ContactsRepository,
    private readonly presenter: ContactPresenter,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly responses: Responses,
    private readonly campaignContacts: CampaignContacts,
  ) {}

  onModuleInit() {
    this.responses.registerDownload('contacts', async (ticket, { userId, session, requestId }) => {
      const scope = await this.access.require(ticket.orgId, userId, 'contacts.export', {
        session,
      });
      await this.audit.record(session, {
        scope: 'workspace',
        orgId: ticket.orgId,
        actorUserId: userId,
        action: 'contacts.exported',
        resource: { type: 'workspace', id: ticket.orgId },
        requestId,
        details: { contacts: ticket.contactIds.length },
      });
      return (response) => this.stream(scope, ticket.contactIds, response);
    });
  }

  async create(
    orgId: string,
    userId: string,
    request: z.infer<typeof contactExportRequest>,
  ): Promise<ResponseExport> {
    const scope = await this.access.require(orgId, userId, 'contacts.export');
    const tooLarge = () =>
      new ApiException(
        422,
        'export_too_large',
        `An export can have ${contactLimits.exportRows.toLocaleString('en')} contacts. Filter the list first.`,
      );
    const campaign =
      'ids' in request
        ? { filter: {}, more: false }
        : await this.campaignContacts.filter(scope, request.campaign);
    if (campaign.more) {
      throw tooLarge();
    }
    const filter =
      'ids' in request
        ? { _id: { $in: request.ids }, state: 'active' as const }
        : { ...contactFilter(request, userId), ...campaign.filter };
    const found = await this.repository
      .contacts(scope)
      .find(
        { $and: [filter, { restrictedAt: { $exists: false } }] },
        {
          projection: { _id: 1 },
          sort: 'ids' in request ? { sortName: 1, _id: 1 } : contactOrder(request),
          limit: contactLimits.exportRows + 1,
          maxTimeMS: 20_000,
        },
      )
      .toArray();
    if (found.length > contactLimits.exportRows) {
      throw tooLarge();
    }
    if (found.length === 0) {
      throw new ApiException(422, 'validation_failed', 'There are no contacts to export.');
    }
    return this.responses.issueDownload(
      scope,
      userId,
      { kind: 'contacts', contactIds: found.map(({ _id }) => _id) },
      found.length,
    );
  }

  private async stream(scope: WorkspaceScope, contactIds: string[], response: Response) {
    csvHeaders(response, `contacts-${new Date().toISOString().slice(0, 10)}.csv`);
    let chunk = `${csvStart}${csvLine([
      'Full name',
      'First name',
      'Last name',
      'Email',
      'Phone number',
      'Company',
      'Job title',
      'Status',
      'Owner',
      'Tags',
      'Marketing',
      'Original source',
      'Latest source',
      'How it was added',
      'Responses',
      'Created (UTC)',
      'Last activity (UTC)',
    ])}`;
    for (let at = 0; at < contactIds.length; at += batch) {
      const ids = contactIds.slice(at, at + batch);
      // Read again now: someone deleted, erased or restricted since isn't written.
      const contacts = await this.repository
        .contacts(scope)
        .find({ _id: { $in: ids }, state: 'active', restrictedAt: { $exists: false } })
        .toArray();
      const order = new Map(ids.map((id, index) => [id, index]));
      contacts.sort((one, other) => (order.get(one._id) ?? 0) - (order.get(other._id) ?? 0));
      const rows = await this.presenter.rows(scope, contacts);
      for (const [index, row] of rows.entries()) {
        const values = contacts[index]?.values ?? {};
        chunk += csvLine([
          values.fullName?.value ?? '',
          values.firstName?.value ?? '',
          values.lastName?.value ?? '',
          row.email ?? '',
          row.phone ?? '',
          row.company ?? '',
          row.jobTitle ?? '',
          statuses[row.status],
          row.owner?.email ?? '',
          row.tags.map(({ name }) => name).join('; '),
          marketing[row.marketing],
          source(row.originalSource),
          source(row.latestSource),
          origins[row.origin],
          String(row.submissionCount),
          row.createdAt,
          row.lastActivityAt,
        ]);
      }
      if (!response.write(chunk) && !response.destroyed) {
        await new Promise<void>((resolve) => {
          response.once('drain', resolve);
          response.once('close', resolve);
        });
      }
      chunk = '';
      if (response.destroyed) {
        return;
      }
    }
    response.end();
  }
}
