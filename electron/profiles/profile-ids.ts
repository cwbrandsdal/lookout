import { createIdAllocator, slugify } from '../../src/shared/ids';

export function slug(value: string): string {
  return slugify(value) || 'profile';
}

/** Discovery and WT matching use exact ids until settings sanitization. */
export function allocateProfileIds(reserved: Iterable<string> = []): (stem: string) => string {
  return createIdAllocator({ reserved, caseSensitive: true });
}
