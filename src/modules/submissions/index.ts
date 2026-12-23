/**
 * The submissions module's public interface. Other modules import from here only; everything else in
 * this folder is internal (lint-enforced).
 */
export { ResponseRecords } from './response-records.js';
export type { Submission } from './submissions.repository.js';
export { SubmissionsModule } from './submissions.module.js';
export { SubmissionService, submissionAccepted } from './submissions.service.js';
export { issueAttempt } from './attempt-token.js';
