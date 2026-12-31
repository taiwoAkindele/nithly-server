import { Module } from '@nestjs/common';
import { SafetyModule } from '../safety/safety.module.js';
import { MailCapacity } from './mail-capacity.js';
import { MailHealth } from './mail-health.js';
import { MailRecord } from './mail-record.js';
import { MailRepository } from './mail.repository.js';
import { Mailer } from './mail.js';

@Module({
  imports: [SafetyModule],
  providers: [Mailer, MailRecord, MailCapacity, MailRepository, MailHealth],
  exports: [Mailer, MailRecord, MailCapacity, MailHealth],
})
export class MailModule {}
