import type { ClientSession } from 'mongodb';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import type { FormCatalog } from '../form-catalog/index.js';

/** Whether a form asks for the respondent's email address, as published or, before that, drafted. */
export const asksForEmail = async (
  forms: FormCatalog,
  scope: WorkspaceScope,
  formId: string,
  session?: ClientSession,
) => {
  const form = await forms.find(scope, formId, session);
  const version =
    form?.currentVersionId && (await forms.version(scope, form.currentVersionId, formId, session));
  return Boolean(version ? version.definition.emailFieldId : form?.draft.emailFieldId);
};
