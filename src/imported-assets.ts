import type { Turn } from './validation.js';

// Only the ZIP reader can associate a raw message with bytes it actually found.
const imported = new WeakMap<object, readonly string[]>();
export function attachImportedAssets(message: object, ids: readonly string[]) {
  if (ids.length) imported.set(message, ids);
}
export function attachmentMeta(message: unknown): Pick<Turn, 'archiveAssets'> {
  const ids = message && typeof message === 'object' ? imported.get(message) : undefined;
  return ids ? { archiveAssets: ids } : {};
}
