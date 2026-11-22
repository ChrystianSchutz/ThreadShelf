import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { restoreToNewDirectory } from './restore-library.js';

const [backup, target] = process.argv.slice(2);
try {
  if (!backup || !target)
    throw new Error('Usage: npx threadshelf restore <library.json.gz> <new-directory>');
  if (
    target === '--stage' &&
    process.env.THREADSHELF_RESTORE_STAGING === process.env.THREADSHELF_DATA_DIR &&
    process.env.THREADSHELF_RESTORE_STAGING
  ) {
    const data = JSON.parse(
      gunzipSync(await readFile(backup), { maxOutputLength: 512 * 1024 * 1024 }).toString('utf8'),
    );
    const { restoreArchiveBackup } = await import('./archive-backup.js');
    const count = await restoreArchiveBackup(data);
    console.log('Restored ' + count + ' conversations.');
  } else {
    await restoreToNewDirectory(backup, target, process.argv[1]!);
    console.log(
      'Start ThreadShelf with --data-dir "' +
        resolve(target) +
        '". The local index rebuilds on startup.',
    );
  }
} catch (error) {
  console.error('Restore failed: ' + (error as Error).message);
  process.exitCode = 1;
}
