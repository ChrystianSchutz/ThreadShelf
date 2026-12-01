import { createHash } from 'node:crypto';

// Version 1 backups already use this identifier for threads, pins and passages.
export const portableSource = (source: string): string =>
  /^(threadshelf:\/\/chat\/[0-9a-f-]{36}|(?:archive:\/\/|capture:\/\/openrouter\/)[a-f0-9]{64})$/i.test(
    source,
  )
    ? source
    : 'archive://' + createHash('sha256').update(source).digest('hex');
