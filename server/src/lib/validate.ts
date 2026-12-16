import { z } from 'zod';
import { badRequest } from './errors.js';

export function parse<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const r = schema.safeParse(input);
  if (!r.success) {
    throw badRequest(
      'Some fields need attention',
      r.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })),
    );
  }
  return r.data;
}

export const uuid = z.uuid();
export const optionalText = z.string().trim().max(5000).nullable().optional();
export const version = z.number().int().positive();
