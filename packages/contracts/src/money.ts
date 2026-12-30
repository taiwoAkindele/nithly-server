import { z } from 'zod';

/**
 * Money is a whole number of a currency's smallest unit, so nothing is lost to rounding. How many
 * digits that unit has travels with the amount: it differs by currency (2 for NGN, 0 for UGX, 3
 * for KWD) and is fixed when the currency is chosen, never guessed again later.
 */
const known = new Set(Intl.supportedValuesOf('currency'));
export const isCurrency = (code: string) => /^[A-Z]{3}$/u.test(code) && known.has(code);
export const currencyCode = z.string().refine(isCurrency, 'Choose a currency from the list.');
export const currencyDigits = (code: string) =>
  new Intl.NumberFormat('en', { style: 'currency', currency: code }).resolvedOptions()
    .maximumFractionDigits ?? 2;

/** The largest single amount: far past any real budget, and safe to add up exactly. */
export const amountLimit = 1_000_000_000_000;
export const currency = z.strictObject({
  code: z.string().length(3),
  digits: z.number().int().min(0).max(4),
});
export type Currency = z.infer<typeof currency>;
