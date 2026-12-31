/**
 * The auth module's public interface. Other modules import from here only; everything else in
 * this folder is internal (lint-enforced).
 */
export { AuthModule } from './auth.module.js';
export { PasswordAuthModule } from './password-auth.module.js';
export { CurrentSession, CurrentUser, type Principal } from './session.guard.js';
export type { Session } from './sessions.repository.js';
