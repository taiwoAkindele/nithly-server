import { Module } from '@nestjs/common';
import { AccessService } from './access.service.js';
import { People } from './people.js';

@Module({ providers: [AccessService, People], exports: [AccessService, People] })
export class AccessModule {}
