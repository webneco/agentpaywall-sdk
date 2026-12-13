import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const [pack] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json'], { encoding: 'utf8' }));
const files = new Set(pack.files.map(({ path }) => path));
const require = createRequire(import.meta.url);
for (const entry of ['.', './nextjs', './fastify', './client']) {
  const targets = pkg.exports[entry];
  assert.ok(targets, `Missing export ${entry}`);
  for (const field of ['types', 'import', 'require']) {
    assert.ok(files.has(targets[field]?.slice(2)), `Missing packed ${entry} ${field}`);
  }
}
assert.equal(typeof (await import('@agentpaywall/sdk/client')).createPaywallFetch, 'function');
assert.equal(typeof require('@agentpaywall/sdk/client').createKeypairPayer, 'function');
console.log(`Pack and client imports verified for ${pkg.name}@${pkg.version}`);
