import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateControl } from './private-control.mjs';
const owner = { deviceID: 'device-a', generation: 7, lease: 'host-lease-a' };
const denied = fn => assert.throws(fn, { code: 'private_control_invalid' });

test('one-use claim requires ticket and exact current binding; key has a separate scope', () => {
  const store = createPrivateControl(), ticket = store.issue(owner);
  for (const other of [{ ...owner, deviceID: 'device-b' }, { ...owner, generation: 8 }, { ...owner, lease: 'host-b' }])
    denied(() => store.claim(ticket.id, ticket.token, other));
  denied(() => store.claim(ticket.id, 'x'.repeat(43), owner));
  denied(() => store.validate(ticket.id, ticket.token, owner));
  const session = store.claim(ticket.id, ticket.token, owner);
  denied(() => store.claim(ticket.id, ticket.token, owner));
  denied(() => store.validate(ticket.id, ticket.token, owner));
  denied(() => store.validate(ticket.id, session.key, { ...owner, lease: 'new-host' }));
  denied(() => store.validate(ticket.id, session.key, { ...owner, deviceID: 'other' }));
  denied(() => store.validate(ticket.id, session.key, { ...owner, generation: 8 }));
  assert.equal(store.validate(ticket.id, session.key, owner).id, ticket.id);
});

test('concurrent claims have exactly one winner and concurrent issuance cannot replace it', async () => {
  const store = createPrivateControl(), ticket = store.issue(owner);
  const results = await Promise.allSettled(Array.from({ length: 30 }, () => Promise.resolve().then(() => store.claim(ticket.id, ticket.token, owner))));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.filter(r => r.status === 'rejected').length, 29);
  assert.throws(() => store.issue(owner), { code: 'private_control_busy' });
  assert.throws(() => store.issue({ ...owner, generation: 8 }), { code: 'private_control_busy' });
});

test('pending and active grants expire at their exact deadlines without sliding renewal', () => {
  let now = 0;
  const store = createPrivateControl({ now: () => now });
  const expired = store.issue(owner);
  assert.equal(expired.expiresAt, 60000);
  now = 60000;
  denied(() => store.claim(expired.id, expired.token, owner));
  const ticket = store.issue(owner);
  now += 59999;
  const session = store.claim(ticket.id, ticket.token, owner);
  assert.equal(session.expiresAt, now + 300000);
  now = session.expiresAt - 1;
  assert.equal(store.validate(ticket.id, session.key, owner).expiresAt, session.expiresAt);
  now++;
  denied(() => store.validate(ticket.id, session.key, owner));
  assert.equal(store.lookup(ticket.id), null);
  assert.deepEqual(store.snapshot(), { pending: 0, active: 0, capacity: 1000 });
});

test('finish and revoke match exact binding and stale cleanup cannot remove a replacement', () => {
  const store = createPrivateControl(), ticket = store.issue(owner);
  assert.equal(store.finish({ ...owner, lease: 'wrong' }), false);
  assert.equal(store.revoke(owner), true);
  denied(() => store.claim(ticket.id, ticket.token, owner));
  const next = { ...owner, generation: 8, lease: 'new-host' };
  const replacement = store.issue(next), session = store.claim(replacement.id, replacement.token, next);
  assert.equal(store.revoke(owner), false);
  assert.equal(store.validate(replacement.id, session.key, next).id, replacement.id);
  assert.equal(store.finish(next), true);
  assert.equal(store.finish(next), false);
  denied(() => store.validate(replacement.id, session.key, next));
});

test('capacity and per-device bounds include pending tickets, reclaiming expired records', () => {
  let now = 0;
  const store = createPrivateControl({ now: () => now, capacity: 2 });
  store.issue(owner);
  assert.throws(() => store.issue(owner), { code: 'private_control_busy' });
  store.issue({ ...owner, deviceID: 'b' });
  assert.throws(() => store.issue({ ...owner, deviceID: 'c' }), { code: 'private_control_capacity' });
  now = 60000;
  assert.equal(store.cleanup(), 2);
  assert.ok(store.issue(owner).token);
});

test('metadata is detached and diagnostics never expose grant material or host bindings', () => {
  const store = createPrivateControl(), input = { ...owner }, ticket = store.issue(input);
  input.lease = 'mutated';
  const metadata = store.inspect(ticket.id);
  assert.deepEqual(metadata.binding, owner);
  metadata.binding.lease = 'mutated';
  assert.equal(store.inspect(ticket.id).binding.lease, owner.lease);
  const session = store.claim(ticket.id, ticket.token, owner);
  const serialized = JSON.stringify([store.snapshot(), store.inspect(ticket.id)]);
  for (const value of [ticket.token, session.key]) assert.ok(!serialized.includes(value));
  const diagnostic = JSON.stringify(store.snapshot());
  for (const value of [owner.deviceID, owner.lease, ticket.id]) assert.ok(!diagnostic.includes(value));
  denied(() => store.validate(ticket.id, 'é'.repeat(43), owner));
  denied(() => store.validate(ticket.id, undefined, owner));
  assert.throws(() => store.issue({ ...owner, generation: NaN }), { code: 'private_control_binding_invalid' });
  assert.throws(() => createPrivateControl({ capacity: 0 }), { code: 'private_control_configuration_invalid' });
  assert.throws(() => createPrivateControl({ linkTTL: 60001 }), { code: 'private_control_configuration_invalid' });
});
