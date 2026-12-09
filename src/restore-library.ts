import { spawn } from 'node:child_process';
import { mkdtemp, lstat, rename, rm } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';

export async function restoreToNewDirectory(file: string, target: string, cli: string) {
  const destination = resolve(target);
  async function assertNew() {
    try {
      await lstat(destination);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw e;
    }
    throw new Error('Choose a new destination directory.');
  }
  await assertNew();
  const staging = await mkdtemp(join(dirname(destination), '.threadshelf-restore-'));
  try {
    // Closing the child releases all LanceDB handles before the directory moves on Windows.
    await new Promise<void>((done, fail) => {
      const worker = spawn(process.execPath, [...process.execArgv, cli, resolve(file), '--stage'], {
        stdio: 'inherit',
        windowsHide: true,
        env: {
          ...process.env,
          THREADSHELF_RESTORE_STAGING: staging,
          THREADSHELF_DATA_DIR: staging,
          LANCEDB_PATH: join(staging, 'lancedb'),
          COLLECTIONS_PATH: join(staging, 'collections.json'),
          MASTER_PROMPTS_PATH: join(staging, 'master-prompts.json'),
          UPLOADS_DIR: join(staging, 'uploads'),
        },
      });
      worker.once('error', fail);
      worker.once('exit', (code) =>
        code === 0 ? done() : fail(new Error('Backup validation or restore failed.')),
      );
    });
    await assertNew();
    await rename(staging, destination);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
