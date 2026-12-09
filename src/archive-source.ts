import { createHash } from 'node:crypto';

// Stable identifiers shared by portable backups, bookmarks and reimports.
export const portableSource = (source: string) =>
  /^(threadshelf:\/\/chat\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|(?:archive:\/\/|capture:\/\/openrouter\/)[a-f0-9]{64})$/i.test(
    source,
  )
    ? source
    : 'archive://' + createHash('sha256').update(source).digest('hex');
