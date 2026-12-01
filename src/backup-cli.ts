import { readPortableBackup, validatePortableBackup } from './portable-backup.js';

const usage = 'Usage: npx threadshelf backup verify <library.json.gz>';
const [action, file, ...extra] = process.argv.slice(2);
if (
  action === '--help' ||
  action === '-h' ||
  (action === 'verify' && (file === '--help' || file === '-h'))
) {
  console.log(usage);
} else if (action !== 'verify' || !file || extra.length) {
  console.error(usage);
  process.exitCode = 1;
} else {
  try {
    const { counts } = validatePortableBackup(await readPortableBackup(file));
    console.log('Backup verified.');
    console.log('Collections: ' + counts.collections);
    console.log('Conversations: ' + counts.conversations);
    console.log('Attachments: ' + counts.attachments);
  } catch (error) {
    console.error('Backup verification failed: ' + (error as Error).message);
    process.exitCode = 1;
  }
}
