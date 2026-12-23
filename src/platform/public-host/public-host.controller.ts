import { Controller, Get } from '@nestjs/common';
import { Public } from '../access/public.decorator.js';

@Public('A status check for the public host.')
@Controller('public')
export class PublicStatus {
  /** Lets deployment checks confirm the public host reaches this service. */
  @Get('status')
  status() {
    return { ok: true };
  }
}
