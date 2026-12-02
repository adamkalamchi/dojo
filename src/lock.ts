import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Exclusive pid lock. A lock held by a dead process is taken over. Returns the release function. */
export function lock(path: string, what: string): () => void {
  mkdirSync(dirname(path), { recursive: true });
  try {
    const fd = openSync(path, 'wx');
    writeFileSync(fd, String(process.pid));
    closeSync(fd);
  } catch {
    const pid = Number(readFileSync(path, 'utf8'));
    if (pid !== process.pid && alive(pid)) throw new Error(`${what} is in use by pid ${pid}`);
    writeFileSync(path, String(process.pid));
  }
  return () => {
    try {
      unlinkSync(path);
    } catch {
      /* gone */
    }
  };
}
