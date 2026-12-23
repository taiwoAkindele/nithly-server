/**
 * Settings forms no longer have (removed 2026-12-23): a purpose, a lawful basis and a privacy
 * notice. Published versions never change, so the ones stored before then still carry them, as
 * may drafts until the cleanup migration runs. Every read that validates, returns or compares a
 * stored definition passes it through here first, so the old keys are never seen.
 */
const retiredKeys = ['purpose', 'lawfulBasis', 'notice'] as const;

export const withoutRetiredPrivacy = <T extends { privacy: object }>(definition: T): T => {
  const privacy: Record<string, unknown> = { ...definition.privacy };
  if (!retiredKeys.some((key) => key in privacy)) {
    return definition;
  }
  for (const key of retiredKeys) {
    delete privacy[key];
  }
  return { ...definition, privacy } as T;
};
