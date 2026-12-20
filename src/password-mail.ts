import { Inject, Injectable } from '@nestjs/common';
import { CONFIG, type Config } from './config.js';
import { ApiException } from './http.js';

export type PasswordCodePurpose = 'registration' | 'reset';

@Injectable()
export class PasswordMail {
  constructor(@Inject(CONFIG) private readonly config: Config) {}

  requireConfigured() {
    if (!this.config.AUTH_MAIL_TRANSPORT || !this.config.sender || !this.config.AUTH_CODE_SECRET) {
      throw new ApiException(503, 'unavailable', 'Account email is unavailable. Try again later.');
    }
    return { secret: this.config.AUTH_CODE_SECRET, sender: this.config.sender };
  }

  async sendCode(to: string, purpose: PasswordCodePurpose, code: string) {
    const subject =
      purpose === 'registration' ? 'Verify your Nithly email' : 'Reset your Nithly password';
    const text = `Your Nithly code is ${code}.\n\nIt expires in 10 minutes. If you did not request this code, you can ignore this email.`;
    await this.send(to, subject, text);
  }

  async sendInvitation(to: string, organization: string, url: string) {
    const text = `You've been invited to join ${organization} on Nithly.\n\nOpen this link and sign in with the email address that received this invitation:\n${url}\n\nIf you weren't expecting this invitation, you can ignore this email.`;
    await this.send(to, 'You are invited to join a Nithly team', text);
  }

  private async send(to: string, subject: string, text: string) {
    const { sender } = this.requireConfigured();
    const resend = this.config.AUTH_MAIL_TRANSPORT === 'resend';
    const response = await fetch(
      resend
        ? 'https://api.resend.com/emails'
        : new URL('/api/v1/send', this.config.AUTH_MAILPIT_URL),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(resend && { Authorization: `Bearer ${this.config.RESEND_API_KEY}` }),
        },
        body: JSON.stringify(
          resend
            ? {
                from: sender.name ? `${sender.name} <${sender.email}>` : sender.email,
                to: [to],
                subject,
                text,
              }
            : {
                From: { Email: sender.email, ...(sender.name && { Name: sender.name }) },
                To: [{ Email: to }],
                Subject: subject,
                Text: text,
              },
        ),
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      },
    );
    await response.body?.cancel();
    if (!response.ok) {
      throw new Error('Account email delivery failed.');
    }
  }
}
