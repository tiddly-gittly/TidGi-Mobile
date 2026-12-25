export const DEFAULT_ATTACHMENT_CACHE_MIB = 1024;

export function attachmentCacheBytes(mib: number): number {
  return (Number.isSafeInteger(mib) && mib > 0 && Number.isSafeInteger(mib * 1024 ** 2) ? mib : DEFAULT_ATTACHMENT_CACHE_MIB) * 1024 ** 2;
}
