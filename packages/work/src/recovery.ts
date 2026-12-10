import { runRecovery } from '../../roadmap/dist/recovery-command.js';

await runRecovery('work', process.argv.slice(2));
