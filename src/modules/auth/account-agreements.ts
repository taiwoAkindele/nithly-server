import type { accountAgreements } from '@nithly/contracts';
import type { ClientSession } from 'mongodb';
import type { z } from 'zod';
import { ApiException } from '../../common/http.js';
import type { Config } from '../../config/config.js';
import type { AccountAgreementRecord } from '../../core/users.repository.js';
import type { AuditService } from '../../platform/audit/audit.service.js';

/** Refuses to create an account while Nithly hasn't published its Terms and Privacy Policy. */
export const requireAccountAgreements = (config: Pick<Config, 'accountAgreements'>) => {
  if (!config.accountAgreements) {
    throw new ApiException(
      503,
      'unavailable',
      'Sign-up opens once Nithly publishes its Terms of Service and Privacy Policy.',
    );
  }
  return config.accountAgreements;
};

/**
 * The record of what a new account agreed to: the versions it sent must be the ones published
 * now, or the person saw another page than the one they're agreeing to.
 */
export const acceptedAccountAgreements = (
  config: Pick<Config, 'accountAgreements'>,
  input: z.infer<typeof accountAgreements>,
  now: Date,
): AccountAgreementRecord => {
  const current = requireAccountAgreements(config);
  if (
    current.termsVersion !== input.termsVersion ||
    current.privacyVersion !== input.privacyVersion
  ) {
    throw new ApiException(
      409,
      'stale_agreements',
      'Nithly’s Terms or Privacy Policy changed since you opened this page. Reload it to see the current versions.',
    );
  }
  return {
    termsVersion: current.termsVersion,
    privacyVersion: current.privacyVersion,
    acceptedAt: now,
  };
};

/** Records the acceptance in the transaction that creates the account. */
export const auditAccountAgreements = (
  audit: AuditService,
  session: ClientSession,
  userId: string,
  record: AccountAgreementRecord,
  request: string,
) =>
  audit.record(session, {
    scope: 'account',
    actorUserId: userId,
    action: 'account.agreements_accepted',
    resource: { type: 'account', id: userId },
    requestId: request,
    details: { termsVersion: record.termsVersion, privacyVersion: record.privacyVersion },
  });
