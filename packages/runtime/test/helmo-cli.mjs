import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { productCheckout } from '@helmo/core/checkout';

// test/helmo.ts names Helmo's build in TEST_WORK_CLI only when that build
// certifies the source checked out now (H-2505); otherwise this runs the
// source under tsx. The tsx hooks are registered only on that path, because
// once registered they sit in front of every import, compiled or not.
const built = process.env.TEST_WORK_CLI;
if (built) {
  await import(pathToFileURL(built).href);
} else {
  await import('tsx/esm');
  // Same resolution as test/helmo.ts, which is what sets REV_TEST_HELMO for a
  // child it spawns; this default is for running this entry point by hand.
  const root = resolve(process.env.REV_TEST_HELMO ?? productCheckout(import.meta.dirname, 'helmo', 'helmo'));
  await import(pathToFileURL(join(root, 'src', 'cli.ts')).href);
}
