import { Controller, Get } from '@nestjs/common';

@Controller('public')
export class PublicStatus {
  /** Lets deployment checks confirm the public host reaches this service. */
  @Get('status')
  status() {
    return { ok: true };
  }
}
