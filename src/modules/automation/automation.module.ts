import { Module } from '@nestjs/common';
import { AccessModule } from '../../platform/access/access.module.js';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { ErasureModule } from '../../platform/erasure/erasure.module.js';
import { JobsModule } from '../../platform/jobs/jobs.module.js';
import { SafetyModule } from '../../platform/safety/safety.module.js';
import { AuthModule } from '../auth/index.js';
import { ApiKeyRecordsModule } from '../api-keys/index.js';
import { ContactsModule } from '../contacts/index.js';
import { FormCatalogModule } from '../form-catalog/index.js';
import { MessagingModule } from '../messaging/index.js';
import { SubmissionsModule } from '../submissions/index.js';
import { WebsitesModule } from '../websites/index.js';
import { AddTagsAction } from './actions/add-tags.js';
import { ConfirmByEmailAction } from './actions/confirm-by-email.js';
import { AutomationRecovery } from './automation-recovery.js';
import { AutomationUpkeep } from './automation-upkeep.js';
import {
  WorkflowEmailController,
  WorkflowRunsController,
  WorkflowsController,
} from './automation.controller.js';
import { AutomationRepository } from './automation.repository.js';
import { Definitions } from './definitions.js';
import { Engine } from './engine.js';
import { FormConfirmations } from './form-confirmations.js';
import { RunHistory } from './run-history.js';
import { FormResponseTrigger } from './triggers/form-response.js';
import { WorkflowEmail } from './workflow-email.js';
import { Workflows } from './workflows.service.js';

@Module({
  imports: [
    AuthModule,
    AccessModule,
    AuditModule,
    JobsModule,
    ErasureModule,
    FormCatalogModule,
    WebsitesModule,
    SubmissionsModule,
    ContactsModule,
    ApiKeyRecordsModule,
    MessagingModule,
    SafetyModule,
  ],
  controllers: [WorkflowsController, WorkflowRunsController, WorkflowEmailController],
  providers: [
    AutomationRepository,
    Definitions,
    Engine,
    FormResponseTrigger,
    AddTagsAction,
    ConfirmByEmailAction,
    Workflows,
    WorkflowEmail,
    RunHistory,
    AutomationUpkeep,
    AutomationRecovery,
    FormConfirmations,
  ],
  exports: [AutomationUpkeep, FormConfirmations],
})
export class AutomationModule {}
