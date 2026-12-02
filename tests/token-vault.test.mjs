import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sealToken, unsealToken } from '../public/admin-token-vault.mjs';
const context = { origin: 'https://example.com', path: '/portfolio/', repository: 'owner/site', username: 'admin' };
const phrase = 'River quartz lantern meadow 47';
const token = 'TEST_ONLY_FAKE_TOKEN_not_a_real_credential';

test('remembered tokens encrypt independently of the login PIN and never store the passphrase or key', async () => {
  await assert.rejects(sealToken(token, '4531', context), /16/);
  await assert.rejects(sealToken(token, '11111111111111111111', context));
  const record = await sealToken(token, phrase, context);
  const serialized = JSON.stringify(record);
  assert.equal(serialized.includes(token), false); assert.equal(serialized.includes(phrase), false);
  assert.deepEqual(Object.keys(record).sort(), ['data', 'format', 'iterations', 'iv', 'salt']);
  assert.equal(await unsealToken(JSON.parse(serialized), phrase, context), token);
  await assert.rejects(unsealToken(record, '4531', context));
  await assert.rejects(unsealToken(record, phrase, { ...context, repository: 'attacker/other' }));
  await assert.rejects(unsealToken(record, phrase, { ...context, origin: 'https://other.example' }));
  const tampered = { ...record, data: (record.data[0] === 'A' ? 'B' : 'A') + record.data.slice(1) };
  await assert.rejects(unsealToken(tampered, phrase, context));
  await assert.rejects(unsealToken({ ...record, iterations: 1 }, phrase, context));
  const second = await sealToken(token, phrase, context);
  assert.notEqual(second.salt, record.salt); assert.notEqual(second.iv, record.iv);
});
