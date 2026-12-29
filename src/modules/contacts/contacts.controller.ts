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
  assignContact,
  bulkContacts,
  contactActivityQuery,
  contactNoteInput,
  type ContactProperty,
  contactProperty,
  contactSearch,
  contactTagInput,
  contactViewInput,
  createContact,
  eraseContact,
  id,
  resolveSuggestion,
  setContactMarketing,
  updateContact,
} from '@nithly/contracts';
import type { Response } from 'express';
import type { z } from 'zod';
import { requestId, Validate } from '../../common/http.js';
import type { User } from '../../core/users.repository.js';
import { CurrentUser } from '../auth/index.js';
import { ContactOrganising } from './contact-organising.js';
import { Contacts } from './contacts.service.js';

const OrgId = () => Param('orgId', new Validate(id));
const ContactId = () => Param('contactId', new Validate(id));

@Controller('organizations/:orgId/contacts')
export class ContactsController {
  constructor(
    private readonly contacts: Contacts,
    private readonly organising: ContactOrganising,
  ) {}

  /** A POST because the search text can be personal data, so it never travels in an address. */
  @Post('search')
  @HttpCode(200)
  async search(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @Body(new Validate(contactSearch)) body: z.infer<typeof contactSearch>,
  ) {
    return this.contacts.search(orgId, user._id, body);
  }

  @Get('options')
  async options(@CurrentUser() user: User, @OrgId() orgId: string) {
    return this.organising.options(orgId, user._id);
  }

  @Get('for-response/:submissionId')
  async forResponse(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @Param('submissionId', new Validate(id)) submissionId: string,
  ) {
    return this.contacts.forResponse(orgId, user._id, submissionId);
  }

  @Post()
  async create(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @Body(new Validate(createContact)) body: z.infer<typeof createContact>,
  ) {
    return this.contacts.create(orgId, user._id, body);
  }

  @Post('bulk')
  @HttpCode(200)
  async bulk(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @OrgId() orgId: string,
    @Body(new Validate(bulkContacts)) body: z.infer<typeof bulkContacts>,
  ) {
    return this.contacts.bulk(orgId, user._id, body, requestId(response));
  }

  @Get(':contactId')
  async detail(@CurrentUser() user: User, @OrgId() orgId: string, @ContactId() contactId: string) {
    return this.contacts.detail(orgId, user._id, contactId);
  }

  @Get(':contactId/activity')
  async activity(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @ContactId() contactId: string,
    @Query(new Validate(contactActivityQuery)) query: z.infer<typeof contactActivityQuery>,
  ) {
    return this.contacts.activity(orgId, user._id, contactId, query.cursor);
  }

  @Patch(':contactId')
  async update(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @ContactId() contactId: string,
    @Body(new Validate(updateContact)) body: z.infer<typeof updateContact>,
  ) {
    return this.contacts.update(orgId, user._id, contactId, body);
  }

  @Put(':contactId/owner')
  async assign(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @ContactId() contactId: string,
    @Body(new Validate(assignContact)) body: z.infer<typeof assignContact>,
  ) {
    return this.contacts.assign(orgId, user._id, contactId, body);
  }

  @Post(':contactId/suggestions/:property')
  @HttpCode(200)
  async resolveSuggestion(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @ContactId() contactId: string,
    @Param('property', new Validate(contactProperty)) property: ContactProperty,
    @Body(new Validate(resolveSuggestion)) body: z.infer<typeof resolveSuggestion>,
  ) {
    return this.contacts.resolveSuggestion(orgId, user._id, contactId, property, body.use);
  }

  @Post(':contactId/marketing')
  @HttpCode(200)
  async setMarketing(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @OrgId() orgId: string,
    @ContactId() contactId: string,
    @Body(new Validate(setContactMarketing)) body: z.infer<typeof setContactMarketing>,
  ) {
    return this.contacts.setMarketing(orgId, user._id, contactId, body, requestId(response));
  }

  @Post(':contactId/restrict')
  @HttpCode(200)
  async restrict(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @OrgId() orgId: string,
    @ContactId() contactId: string,
  ) {
    return this.contacts.restrict(orgId, user._id, contactId, true, requestId(response));
  }

  @Post(':contactId/unrestrict')
  @HttpCode(200)
  async unrestrict(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @OrgId() orgId: string,
    @ContactId() contactId: string,
  ) {
    return this.contacts.restrict(orgId, user._id, contactId, false, requestId(response));
  }

  @Delete(':contactId')
  async delete(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @OrgId() orgId: string,
    @ContactId() contactId: string,
  ) {
    return this.contacts.delete(orgId, user._id, contactId, true, requestId(response));
  }

  @Post(':contactId/restore')
  @HttpCode(200)
  async restore(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @OrgId() orgId: string,
    @ContactId() contactId: string,
  ) {
    return this.contacts.delete(orgId, user._id, contactId, false, requestId(response));
  }

  @Post(':contactId/erase')
  @HttpCode(200)
  async erase(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @OrgId() orgId: string,
    @ContactId() contactId: string,
    @Body(new Validate(eraseContact)) body: z.infer<typeof eraseContact>,
  ) {
    return this.contacts.erase(orgId, user._id, contactId, body.confirm, requestId(response));
  }

  @Post(':contactId/notes')
  async addNote(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @ContactId() contactId: string,
    @Body(new Validate(contactNoteInput)) body: z.infer<typeof contactNoteInput>,
  ) {
    return this.contacts.addNote(orgId, user._id, contactId, body.text);
  }

  @Patch(':contactId/notes/:noteId')
  async editNote(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @ContactId() contactId: string,
    @Param('noteId', new Validate(id)) noteId: string,
    @Body(new Validate(contactNoteInput)) body: z.infer<typeof contactNoteInput>,
  ) {
    return this.contacts.changeNote(orgId, user._id, contactId, noteId, body.text);
  }

  @Delete(':contactId/notes/:noteId')
  async deleteNote(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @ContactId() contactId: string,
    @Param('noteId', new Validate(id)) noteId: string,
  ) {
    return this.contacts.changeNote(orgId, user._id, contactId, noteId, null);
  }
}

@Controller('organizations/:orgId/contact-tags')
export class ContactTagsController {
  constructor(private readonly organising: ContactOrganising) {}

  @Post()
  async create(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @Body(new Validate(contactTagInput)) body: z.infer<typeof contactTagInput>,
  ) {
    return this.organising.createTag(orgId, user._id, body.name);
  }

  @Patch(':tagId')
  async rename(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @Param('tagId', new Validate(id)) tagId: string,
    @Body(new Validate(contactTagInput)) body: z.infer<typeof contactTagInput>,
  ) {
    return this.organising.renameTag(orgId, user._id, tagId, body.name);
  }

  @Delete(':tagId')
  async delete(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @Param('tagId', new Validate(id)) tagId: string,
  ) {
    return this.organising.deleteTag(orgId, user._id, tagId);
  }
}

@Controller('organizations/:orgId/contact-views')
export class ContactViewsController {
  constructor(private readonly organising: ContactOrganising) {}

  @Post()
  async create(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @Body(new Validate(contactViewInput)) body: z.infer<typeof contactViewInput>,
  ) {
    return this.organising.createView(orgId, user._id, body);
  }

  @Put(':viewId')
  async update(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @Param('viewId', new Validate(id)) viewId: string,
    @Body(new Validate(contactViewInput)) body: z.infer<typeof contactViewInput>,
  ) {
    return this.organising.updateView(orgId, user._id, viewId, body);
  }

  @Delete(':viewId')
  async delete(
    @CurrentUser() user: User,
    @OrgId() orgId: string,
    @Param('viewId', new Validate(id)) viewId: string,
  ) {
    return this.organising.deleteView(orgId, user._id, viewId);
  }
}
