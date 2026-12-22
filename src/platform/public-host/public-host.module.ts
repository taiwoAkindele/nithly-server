import { Module } from '@nestjs/common';
import { PublicStatus } from './public-host.controller.js';

@Module({ controllers: [PublicStatus] })
export class PublicHostModule {}
