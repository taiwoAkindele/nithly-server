import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import {
  addReplyAddress,
  createWorkflow,
  type EmailContent,
  id,
  previewEmail,
  publishWorkflow,
  type SearchWorkflowRuns,
  searchWorkflowRuns,
  updateWorkflow,
  type WorkflowPageQuery,
  workflowPageQuery,
  type WorkflowVersionQuery,
  workflowVersionQuery,
} from '@nithly/contracts';
import type { Response } from 'express';
import type { z } from 'zod';
import { requestId, Validate } from '../../common/http.js';
import { ForOlderDashboards, olderDashboard } from '../../common/older-dashboards.js';
import type { User } from '../../core/users.repository.js';
import { CurrentUser } from '../auth/index.js';
import { RunHistory } from './run-history.js';
import { WorkflowEmail } from './workflow-email.js';
import { type Change, Workflows } from './workflows.service.js';

const OrgId = () => Param('orgId', new Validate(id));
const WorkflowId = () => Param('workflowId', new Validate(id));
const Reply = () => Res({ passthrough: true });
const by = (user: User, orgId: string, response: Response): Change => ({
  orgId,
  userId: user._id,
  requestId: requestId(response),
});

@Controller('organizations/:orgId/workflows')
export class WorkflowsController {
  constructor(private readonly workflows: Workflows) {}

  @Get()
  @ForOlderDashboards(olderDashboard.workflowPage, 3)
  async page(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @Query(new Validate(workflowPageQuery)) query: WorkflowPageQuery,
  ) {
    return this.workflows.page(orgId, user._id, query);
  }

  @Post()
  async create(
    @CurrentUser() user: User,
    @Reply() response: Response,
    @OrgId() orgId: string,
    @Body(new Validate(createWorkflow)) body: z.infer<typeof createWorkflow>,
  ) {
    return this.workflows.create(by(user, orgId, response), body);
  }

  @Get('options')
  async options(@CurrentUser() user: User, @OrgId() orgId: string) {
    return this.workflows.options(orgId, user._id);
  }

  @Get(':workflowId')
  @ForOlderDashboards(olderDashboard.workflow, 4)
  async detail(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @WorkflowId() workflowId: string,
  ) {
    return this.workflows.detail(orgId, user._id, workflowId);
  }

  @Get(':workflowId/versions')
  async versions(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @WorkflowId() workflowId: string,
    @Query(new Validate(workflowVersionQuery)) query: WorkflowVersionQuery,
  ) {
    return this.workflows.versions(orgId, user._id, workflowId, query);
  }

  @Patch(':workflowId')
  @ForOlderDashboards(olderDashboard.workflow, 4)
  async update(
    @CurrentUser() user: User,
    @Reply() response: Response,
    @OrgId() orgId: string,
    @WorkflowId() workflowId: string,
    @Body(new Validate(updateWorkflow)) body: z.infer<typeof updateWorkflow>,
  ) {
    await this.workflows.update(by(user, orgId, response), workflowId, body);
    return this.workflows.detail(orgId, user._id, workflowId);
  }

  @Post(':workflowId/publish')
  @ForOlderDashboards(olderDashboard.workflow, 4)
  @HttpCode(200)
  async publish(
    @CurrentUser() user: User,
    @Reply() response: Response,
    @OrgId() orgId: string,
    @WorkflowId() workflowId: string,
    @Body(new Validate(publishWorkflow)) body: z.infer<typeof publishWorkflow>,
  ) {
    await this.workflows.publish(by(user, orgId, response), workflowId, body);
    return this.workflows.detail(orgId, user._id, workflowId);
  }

  @Post(':workflowId/resume')
  @ForOlderDashboards(olderDashboard.workflow, 4)
  @HttpCode(200)
  async resume(
    @CurrentUser() user: User,
    @Reply() response: Response,
    @OrgId() orgId: string,
    @WorkflowId() workflowId: string,
  ) {
    await this.workflows.resume(by(user, orgId, response), workflowId);
    return this.workflows.detail(orgId, user._id, workflowId);
  }

  @Post(':workflowId/pause')
  @ForOlderDashboards(olderDashboard.workflow, 4)
  @HttpCode(200)
  async pause(
    @CurrentUser() user: User,
    @Reply() response: Response,
    @OrgId() orgId: string,
    @WorkflowId() workflowId: string,
  ) {
    await this.workflows.pause(by(user, orgId, response), workflowId);
    return this.workflows.detail(orgId, user._id, workflowId);
  }

  @Post(':workflowId/archive')
  @ForOlderDashboards(olderDashboard.workflow, 4)
  @HttpCode(200)
  async archive(
    @CurrentUser() user: User,
    @Reply() response: Response,
    @OrgId() orgId: string,
    @WorkflowId() workflowId: string,
  ) {
    await this.workflows.setArchived(by(user, orgId, response), workflowId, true);
    return this.workflows.detail(orgId, user._id, workflowId);
  }

  @Post(':workflowId/restore')
  @ForOlderDashboards(olderDashboard.workflow, 4)
  @HttpCode(200)
  async restore(
    @CurrentUser() user: User,
    @Reply() response: Response,
    @OrgId() orgId: string,
    @WorkflowId() workflowId: string,
  ) {
    await this.workflows.setArchived(by(user, orgId, response), workflowId, false);
    return this.workflows.detail(orgId, user._id, workflowId);
  }

  @Delete(':workflowId')
  async remove(
    @CurrentUser() user: User,
    @Reply() response: Response,
    @OrgId() orgId: string,
    @WorkflowId() workflowId: string,
  ) {
    await this.workflows.remove(by(user, orgId, response), workflowId);
    return { ok: true };
  }
}

@Controller('organizations/:orgId/workflow-email')
export class WorkflowEmailController {
  constructor(private readonly email: WorkflowEmail) {}

  @Get()
  async sending(@CurrentUser() user: User, @OrgId() orgId: string) {
    return this.email.sending(orgId, user._id);
  }

  /** Not a change: posted so what is written is never part of a web address. */
  @Post('preview')
  @HttpCode(200)
  async preview(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @Body(new Validate(previewEmail)) body: EmailContent,
  ) {
    return this.email.preview(orgId, user, body);
  }

  @Post('test')
  @HttpCode(200)
  async test(
    @CurrentUser() user: User,
    @Reply() response: Response,
    @OrgId() orgId: string,
    @Body(new Validate(previewEmail)) body: EmailContent,
  ) {
    return this.email.test(by(user, orgId, response), user, body);
  }

  @Get('reply-addresses')
  async replyAddresses(@CurrentUser() user: User, @OrgId() orgId: string) {
    return this.email.replyAddresses(orgId, user._id);
  }

  @Post('reply-addresses')
  async addReplyAddress(
    @CurrentUser() user: User,
    @Reply() response: Response,
    @OrgId() orgId: string,
    @Body(new Validate(addReplyAddress)) { email }: z.infer<typeof addReplyAddress>,
  ) {
    return this.email.addReplyAddress(by(user, orgId, response), email);
  }

  @Delete('reply-addresses/:addressId')
  async removeReplyAddress(
    @CurrentUser() user: User,
    @Reply() response: Response,
    @OrgId() orgId: string,
    @Param('addressId', new Validate(id)) addressId: string,
  ) {
    await this.email.removeReplyAddress(by(user, orgId, response), addressId);
    return { ok: true };
  }
}

@Controller('organizations/:orgId/workflow-runs')
export class WorkflowRunsController {
  constructor(private readonly history: RunHistory) {}

  /** A search, not a change: it is posted so an address is never part of a web address. */
  @Post('search')
  @HttpCode(200)
  async search(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @Body(new Validate(searchWorkflowRuns)) body: SearchWorkflowRuns,
  ) {
    return this.history.search(orgId, user._id, body);
  }

  @Get(':runId')
  async detail(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @Param('runId', new Validate(id)) runId: string,
  ) {
    return this.history.detail(orgId, user._id, runId);
  }
}
