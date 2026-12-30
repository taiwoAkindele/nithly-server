/** Text for sorting and matching: lower case, without accents. */
export const normalised = (text: string) =>
  text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().trim();
