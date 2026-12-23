import { Controller, Get, Inject } from '@nestjs/common';
import type { PublishedAgreements } from '@nithly/contracts';
import { type Config, CONFIG } from '../../config/config.js';
import { Public } from '../../platform/access/public.decorator.js';

/** The agreements Nithly has published, for sign-up and new workspaces. Configuration only. */
@Controller('agreements')
export class AgreementsController {
  constructor(@Inject(CONFIG) private readonly config: Config) {}

  @Public('Sign-up shows the published Terms and Privacy Policy before there is a session.')
  @Get()
  current(): PublishedAgreements {
    const { accountAgreements, agreements } = this.config;
    return {
      account: accountAgreements,
      workspace: agreements && {
        termsVersion: agreements.termsVersion,
        termsUrl: agreements.termsUrl,
        dpaVersion: agreements.dpaVersion,
        dpaUrl: agreements.dpaUrl,
      },
    };
  }
}
