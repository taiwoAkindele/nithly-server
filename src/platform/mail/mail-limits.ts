export type LimitDefinition<Usual = number> = { min: number; max: number; usual: Usual };

const daily = (usual: number, min = 0): LimitDefinition => ({ min, max: 10_000_000, usual });
const monthly = (usual: number, min = 0): LimitDefinition => ({ min, max: 100_000_000, usual });

/**
 * How one provider account is shared. The usual values divide Resend's free plan; support sets
 * others while the server runs, for another plan. None is a price or a fixed rule.
 */
export const mailLimits = {
  /** What the provider allows the account in a UTC day and month. */
  'provider-daily': daily(100, 1),
  'provider-monthly': monthly(3_000, 1),
  /** Kept from it for sign-in email, invitations and address checks. */
  'reserve-daily': daily(40),
  'reserve-monthly': monthly(1_200),
  /** Of the reserve, what only sign-in email may use. */
  'sign-in-daily': daily(20),
  'sign-in-monthly': monthly(600),
  /** The most team notifications use, kept for them from businesses' email. */
  'notifications-daily': daily(15),
  'notifications-monthly': monthly(450),
  /** 1: businesses' email has a provider account of its own, and only its own limits apply. */
  'separate-account': { min: 0, max: 1, usual: 0 },
} as const satisfies Record<string, LimitDefinition>;

export type MailLimitName = keyof typeof mailLimits;
export type MailLimitValues = Record<MailLimitName, number>;
export const mailLimitNames = Object.keys(mailLimits) as MailLimitName[];

export const mailLimitsOf = (chosen: Partial<MailLimitValues> | undefined): MailLimitValues =>
  Object.fromEntries(
    mailLimitNames.map((name) => [name, chosen?.[name] ?? mailLimits[name].usual]),
  ) as MailLimitValues;

/** Why these can't apply together, as a fixed sentence, or null. */
export const mailLimitProblem = (limits: MailLimitValues) => {
  for (const period of ['daily', 'monthly'] as const) {
    if (limits[`sign-in-${period}`] > limits[`reserve-${period}`]) {
      return `Set sign-in-${period} no higher than reserve-${period}: it is a part of it.`;
    }
    if (
      limits[`reserve-${period}`] + limits[`notifications-${period}`] >
      limits[`provider-${period}`]
    ) {
      return `The ${period} reserve and notifications together must fit in what the provider allows.`;
    }
  }
  return null;
};
