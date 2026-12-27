import { Module } from '@nestjs/common';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { SessionGuard } from './session.guard.js';
import { SessionsRepository } from './sessions.repository.js';

@Module({
  controllers: [AuthController],
  providers: [AuthService, SessionsRepository, SessionGuard],
  exports: [AuthService, SessionsRepository, SessionGuard],
})
export class AuthModule {}
