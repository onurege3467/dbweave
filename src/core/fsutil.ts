import fs from 'fs';

/**
 * Crash-safe file replacement: the data goes to a temporary file next to the target, which is then
 * renamed over it. A crash mid-write leaves the old file intact instead of a truncated one.
 */
const tmpOf = (file: string) => `${file}.${process.pid}.tmp`;

export async function writeFileAtomic(file: string, data: string): Promise<void> {
  const tmp = tmpOf(file);
  try {
    await fs.promises.writeFile(tmp, data);
    await fs.promises.rename(tmp, file);
  } catch (e) {
    await fs.promises.unlink(tmp).catch(() => {});
    throw e;
  }
}

export function writeFileAtomicSync(file: string, data: string): void {
  const tmp = tmpOf(file);
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw e;
  }
}
