import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const manifest = JSON.parse(read('package.json'));
const ci = read('.github/workflows/ci.yml');
const publish = read('.github/workflows/publish.yml');

test('toolchain pins pnpm once and explicitly permits fresh releases', () => {
  assert.equal(manifest.packageManager, 'pnpm@12.29.0');
  assert.match(read('pnpm-workspace.yaml'), /^minimumReleaseAge: 0$/m);
  assert.equal(manifest.scripts.prepack, 'pnpm build && pnpm check');
  for (const workflow of [ci, publish]) {
    assert.match(workflow, /uses: pnpm\/action-setup@v4\s*\n\s*- uses:/);
    assert.doesNotMatch(workflow, /version: 10\.|pnpm@\d/);
  }
});

test('workflows bootstrap Node before pnpm and build before checking compiled entries', () => {
  for (const workflow of [ci, publish]) {
    const installer = workflow.indexOf('uses: pnpm/action-setup@v4');
    const bootstrap = workflow.indexOf("node-version: '24'");
    assert.ok(bootstrap >= 0 && bootstrap < installer);
    assert.ok(workflow.indexOf('cache: pnpm') > installer);
    const install = workflow.indexOf('pnpm install --frozen-lockfile --ignore-scripts');
    const check = workflow.indexOf('pnpm build && pnpm check');
    const pack = workflow.indexOf('npm pack --dry-run');
    assert.ok(install > installer && check > install && pack > check);
  }
});

test('PR and main CI have read-only permissions and cannot publish', () => {
  assert.match(ci, /on:\s+pull_request:\s+push:\s+branches: \[main\]/);
  assert.match(ci, /permissions:\s+contents: read/);
  assert.doesNotMatch(ci, /id-token:|packages:|write|npm publish|secrets\./);
});

test('publishing keeps tag validation, OIDC, provenance and dist tags isolated', () => {
  assert.match(publish, /tags:\s+- 'v\*'/);
  assert.doesNotMatch(publish, /pull_request:|NPM_TOKEN/);
  assert.match(publish, /id-token: write/);
  assert.match(publish, /GITHUB_REF_NAME !== `v\$\{version\}`/);
  assert.ok(publish.includes("version.includes('-') ? 'next' : 'latest'"));
  assert.match(publish, /npm install --global npm@11/);
  assert.match(publish, /npm publish --access public --provenance --tag/);
});
