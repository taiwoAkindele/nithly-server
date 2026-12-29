import { z } from 'zod';
import { formLimits, submissionKeys, type FormDefinition, type FormField } from './forms.js';

/**
 * How answers are checked against a form. The server applies it to every submission; the
 * dashboard's Preview applies the same rules in the browser, where nothing is sent or kept. Both
 * run answers.cases.json, so the copies cannot drift apart.
 */

const emailAnswer = z.email().max(254);
export type AnswerValue = string | number | string[];

/** Why an answer was refused. The hosted page turns each into a sentence. */
export type AnswerError =
  | 'required'
  | 'too_short'
  | 'too_long'
  | 'invalid_text'
  | 'invalid_email'
  | 'invalid_phone'
  | 'invalid_number'
  | 'too_small'
  | 'too_large'
  | 'invalid_option'
  | 'too_few'
  | 'too_many';

export type AnswerCheck =
  | { ok: true; answers: Record<string, AnswerValue>; email: string | undefined }
  | { ok: false; unknownFields: true }
  | { ok: false; errors: Record<string, AnswerError> };

/** Control characters other than tab and newline have no place in a form answer. */
const hasControlCharacter = (text: string) => {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a) || code === 0x7f) {
      return true;
    }
  }
  return false;
};
const singleLineBreaks = /[\r\n]/u;
const phonePattern = /^\+?[0-9 ().-]+$/u;
const numberPattern = /^[+-]?(?:\d+\.?\d*|\.\d+)$/u;

/** Browsers send one value as a string and several as an array; JSON clients may send either. */
const values = (raw: unknown): string[] | undefined => {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (typeof raw === 'string' || typeof raw === 'number') {
    return [String(raw)];
  }
  if (
    Array.isArray(raw) &&
    raw.length <= formLimits.options &&
    raw.every((item) => typeof item === 'string')
  ) {
    return raw as string[];
  }
  return undefined;
};

const cleanText = (value: string, multiline: boolean) => {
  const text = value.replace(/\r\n?/gu, '\n').normalize('NFC').trim();
  if (hasControlCharacter(text) || (!multiline && singleLineBreaks.test(text))) {
    return undefined;
  }
  return text;
};

/** Keeps the local part as typed and lower-cases the domain, which is case-insensitive. */
const normaliseEmail = (value: string) => {
  const at = value.lastIndexOf('@');
  return `${value.slice(0, at)}@${value.slice(at + 1).toLowerCase()}`;
};

type FieldResult = { value: AnswerValue } | { empty: true } | { error: AnswerError };

const checkField = (field: FormField, raw: unknown): FieldResult => {
  const given = values(raw);
  if (given === undefined) {
    return { error: field.type === 'multiple_choice' ? 'invalid_option' : 'invalid_text' };
  }
  const present = given.map((item) => item.trim()).filter((item) => item !== '');
  if (present.length === 0) {
    return { empty: true };
  }
  if (field.type === 'multiple_choice') {
    const chosen = [...new Set(present)];
    if (chosen.some((choice) => !field.options.some((option) => option.id === choice))) {
      return { error: 'invalid_option' };
    }
    if (field.minSelected !== undefined && chosen.length < field.minSelected) {
      return { error: 'too_few' };
    }
    if (field.maxSelected !== undefined && chosen.length > field.maxSelected) {
      return { error: 'too_many' };
    }
    // Stored in the form's order, so the same choices always read the same way.
    return {
      value: field.options.filter((option) => chosen.includes(option.id)).map(({ id }) => id),
    };
  }
  if (given.length > 1) {
    return { error: field.type === 'single_choice' ? 'invalid_option' : 'invalid_text' };
  }
  const [single = ''] = given;
  switch (field.type) {
    case 'single_choice': {
      const choice = single.trim();
      return field.options.some((option) => option.id === choice)
        ? { value: choice }
        : { error: 'invalid_option' };
    }
    case 'short_text':
    case 'long_text': {
      const text = cleanText(single, field.type === 'long_text');
      if (text === undefined) {
        return { error: 'invalid_text' };
      }
      const length = [...text].length;
      if (length > field.maxLength) {
        return { error: 'too_long' };
      }
      if (field.minLength !== undefined && length < field.minLength) {
        return { error: 'too_short' };
      }
      return { value: text };
    }
    case 'email': {
      const text = single.trim();
      return emailAnswer.safeParse(text).success
        ? { value: normaliseEmail(text) }
        : { error: 'invalid_email' };
    }
    case 'phone': {
      const text = single.trim().replace(/\s+/gu, ' ');
      const digits = text.replace(/\D/gu, '').length;
      const valid =
        text.length <= formLimits.phone && phonePattern.test(text) && digits >= 5 && digits <= 15;
      return valid ? { value: text } : { error: 'invalid_phone' };
    }
    case 'number': {
      const text = single.trim();
      if (text.length > formLimits.number || !numberPattern.test(text)) {
        return { error: 'invalid_number' };
      }
      const number = Number(text);
      if (!Number.isFinite(number) || (field.integer && !Number.isInteger(number))) {
        return { error: 'invalid_number' };
      }
      if (field.min !== undefined && number < field.min) {
        return { error: 'too_small' };
      }
      if (field.max !== undefined && number > field.max) {
        return { error: 'too_large' };
      }
      return { value: number };
    }
  }
};

/**
 * Checks answers against one form definition: the published version the person saw, or a
 * draft in Preview. Keys that aren't fields of that definition refuse the whole submission.
 */
export const checkAnswers = (definition: FormDefinition, raw: unknown): AnswerCheck => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, unknownFields: true };
  }
  const given = raw as Record<string, unknown>;
  const known = new Set(definition.fields.map((field) => field.id));
  if (Object.keys(given).some((key) => !known.has(key))) {
    return { ok: false, unknownFields: true };
  }
  const answers: Record<string, AnswerValue> = {};
  const errors: Record<string, AnswerError> = {};
  for (const field of definition.fields) {
    const result = checkField(field, Object.hasOwn(given, field.id) ? given[field.id] : undefined);
    if ('error' in result) {
      errors[field.id] = result.error;
    } else if ('empty' in result) {
      if (field.required) {
        errors[field.id] = 'required';
      }
    } else {
      answers[field.id] = result.value;
    }
  }
  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }
  const designated = definition.emailFieldId ? answers[definition.emailFieldId] : undefined;
  return {
    ok: true,
    answers,
    email: typeof designated === 'string' ? designated.toLowerCase() : undefined,
  };
};

const aliasesByKey = (items: readonly { id: string; label: string }[]) =>
  new Map([...submissionKeys(items)].map(([id, key]) => [key, id]));

/** Only API submissions accept label keys. Store and validate the same IDs as hosted forms. */
export const checkApiAnswers = (
  definition: FormDefinition,
  raw: Record<string, unknown>,
): AnswerCheck => {
  const fields = new Map(definition.fields.map((field) => [field.id, field]));
  const aliases = aliasesByKey(definition.fields);
  const answers = new Map<string, unknown>();
  const suppliedKeys = new Map<string, string>();
  for (const [key, value] of Object.entries(raw)) {
    const id = aliases.get(key) ?? key;
    const field = fields.get(id);
    if (!field || answers.has(id)) {
      return { ok: false, unknownFields: true };
    }
    suppliedKeys.set(id, key);
    if ('options' in field) {
      const options = aliasesByKey(field.options);
      const resolve = (item: unknown) =>
        typeof item === 'string' ? (options.get(item.trim()) ?? item) : item;
      answers.set(id, Array.isArray(value) ? value.map(resolve) : resolve(value));
    } else {
      answers.set(id, value);
    }
  }
  const result = checkAnswers(definition, Object.fromEntries(answers));
  if (result.ok || 'unknownFields' in result) {
    return result;
  }
  return {
    ok: false,
    errors: Object.fromEntries(
      Object.entries(result.errors).map(([id, error]) => [suppliedKeys.get(id) ?? id, error]),
    ),
  };
};
