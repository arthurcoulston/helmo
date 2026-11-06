import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { assertBuilt } from '../../../scripts/build.mjs';
import { launchBrowser } from '../../work/scripts/browser.mjs';
import { env } from '../../cli/test/installation.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
assertBuilt(root);
const { Store } = await import('../../work/dist/store.js');
const dir = process.argv[2] ?? mkdtempSync(join(tmpdir(), 'helmo-work-lanes-'));
mkdirSync(dir, { recursive: true });
const axeSource = createRequire(import.meta.url).resolve('axe-core/axe.min.js');
for (const name of ['work', 'roadmap', 'runtime']) mkdirSync(join(dir, name));
const actor = { name: 'fixture', kind: 'orchestrator', model: 'fixture', version: 'fixture' };
const builder = { ...actor, name: 'builder', kind: 'agent' };
const store = new Store(join(dir, 'work/helmo.db'));
const make = (title, extra = {}) => store.createTicket(actor, { title, body: 'Synthetic lane verification.', type: 'build', workstream: 'fixture', labels: ['acct:direction'], ...extra });
const harness = make('Harness delivery', { assignee: 'builder', lane: 'harness' });
store.updateTicket(builder, { ticket_id: harness.id, status: 'in_progress', note: 'Fixture started.' });
const product = make('Product delivery', { assignee: 'builder', lane: 'product', not_before: '2099-06-01' });
const general = make('General routing delivery', { assignee: 'builder' });
store.updateTicket(builder, { ticket_id: general.id, capacity_hold: { reason: 'Fixture capacity', provenance: 'Synthetic check', reconsider_when: 'Fixture ends' }, note: 'Synthetic hold.' });
const prime = make('Prime planning', { assignee: 'prime' });
const unassigned = make('Unassigned harness delivery', { lane: 'harness', not_before: '2099-07-01' });
const custom = make('Custom lane delivery', { lane: 'another-lane' });
store.close();
const child = spawn(process.execPath, [join(root, 'packages/cli/bin/serve.js')], {
  env: env({ HELMO_HOME: join(dir, 'work'), ROADMAP_HOME: join(dir, 'roadmap'), REV_HOME: join(dir, 'runtime'), HELMO_APP_PORT: '0' }),
  stdio: ['ignore', 'pipe', 'pipe'],
});
let browser;
try {
  let output = '';
  const origin = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Preview did not start: ${output}`)), 30000);
    const read = (chunk) => { output += chunk; const match = /Helmo app: (http:\/\/\S+)/.exec(output); if (match) { clearTimeout(timer); resolve(match[1]); } };
    child.stdout.on('data', read); child.stderr.on('data', read);
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Preview exited ${code}: ${output}`)); });
  });
  browser = await launchBrowser();
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const tr = (ticket) => page.locator('tr').filter({ has: page.getByRole('button', { name: ticket.title, exact: true }) });
  await page.goto(`${origin}/work`);
  await tr(harness).getByText('Routing: Harness Builder', { exact: true }).waitFor();
  await tr(product).getByText('Routing: Product Builder', { exact: true }).waitFor();
  await tr(general).getByText('Routing: General Builder (routing)', { exact: true }).waitFor();
  await tr(unassigned).getByText('Unassigned · Routing: Harness Builder', { exact: true }).waitFor();
  assert.equal(await tr(prime).getByText(/General Builder/).count(), 0);
  await tr(custom).getByText('Unassigned · Routing: Lane: another-lane', { exact: true }).waitFor();
  for (const [name, titles] of [
    ['Harness Builder', [harness, unassigned]], ['Product Builder', [product]],
    ['General Builder (routing)', [general]], ['No lane (other work)', [prime]], ['Lane: another-lane', [custom]],
  ]) {
    const filter = page.getByRole('navigation', { name: 'Backlog lane' }).getByRole('link', { name, exact: true });
    await filter.focus();
    await page.keyboard.press('Enter');
    await page.getByRole('navigation', { name: 'Backlog lane' }).getByRole('link', { name, exact: true }).waitFor();
    for (const ticket of [harness, product, general, prime, unassigned, custom]) assert.equal(await tr(ticket).count(), titles.includes(ticket) ? 1 : 0, `${name}: ${ticket.title}`);
    for (const section of await page.locator('section').filter({ has: page.locator('table') }).all()) {
      const heading = await section.getByRole('heading').innerText();
      const count = await section.locator('tbody tr').count();
      assert.equal(Number(heading.split('·').at(-1).trim()), count, heading);
      await page.getByText(`${count} ${heading.split('·')[0].trim().toLowerCase()}`, { exact: true }).waitFor();
    }
    await page.getByRole('navigation', { name: 'Backlog lane' }).getByRole('link', { name: 'All work', exact: true }).click();
    await tr(harness).waitFor();
  }
  for (const theme of ['light', 'dark']) for (const width of [390, 640, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate((theme) => document.documentElement.className = theme, theme);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${theme}/${width}: page overflow`);
    const clipped = await tr(unassigned).locator('[data-column="work"]').evaluate((cell) => [...cell.querySelectorAll('span')].filter((node) => node.textContent.includes('Routing:')).some((node) => node.getBoundingClientRect().right > innerWidth));
    assert.equal(clipped, false, `${theme}/${width}: routing outside viewport`);
    await page.addScriptTag({ path: axeSource });
    const audit = await page.evaluate(async () => {
      // Read the settled theme, as verify-ui does; cross-fades mix two themes.
      for (const animation of document.getAnimations()) if (animation.constructor.name === 'CSSTransition') animation.finish();
      return (await axe.run(document, { runOnly: ['wcag2a', 'wcag2aa'] })).violations;
    });
    assert.deepEqual(audit.map(({ id, nodes }) => ({ id, nodes: nodes.length })), [], `${theme}/${width}: accessibility`);
    await page.screenshot({ path: join(dir, `${theme}-${width}.png`), fullPage: true });
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ result: 'pass', origin, evidence: dir, checks: 'routing, ownership, keyboard filter/reset, counts, custom lanes, six theme/width layouts' }));
} finally {
  if (browser) await browser.close();
  child.kill('SIGTERM');
  await new Promise((resolve) => child.exitCode !== null ? resolve() : child.once('exit', resolve));
}
