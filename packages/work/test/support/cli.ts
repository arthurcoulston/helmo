import { fileURLToPath } from 'node:url';
import { certifiedDist } from '../../../../scripts/certified-dist.mjs';

// The node arguments that start helmo-cli in a test: the compiled entry when
// dist certifies the source checked out now, the source under tsx otherwise
// (H-2505; the rule is in scripts/certified-dist.mjs). Spawn with the package
// root as cwd, as before: the source form is a relative path.
const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const built = certifiedDist(PACKAGE_ROOT, 'cli.js');
export const CLI_ENTRY: readonly string[] = built ? [built] : ['--import', 'tsx', 'src/cli.ts'];
