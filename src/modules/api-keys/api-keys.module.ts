import { Module } from '@nestjs/common';
import { AccessModule } from '../../platform/access/access.module.js';
import { SubmissionsModule } from '../submissions/index.js';
import { WebsitesModule } from '../websites/index.js';
import { ApiKeyGuard } from './api-key.guard.js';
import { ApiKeyRecordsModule } from './api-key-records.module.js';
import { ApiKeysController } from './api-keys.controller.js';
import { ApiKeysService } from './api-keys.service.js';
import { ApiSubmissionsController } from './api-submissions.controller.js';

@Module({
  imports: [AccessModule, ApiKeyRecordsModule, WebsitesModule, SubmissionsModule],
  controllers: [ApiKeysController, ApiSubmissionsController],
  providers: [ApiKeysService, ApiKeyGuard],
})
export class ApiKeysModule {}
