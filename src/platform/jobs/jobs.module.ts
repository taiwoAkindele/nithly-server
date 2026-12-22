import { Module } from '@nestjs/common';
import { JobQueue } from './job-queue.js';
import { JobRunner } from './job-runner.js';
import { JobsRepository } from './jobs.repository.js';

@Module({
  providers: [JobQueue, JobRunner, JobsRepository],
  exports: [JobQueue, JobRunner, JobsRepository],
})
export class JobsModule {}
