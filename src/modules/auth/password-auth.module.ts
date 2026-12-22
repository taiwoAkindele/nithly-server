import { Module } from '@nestjs/common';
import { AuthModule } from './auth.module.js';
import { PasswordController } from './password-auth.controller.js';
import { PasswordAuth } from './password-auth.service.js';
import { PasswordLinksRepository } from './password-links.repository.js';
import { PasswordMail } from './password-mail.js';

@Module({
  imports: [AuthModule],
  controllers: [PasswordController],
  providers: [PasswordAuth, PasswordMail, PasswordLinksRepository],
})
export class PasswordAuthModule {}
