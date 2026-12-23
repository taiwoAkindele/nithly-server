import { Module } from '@nestjs/common';
import { Events } from './events.js';
import { JobQueue } from './job-queue.js';
import { JobRunner } from './job-runner.js';
import { JobsRepository } from './jobs.repository.js';

@Module({
  providers: [JobQueue, JobRunner, JobsRepository, Events],
  exports: [JobQueue, JobRunner, JobsRepository, Events],
})
export class JobsModule {}
