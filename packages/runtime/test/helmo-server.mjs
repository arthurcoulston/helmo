import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { productCheckout } from '@helmo/core/checkout';

// As test/helmo-cli.mjs: Helmo's certified build when test/helmo.ts names one
// in TEST_WORK_SERVER (H-2505), the source under tsx otherwise.
const built = process.env.TEST_WORK_SERVER;
if (built) {
  await import(pathToFileURL(built).href);
} else {
  await import('tsx/esm');
  // Same resolution as test/helmo.ts, which is what sets REV_TEST_HELMO for a
  // child it spawns; this default is for running this entry point by hand.
  const root = resolve(process.env.REV_TEST_HELMO ?? productCheckout(import.meta.dirname, 'helmo', 'helmo'));
  await import(pathToFileURL(join(root, 'src', 'server.ts')).href);
}
