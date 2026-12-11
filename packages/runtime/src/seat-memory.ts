import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';

// Use the seat, not the worker name, cwd or the selected release. Keep the
// usual names readable without allowing path traversal or case-fold aliases.
export function defaultMemoryDir(home: string, seat: string): string {
  const safe = /^[a-z0-9][a-z0-9_-]{0,63}$/.test(seat) && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(seat);
  const key = safe ? seat : '~' + createHash('sha256').update(seat).digest('hex');
  return resolve(home, 'memory', key);
}

const INDEX_LIMIT = 16 * 1024;

const CAPTURE_GUIDANCE =
  'When the principal or a review corrects your work, save the reusable rule and when it applies in this seat’s MEMORY.md before ending the session. Keep the action to take in the index itself. Link longer examples or rationale instead of moving the rule out of the index. Update a superseded rule rather than keeping conflicting directions.\n';

export const SEAT_MEMORY_WORK_PROMPT =
  'After reading your assignment and before making work choices, check your seat memory index for applicable corrections, even if the ticket does not mention memory. Read the linked lesson if a relevant entry needs details, and apply the correction unless current instructions supersede it. Skip unrelated entries. ';

export function seatMemoryContext(dir: string | undefined, home: string, seat: string):
{ path: string; framing: string; index: string | null } | undefined {
  if (!dir) return;
  const path = join(dir, 'MEMORY.md');
  const heading = `\n\n--- Seat memory ---\n\nYour seat's memory index is ${JSON.stringify(path)}.\n`;
  let fd: number | undefined;
  try {
    if (dir === defaultMemoryDir(home, seat) &&
        realpathSync(dir) !== defaultMemoryDir(realpathSync(home), seat)) {
      throw new Error('redirected default memory directory');
    }
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > INDEX_LIMIT) throw new Error('invalid memory index size or type');
    const buf = Buffer.alloc(INDEX_LIMIT + 1);
    let bytes = 0;
    while (bytes < buf.length) {
      const n = readSync(fd, buf, bytes, buf.length - bytes, null);
      if (!n) break;
      bytes += n;
    }
    if (bytes > INDEX_LIMIT) throw new Error('oversize memory index');
    return { path, framing: heading + CAPTURE_GUIDANCE + '\n', index: buf.toString('utf8', 0, bytes) };
  } catch (e) {
    const missing = (e as NodeJS.ErrnoException).code === 'ENOENT';
    return { path, framing: heading + (missing
      ? 'No index has been written here yet. Create it and the directory when you first have a lesson to keep.\n' + CAPTURE_GUIDANCE
      : 'The index could not be included at startup. Check that it is a readable file no larger than 16 KiB in this seat’s directory.\n' + CAPTURE_GUIDANCE), index: null };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
