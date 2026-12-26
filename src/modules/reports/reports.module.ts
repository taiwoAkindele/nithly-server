import { Module } from '@nestjs/common';
import { AccessModule } from '../../platform/access/access.module.js';
import { AuthModule } from '../auth/index.js';
import { FormCatalogModule } from '../form-catalog/index.js';
import { SubmissionsModule } from '../submissions/index.js';
import { WebsitesModule } from '../websites/index.js';
import { ReportsController } from './reports.controller.js';
import { Reports } from './reports.service.js';

@Module({
  imports: [AuthModule, AccessModule, FormCatalogModule, WebsitesModule, SubmissionsModule],
  controllers: [ReportsController],
  providers: [Reports],
})
export class ReportsModule {}
