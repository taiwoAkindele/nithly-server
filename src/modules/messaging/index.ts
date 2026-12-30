/**
 * The messaging module's public interface. Other modules and scripts import from here only;
 * everything else in this folder is internal (lint-enforced).
 */
export { MessagingModule } from './messaging.module.js';
export { CustomerEmail, messageIdOf, type SendRequest, type SendResult } from './customer-email.js';
export { hostnamesIn, oneLine, pageOn, senderName } from './email-content.js';
export {
  ControlRefused,
  EmailControl,
  type Operator,
  type PlatformChange,
  type WorkspaceChange,
} from './email-control.js';
export { EmailHealth } from './email-health.js';
export { emailConfirmed } from './provider-reports.js';
export { ReplyAddresses } from './reply-addresses.js';
export { StopLinks, stopPath } from './stop-links.js';
