import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { ClientSession, Document } from 'mongodb';
import type { Scope } from '../../database/tenant-collection.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { Erasure } from '../../platform/erasure/erasure.js';
import { AnalyticsRepository } from './analytics.repository.js';
import { ClosedVisits } from './closed-visits.js';

/** Moves a visit's number of accepted responses by one, never below none, and what follows from it. */
const move = (by: 1 | -1): Document[] => [
  { $set: { acceptedResponses: { $max: [0, { $add: ['$acceptedResponses', by] }] } } },
  { $set: { converted: { $gt: ['$acceptedResponses', 0] } } },
];
/** A response doesn't wait longer than this for each step of linking it to its visit. */
const linkTimeoutMs = 1_000;
/** How many used references a visit remembers: far more than anyone sends in two minutes. */
const usedKept = 50;
/** A visit whose responses have all been counted by servers that keep a number of them. */
const counting = (visitId: string) => ({
  _id: visitId,
  acceptedResponses: { $exists: true },
});

/**
 * Which visit each response was sent in, kept for one purpose: a spam review, days later, has to
 * correct whether that visit converted. The record holds the two references and whether the
 * response counts, nothing else. No API, export or log carries it. It is workspace-scoped, goes
 * with the response, with the visit, when the visitor deletes their analytics, and when the visit
 * expires. Someone who can read the whole database could follow it; see docs/privacy-operations.md.
 *
 * Every method runs in the caller's transaction, so a response, its conversion and its visit
 * change together or not at all.
 */
@Injectable()
export class VisitOutcomes implements OnModuleInit {
  constructor(
    private readonly analytics: AnalyticsRepository,
    private readonly closed: ClosedVisits,
    private readonly erasure: Erasure,
  ) {}

  onModuleInit() {
    this.erasure.register({
      name: 'analytics',
      collections: ['visit_outcomes'],
      // The visit keeps its number: a deleted response's conversion still counts.
      eraseResponses: async (session, scope, ids) => {
        await this.analytics.outcomes(scope).deleteMany({ _id: { $in: ids } }, { session });
      },
    });
  }

  /**
   * Links a response to its visit as it is stored, counted or not. False when nothing may be tied
   * to the visit now: the visitor withdrew or had it deleted since it was looked up, or another
   * response has used the reference. The response then has no source.
   */
  async record(
    scope: WorkspaceScope,
    {
      submissionId,
      visitId,
      once,
      counted,
    }: { submissionId: string; visitId: string; once: string; counted: boolean },
    session: ClientSession,
  ) {
    const sessions = this.analytics.sessions(scope);
    const found = await sessions.findOne(
      { _id: visitId },
      {
        session,
        projection: { environmentId: 1, sessionId: 1, visitorId: 1 },
        maxTimeMS: linkTimeoutMs,
      },
    );
    if (!found) {
      return false;
    }
    const { environmentId, sessionId, visitorId } = found;
    const closed = await this.closed.among(scope, environmentId, [sessionId, visitorId], session);
    if (closed.size > 0) {
      return false;
    }
    // Written even for spam, so a withdrawal or deletion at the same moment conflicts with this.
    const visit = await sessions.findOneAndUpdate(
      { ...counting(visitId), withdrawnAt: { $exists: false }, used: { $ne: once } },
      [
        ...(counted ? move(1) : []),
        {
          $set: {
            outcomeRevision: nextRevision,
            used: {
              $slice: [
                { $concatArrays: [{ $ifNull: ['$used', []] }, [{ $literal: once }]] },
                -usedKept,
              ],
            },
          },
        },
      ],
      {
        session,
        projection: { expiresAt: 1 },
        returnDocument: 'after',
        maxTimeMS: linkTimeoutMs,
      },
    );
    if (!visit) {
      return false;
    }

    await this.analytics.outcomes(scope).insertOne(
      {
        _id: submissionId,
        orgId: scope.orgId,
        visitId,
        counted,
        expiresAt: visit.expiresAt,
      },
      { session, maxTimeMS: linkTimeoutMs },
    );
    return true;
  }

  /**
   * Makes a response count, or not, towards its visit. Asking again changes nothing. False when
   * nothing links it to a visit any more, or ever did.
   */
  async settle(
    scope: WorkspaceScope,
    submissionId: string,
    counted: boolean,
    session: ClientSession,
  ) {
    const outcomes = this.analytics.outcomes(scope);
    const link = await outcomes.findOneAndUpdate(
      { _id: submissionId },
      { $set: { counted } },
      { session, returnDocument: 'before' },
    );
    if (!link) {
      return false;
    }
    if (link.counted !== counted) {
      await this.analytics
        .sessions(scope)
        .updateOne(
          counting(link.visitId),
          [...move(counted ? 1 : -1), { $set: { outcomeRevision: nextRevision } }],
          { session },
        );
    }
    return true;
  }

  /** Links of responses that didn't count when last looked at, oldest first, in batches by ID. */
  uncounted(scope: Scope, after: string, limit: number) {
    return this.analytics
      .outcomes(scope)
      .find(
        { counted: false, _id: { $gt: after } },
        { projection: { orgId: 1 }, sort: { _id: 1 }, limit },
      )
      .toArray();
  }
}

/** Raised by every change, as a lock; it says nothing about when or by what. */
const nextRevision = { $add: [{ $ifNull: ['$outcomeRevision', 0] }, 1] };
