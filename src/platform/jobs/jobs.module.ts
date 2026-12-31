import { Module } from '@nestjs/common';
import { Events } from './events.js';
import { JobHealth } from './job-health.js';
import { JobQueue } from './job-queue.js';
import { JobRunner } from './job-runner.js';
import { JobsRepository } from './jobs.repository.js';
import { SafetyModule } from '../safety/safety.module.js';

@Module({
  imports: [SafetyModule],
  providers: [JobQueue, JobRunner, JobsRepository, Events, JobHealth],
  exports: [JobQueue, JobRunner, JobsRepository, Events, JobHealth],
})
export class JobsModule {}
