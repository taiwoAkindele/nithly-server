import type { DeliveryStatus } from '@nithly/contracts';

/** What the provider can report, by the name of its event. */
export type Report =
  'sent' | 'delivered' | 'delayed' | 'bounced' | 'complained' | 'blocked' | 'failed';

/**
 * How much each status says. Reports arrive late and in any order, so one only replaces a status
 * that says less: a delivery reported after a complaint about the same email changes nothing.
 */
const weight: Record<DeliveryStatus, number> = {
  not_sent: 0,
  sending: 0,
  unconfirmed: 1,
  sent: 2,
  delayed: 3,
  delivered: 4,
  failed: 5,
  blocked: 6,
  bounced: 6,
  complained: 7,
};

export const isProblem = (status: DeliveryStatus) => weight[status] >= weight.failed;
/** The provider had it, whatever became of it then. */
export const wasAccepted = (status: DeliveryStatus) => weight[status] >= weight.sent;
export const replaces = (report: Report, status: DeliveryStatus) => weight[report] > weight[status];
