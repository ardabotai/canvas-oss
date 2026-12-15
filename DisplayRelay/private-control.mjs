import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }); };
const hash = value => createHash('sha256').update(value).digest();
const secret = () => randomBytes(32).toString('base64url');
function binding(value) {
  if (!value || Array.isArray(value) || typeof value !== 'object' ||
      typeof value.deviceID !== 'string' || !value.deviceID || value.deviceID.length > 256 ||
      !Number.isSafeInteger(value.generation) || value.generation < 0 ||
      typeof value.lease !== 'string' || !value.lease || value.lease.length > 256)
    fail(400, 'private_control_binding_invalid');
  return { deviceID: value.deviceID, generation: value.generation, lease: value.lease };
}
const matches = (a, b) => a.deviceID === b.deviceID && a.generation === b.generation && a.lease === b.lease;
const authenticates = (value, digest) => typeof value === 'string' &&
  /^[A-Za-z0-9_-]{43}$/.test(value) && Buffer.isBuffer(digest) && timingSafeEqual(hash(value), digest);

// Memory-only delegation, independent of transport. Callers must derive CURRENT
// binding from authenticated relay records, never from request JSON. Possession
// of an ID alone grants nothing. No timers/listeners or persistent secrets.
export function createPrivateControl({ now = Date.now, capacity = 1000, linkTTL = 60000, sessionTTL = 300000 } = {}) {
  if (typeof now !== 'function' || !Number.isInteger(capacity) || capacity < 1 || capacity > 10000 ||
      !Number.isInteger(linkTTL) || linkTTL < 1 || linkTTL > 60000 ||
      !Number.isInteger(sessionTTL) || sessionTTL < 1 || sessionTTL > 300000)
    fail(400, 'private_control_configuration_invalid');
  const records = new Map(), devices = new Map();
  function remove(record) {
    records.delete(record.id);
    if (devices.get(record.binding.deviceID) === record.id) devices.delete(record.binding.deviceID);
    delete record.ticketHash;
    delete record.keyHash;
  }
  function cleanup() {
    let removed = 0;
    const time = now();
    for (const record of records.values()) if (record.expiresAt <= time) { remove(record); removed++; }
    return removed;
  }
  function find(id) {
    const record = records.get(id);
    if (record && record.expiresAt <= now()) { remove(record); return undefined; }
    return record;
  }
  function inspect(id) {
    const record = find(id);
    return record ? { binding: { ...record.binding }, state: record.state, expiresAt: record.expiresAt } : null;
  }
  function finish(currentBinding) {
    const current = binding(currentBinding), record = find(devices.get(current.deviceID));
    if (!record || !matches(record.binding, current)) return false;
    remove(record);
    return true;
  }
  return {
    issue(currentBinding) {
      const current = binding(currentBinding);
      cleanup();
      if (devices.has(current.deviceID)) fail(409, 'private_control_busy');
      if (records.size >= capacity) fail(503, 'private_control_capacity');
      const id = randomUUID(), token = secret(), expiresAt = now() + linkTTL;
      records.set(id, { id, binding: current, state: 'pending', ticketHash: hash(token), expiresAt });
      devices.set(current.deviceID, id);
      return { id, token, expiresAt };
    },
    claim(id, token, currentBinding) {
      const current = binding(currentBinding), record = find(id);
      if (!record || record.state !== 'pending' || !matches(record.binding, current) ||
          !authenticates(token, record.ticketHash)) fail(401, 'private_control_invalid');
      // No await between checking and consuming: concurrent claimants cannot
      // both win. Delete the ticket digest rather than keeping a replay cache.
      const key = secret();
      delete record.ticketHash;
      record.keyHash = hash(key);
      record.state = 'active';
      record.expiresAt = now() + sessionTTL;
      return { id: record.id, key, expiresAt: record.expiresAt };
    },
    validate(id, key, currentBinding) {
      const current = binding(currentBinding), record = find(id);
      if (!record || record.state !== 'active' || !matches(record.binding, current) ||
          !authenticates(key, record.keyHash)) fail(401, 'private_control_invalid');
      return { id: record.id, binding: { ...record.binding }, expiresAt: record.expiresAt };
    },
    inspect,
    lookup: inspect,
    finish,
    revoke: finish,
    cleanup,
    snapshot() {
      cleanup();
      let pending = 0, active = 0;
      for (const record of records.values()) record.state === 'pending' ? pending++ : active++;
      return { pending, active, capacity };
    },
  };
}
