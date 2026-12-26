import { canonicalJsonString } from 'memeloop/mobile';

const limits = {
  maxBytes: 15 * 1024 * 1024,
  maxNodes: 1_000_000,
  maxStringBytes: 15 * 1024 * 1024,
  maxStringCodeUnits: 15 * 1024 * 1024,
} as const;

export function strictJson(value: unknown): string {
  return canonicalJsonString(value, limits);
}

/** Persisted events sort object keys; array order and absent values still matter. */
export function sameStoredValue(left: unknown, right: unknown): boolean {
  if (left === undefined || right === undefined) return left === right;
  return strictJson(left) === strictJson(right);
}
