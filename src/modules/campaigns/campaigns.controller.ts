import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import {
  addCampaignAsset,
  assetCampaignsQuery,
  type CampaignAssetType,
  campaignExpenseInput,
  campaignExpensesQuery,
  campaignExportRequest,
  type CampaignPageQuery,
  campaignPageQuery,
  type CampaignPerformanceQuery,
  campaignPerformanceQuery,
  claimCampaignName,
  createCampaign,
  createTrackingLink,
  id,
  previewCampaignNames,
  saveCampaignBudget,
  type TrackingLinkPageQuery,
  trackingLinkPageQuery,
  unclaimedNamesQuery,
  updateCampaign,
  updateCampaignExpense,
  updateTrackingLink,
} from '@nithly/contracts';
import type { Response } from 'express';
import type { z } from 'zod';
import { requestId, Validate } from '../../common/http.js';
import type { User } from '../../core/users.repository.js';
import { CurrentUser } from '../auth/index.js';
import { CampaignAssets } from './campaign-assets.service.js';
import { CampaignExports } from './campaign-exports.js';
import { CampaignLinks } from './campaign-links.service.js';
import { CampaignNames } from './campaign-names.service.js';
import { CampaignResultsReader } from './campaign-performance.service.js';
import { CampaignSpending } from './campaign-spending.service.js';
import { Campaigns } from './campaigns.service.js';
import type { Change } from './campaign-work.js';

const OrgId = () => Param('orgId', new Validate(id));
const CampaignId = () => Param('campaignId', new Validate(id));
const Reply = () => Res({ passthrough: true });
const by = (user: User, orgId: string, response: Response): Change => ({
  orgId,
  userId: user._id,
  requestId: requestId(response),
});

@Controller('organizations/:orgId/campaigns')
export class CampaignsController {
  constructor(
    private readonly campaigns: Campaigns,
    private readonly names: CampaignNames,
    private readonly assets: CampaignAssets,
    private readonly results: CampaignResultsReader,
    private readonly spending: CampaignSpending,
  ) {}

  @Get()
  async page(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @Query(new Validate(campaignPageQuery)) query: CampaignPageQuery,
  ) {
    return this.campaigns.page(orgId, user._id, query);
  }

  @Post()
  async create(
    @CurrentUser() user: User,
    @Reply() response: Response,
    @OrgId() orgId: string,
    @Body(new Validate(createCampaign)) body: z.infer<typeof createCampaign>,
  ) {
    return this.campaigns.create(by(user, orgId, response), body);
  }

  @Get('options')
  async options(@CurrentUser() user: User, @OrgId() orgId: string) {
    return this.campaigns.options(orgId, user._id);
  }

  @Get('for-asset')
  async forAsset(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @Query(new Validate(assetCampaignsQuery)) query: { type: CampaignAssetType; ref: string },
  ) {
    return this.assets.campaignsOf(orgId, user._id, query);
  }

  @Get(':campaignId')
  async detail(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @CampaignId() campaignId: string,
  ) {
    return this.campaigns.detail(orgId, user._id, campaignId);
  }

  @Patch(':campaignId')
  async update(
    @CurrentUser() user: User,
    @Reply() response: Response,
    @OrgId() orgId: string,
    @CampaignId() campaignId: string,
    @Body(new Validate(updateCampaign)) body: z.infer<typeof updateCampaign>,
  ) {
    await this.campaigns.update(by(user, orgId, response), campaignId, body);
    return this.campaigns.detail(orgId, user._id, campaignId);
  }

  @Post(':campaignId/start')
  @HttpCode(200)
  async start(
    @CurrentUser() user: User,
    @Reply() response: Response,
    @OrgId() orgId: string,
    @CampaignId() campaignId: string,
  ) {
    await this.campaigns.start(by(user, orgId, response), campaignId);
    return this.campaigns.detail(orgId, user._id, campaignId);
  }

  @Post(':campaignId/end')
  @HttpCode(200)
  async end(
    @CurrentUser() user: User,
    @Reply() response: Response,
    @OrgId() orgId: string,
    @CampaignId() campaignId: string,
  ) {
    await this.campaigns.end(by(user, orgId, response), campaignId);
    return this.campaigns.detail(orgId, user._id, campaignId);
  }

  @Post(':campaignId/archive')
  @HttpCode(200)
  async archive(
    @CurrentUser() user: User,
    @Reply() response: Response,
    @OrgId() orgId: string,
    @CampaignId() campaignId: string,
  ) {
    await this.campaigns.setArchived(by(user, orgId, response), campaignId, true);
    return this.campaigns.detail(orgId, user._id, campaignId);
  }

  @Post(':campaignId/restore')
  @HttpCode(200)
  async restore(
    @CurrentUser() user: User,
    @Reply() response: Response,
    @OrgId() orgId: string,
    @CampaignId() campaignId: string,
  ) {
    await this.campaigns.setArchived(by(user, orgId, response), campaignId, false);
    return this.campaigns.detail(orgId, user._id, campaignId);
  }

  @Get(':campaignId/performance')
  async performance(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @CampaignId() campaignId: string,
    @Query(new Validate(campaignPerformanceQuery)) query: CampaignPerformanceQuery,
  ) {
    return this.results.performance(orgId, user._id, campaignId, query);
  }

  @Post(':campaignId/names')
  async addName(
    @CurrentUser() user: User,
    @Reply() response: Response,
    @OrgId() orgId: string,
    @CampaignId() campaignId: string,
    @Body(new Validate(claimCampaignName)) body: z.infer<typeof claimCampaignName>,
  ) {
    await this.names.add(by(user, orgId, response), campaignId, body.name);
    return this.campaigns.detail(orgId, user._id, campaignId);
  }

  @Delete(':campaignId/names/:nameId')
  async removeName(
    @CurrentUser() user: User,
    @Reply() response: Response,
    @OrgId() orgId: string,
    @CampaignId() campaignId: string,
    @Param('nameId', new Validate(id)) nameId: string,
  ) {
    await this.names.remove(by(user, orgId, response), campaignId, nameId);
    return this.campaigns.detail(orgId, user._id, campaignId);
  }

  @Get(':campaignId/assets')
  async assetList(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @CampaignId() campaignId: string,
    @Query(new Validate(campaignPerformanceQuery)) query: CampaignPerformanceQuery,
  ) {
    return this.results.assetResults(orgId, user._id, campaignId, query);
  }

  @Post(':campaignId/assets')
  async addAsset(
    @CurrentUser() user: User,
    @Reply() response: Response,
    @OrgId() orgId: string,
    @CampaignId() campaignId: string,
    @Body(new Validate(addCampaignAsset)) body: z.infer<typeof addCampaignAsset>,
  ) {
    return this.assets.add(by(user, orgId, response), campaignId, body);
  }

  @Delete(':campaignId/assets/:assetId')
  async removeAsset(
    @CurrentUser() user: User,
    @Reply() response: Response,
    @OrgId() orgId: string,
    @CampaignId() campaignId: string,
    @Param('assetId', new Validate(id)) assetId: string,
  ) {
    await this.assets.remove(by(user, orgId, response), campaignId, assetId);
    return { ok: true as const };
  }

  @Put(':campaignId/budget')
  async budget(
    @CurrentUser() user: User,
    @Reply() response: Response,
    @OrgId() orgId: string,
    @CampaignId() campaignId: string,
    @Body(new Validate(saveCampaignBudget)) body: z.infer<typeof saveCampaignBudget>,
  ) {
    await this.spending.setBudget(by(user, orgId, response), campaignId, body);
    return this.campaigns.detail(orgId, user._id, campaignId);
  }

  @Get(':campaignId/expenses')
  async expenses(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @CampaignId() campaignId: string,
    @Query(new Validate(campaignExpensesQuery)) query: z.infer<typeof campaignExpensesQuery>,
  ) {
    return this.spending.expenses(orgId, user._id, campaignId, query);
  }

  @Post(':campaignId/expenses')
  async addExpense(
    @CurrentUser() user: User,
    @Reply() response: Response,
    @OrgId() orgId: string,
    @CampaignId() campaignId: string,
    @Body(new Validate(campaignExpenseInput)) body: z.infer<typeof campaignExpenseInput>,
  ) {
    return this.spending.add(by(user, orgId, response), campaignId, body);
  }

  @Patch(':campaignId/expenses/:expenseId')
  async updateExpense(
    @CurrentUser() user: User,
    @Reply() response: Response,
    @OrgId() orgId: string,
    @CampaignId() campaignId: string,
    @Param('expenseId', new Validate(id)) expenseId: string,
    @Body(new Validate(updateCampaignExpense)) body: z.infer<typeof updateCampaignExpense>,
  ) {
    await this.spending.update(by(user, orgId, response), campaignId, expenseId, body);
    return { ok: true as const };
  }

  @Delete(':campaignId/expenses/:expenseId')
  async removeExpense(
    @CurrentUser() user: User,
    @Reply() response: Response,
    @OrgId() orgId: string,
    @CampaignId() campaignId: string,
    @Param('expenseId', new Validate(id)) expenseId: string,
  ) {
    await this.spending.remove(by(user, orgId, response), campaignId, expenseId);
    return { ok: true as const };
  }
}

@Controller('organizations/:orgId/campaign-links')
export class CampaignLinksController {
  constructor(private readonly links: CampaignLinks) {}

  @Get()
  async page(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @Query(new Validate(trackingLinkPageQuery)) query: TrackingLinkPageQuery,
  ) {
    return this.links.page(orgId, user._id, query);
  }

  @Post()
  async create(
    @CurrentUser() user: User,
    @Reply() response: Response,
    @OrgId() orgId: string,
    @Body(new Validate(createTrackingLink)) body: z.infer<typeof createTrackingLink>,
  ) {
    return this.links.create(by(user, orgId, response), body);
  }

  @Patch(':linkId')
  async update(
    @CurrentUser() user: User,
    @Reply() response: Response,
    @OrgId() orgId: string,
    @Param('linkId', new Validate(id)) linkId: string,
    @Body(new Validate(updateTrackingLink)) body: z.infer<typeof updateTrackingLink>,
  ) {
    return this.links.update(by(user, orgId, response), linkId, body);
  }
}

@Controller('organizations/:orgId/campaign-names')
export class CampaignNamesController {
  constructor(private readonly names: CampaignNames) {}

  @Get('unclaimed')
  async unclaimed(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @Query(new Validate(unclaimedNamesQuery)) query: z.infer<typeof unclaimedNamesQuery>,
  ) {
    return this.names.unclaimed(orgId, user._id, query.q);
  }

  @Post('preview')
  @HttpCode(200)
  async preview(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @Body(new Validate(previewCampaignNames)) body: z.infer<typeof previewCampaignNames>,
  ) {
    return this.names.preview(orgId, user._id, body.names);
  }
}

@Controller('organizations/:orgId/campaign-exports')
export class CampaignExportsController {
  constructor(private readonly exports: CampaignExports) {}

  @Post()
  async create(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @Body(new Validate(campaignExportRequest)) body: z.infer<typeof campaignExportRequest>,
  ) {
    return this.exports.create(orgId, user._id, body);
  }
}
