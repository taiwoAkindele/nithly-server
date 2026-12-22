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
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  createOrganization,
  id,
  invitationProof,
  invitationPageQuery,
  inviteMember,
  joinInvitedOrganization,
  memberPageQuery,
  renameOrganization,
  type InvitationPageQuery,
  type MemberPageQuery,
} from '@nithly/contracts';
import type { Request, Response } from 'express';
import type { z } from 'zod';
import { requestId, Validate } from '../../common/http.js';
import type { User } from '../../core/users.repository.js';
import { CurrentSession, CurrentUser, SessionGuard } from '../auth/session.guard.js';
import type { Session } from '../auth/sessions.repository.js';
import { OrganizationsService } from './organizations.service.js';

@Controller()
export class OrganizationsController {
  constructor(private readonly orgs: OrganizationsService) {}

  @UseGuards(SessionGuard)
  @Get('organizations')
  async list(@CurrentUser() user: User) {
    return this.orgs.list(user._id);
  }

  @UseGuards(SessionGuard)
  @Post('organizations')
  async create(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Body(new Validate(createOrganization)) body: z.infer<typeof createOrganization>,
  ) {
    return this.orgs.create(user._id, body, requestId(response));
  }

  @UseGuards(SessionGuard)
  @Get('organizations/:orgId')
  async get(@CurrentUser() user: User, @Param('orgId', new Validate(id)) orgId: string) {
    return this.orgs.get(orgId, user._id);
  }

  @UseGuards(SessionGuard)
  @Patch('organizations/:orgId')
  async rename(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Body(new Validate(renameOrganization)) body: z.infer<typeof renameOrganization>,
  ) {
    return this.orgs.rename(orgId, user._id, body, requestId(response));
  }

  @UseGuards(SessionGuard)
  @Get('organizations/:orgId/members')
  async members(@CurrentUser() user: User, @Param('orgId', new Validate(id)) orgId: string) {
    return this.orgs.members(orgId, user._id);
  }

  @UseGuards(SessionGuard)
  @Get('organizations/:orgId/invitations')
  async invitations(@CurrentUser() user: User, @Param('orgId', new Validate(id)) orgId: string) {
    return this.orgs.invitations(orgId, user._id);
  }

  @UseGuards(SessionGuard)
  @Get('organizations/:orgId/members/page')
  async membersPage(
    @CurrentUser() user: User,
    @Param('orgId', new Validate(id)) orgId: string,
    @Query(new Validate(memberPageQuery)) query: MemberPageQuery,
  ) {
    return this.orgs.membersPage(orgId, user._id, query);
  }

  @UseGuards(SessionGuard)
  @Get('organizations/:orgId/invitations/page')
  async invitationsPage(
    @CurrentUser() user: User,
    @Param('orgId', new Validate(id)) orgId: string,
    @Query(new Validate(invitationPageQuery)) query: InvitationPageQuery,
  ) {
    return this.orgs.invitationsPage(orgId, user._id, query);
  }

  @UseGuards(SessionGuard)
  @Get('organizations/:orgId/seats')
  async seats(@CurrentUser() user: User, @Param('orgId', new Validate(id)) orgId: string) {
    return this.orgs.seats(orgId, user._id);
  }

  @UseGuards(SessionGuard)
  @Post('organizations/:orgId/invitations')
  async invite(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Body(new Validate(inviteMember)) body: z.infer<typeof inviteMember>,
  ) {
    return this.orgs.invite(orgId, user._id, body, requestId(response));
  }

  @UseGuards(SessionGuard)
  @Post('organizations/:orgId/invitations/:inviteId/resend')
  async resendInvite(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('inviteId', new Validate(id)) inviteId: string,
  ) {
    return this.orgs.invite(orgId, user._id, { id: inviteId }, requestId(response));
  }

  @UseGuards(SessionGuard)
  @Delete('organizations/:orgId/invitations/:inviteId')
  async cancelInvite(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('inviteId', new Validate(id)) inviteId: string,
  ) {
    return this.orgs.cancelInvite(orgId, user._id, inviteId, requestId(response));
  }

  @UseGuards(SessionGuard)
  @Delete('organizations/:orgId/members/:membershipId')
  async removeMember(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('membershipId', new Validate(id)) membershipId: string,
  ) {
    return this.orgs.removeMember(orgId, user._id, membershipId, requestId(response));
  }

  @UseGuards(SessionGuard)
  @Post('invitations/accept')
  @HttpCode(200)
  async accept(
    @CurrentSession() session: Session,
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.orgs.accept({ session, user }, requestId(response));
  }

  @UseGuards(SessionGuard)
  @Get('invitations/:inviteId')
  async preview(@CurrentUser() user: User, @Param('inviteId', new Validate(id)) inviteId: string) {
    return this.orgs.preview(inviteId, user.email);
  }

  @UseGuards(SessionGuard)
  @Post('invitations/:inviteId/accept')
  @HttpCode(200)
  async acceptLink(
    @CurrentSession() session: Session,
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('inviteId', new Validate(id)) inviteId: string,
  ) {
    return this.orgs.accept({ session, user }, requestId(response), inviteId);
  }

  @Post('invitations/:inviteId/preview')
  @HttpCode(200)
  previewResponse(
    @Req() request: Request,
    @Param('inviteId', new Validate(id)) inviteId: string,
    @Body(new Validate(invitationProof)) body: z.infer<typeof invitationProof>,
  ) {
    return this.orgs.previewResponse(inviteId, body.token, request.ip);
  }

  @Post('invitations/:inviteId/reject')
  @HttpCode(200)
  rejectResponse(
    @Req() request: Request,
    @Param('inviteId', new Validate(id)) inviteId: string,
    @Body(new Validate(invitationProof)) body: z.infer<typeof invitationProof>,
  ) {
    return this.orgs.rejectResponse(inviteId, body.token, request.ip);
  }

  @Post('invitations/:inviteId/join')
  @HttpCode(200)
  joinResponse(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('inviteId', new Validate(id)) inviteId: string,
    @Body(new Validate(joinInvitedOrganization)) body: z.infer<typeof joinInvitedOrganization>,
  ) {
    return this.orgs.acceptResponse(request, response, inviteId, body);
  }
}
