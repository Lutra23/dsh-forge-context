import { createHash } from 'node:crypto';
import type { Session } from '@deepseek-ai/dsh-session';
export function surfaceHashOf(session: Session): string {
  return createHash('sha256').update(JSON.stringify([...session.surface.nodes]), 'utf8').digest('hex');
}
export type Field<T> =
  | { readonly state: 'known'; readonly value: T }
  | { readonly state: 'absent' }
  | { readonly state: 'unavailable'; readonly reason: string };

export function known<T>(value: T): Field<T> {
  return { state: 'known', value };
}
export function absent<T>(): Field<T> {
  return { state: 'absent' };
}
export function unavailable<T>(reason: string): Field<T> {
  return { state: 'unavailable', reason };
}
