import { Module } from '@nestjs/common';
import { MailHealth } from './mail-health.js';
import { MailRecord } from './mail-record.js';
import { MailRepository } from './mail.repository.js';
import { Mailer } from './mail.js';

@Module({
  providers: [Mailer, MailRecord, MailRepository, MailHealth],
  exports: [Mailer, MailRecord, MailHealth],
})
export class MailModule {}
