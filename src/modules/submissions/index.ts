/**
 * The submissions module's public interface. Other modules import from here only; everything else in
 * this folder is internal (lint-enforced).
 */
export { ConsentRecords } from './consent-records.js';
export { ConversionRecords } from './conversion-records.js';
export {
  type AutomationResponse,
  type ContactResponse,
  ResponseRecords,
} from './response-records.js';
export type {
  AnswerValue,
  ConsentRecord,
  ContactMark,
  Submission,
} from './submissions.repository.js';
export { SubmissionsModule } from './submissions.module.js';
export { SubmissionService, submissionAccepted, submissionChanged } from './submissions.service.js';
export { issueAttempt } from './attempt-token.js';
