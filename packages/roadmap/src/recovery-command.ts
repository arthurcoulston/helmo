import { backupWork, restore } from './recovery-lib.js';

type Kind = 'work' | 'roadmap';

export function recoveryUsage(kind: Kind): string {
  const target = '--output-root <private-root> --output-dir <new-child>';
  const identity = kind === 'work' ? '(--installation <stored-name> | --unbound)' : '--installation <stored-name>';
  return [
    ...(kind === 'work' ? [`helmo work backup --source-db <absolute-db> ${identity} ${target}`] : [
      `helmo roadmap backup --source-home <absolute-home> ${identity} ${target}`,
      `helmo roadmap validate --backup <absolute-file> ${identity} ${target}`,
      `helmo roadmap backup-observed --source-home <absolute-home> ${target}`,
      'helmo roadmap identity --source-home <absolute-home>',
    ]),
    `helmo ${kind} restore --backup <absolute-file> ${identity} ${target}`,
  ].join('\n');
}

export async function runRecovery(kind: Kind, argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  if (command === '--help' || rest.length === 1 && rest[0] === '--help') {
    console.log(recoveryUsage(kind));
    return;
  }
  try {
    if (command !== 'restore' && !(command === 'backup' && kind === 'work')) throw new Error('expected backup or restore');
    const input = command === 'restore' ? '--backup' : '--source-db';
    const accepted = [input, '--installation', '--output-root', '--output-dir'];
    const flags = new Map<string, string>();
    for (let i = 0; i < rest.length; ++i) {
      const key = rest[i];
      if (flags.has(key)) throw new Error(`duplicate argument ${key}`);
      if (kind === 'work' && key === '--unbound') {
        flags.set(key, '');
        continue;
      }
      const value = rest[++i];
      if (!accepted.includes(key) || !value?.trim() || value.startsWith('--')) throw new Error(`invalid argument near ${key}`);
      flags.set(key, value);
    }
    const file = flags.get(input);
    const root = flags.get('--output-root');
    const dir = flags.get('--output-dir');
    const unbound = flags.has('--unbound');
    const name = flags.get('--installation') ?? null;
    if (!file || !root || !dir || unbound === (name !== null)) throw new Error('missing or conflicting recovery arguments');
    const result = command === 'restore'
      ? await restore(kind, file, name, root, dir)
      : await backupWork(file, name, root, dir);
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(recoveryUsage(kind));
    process.exitCode = 1;
  }
}
