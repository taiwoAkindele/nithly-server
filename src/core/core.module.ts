import { Global, Module } from '@nestjs/common';
import { UsersRepository } from './users.repository.js';
import { WorkspacesRepository } from './workspaces.repository.js';

/** People and workspaces: read by access checks, the production gate and most features. */
@Global()
@Module({
  providers: [UsersRepository, WorkspacesRepository],
  exports: [UsersRepository, WorkspacesRepository],
})
export class CoreModule {}
