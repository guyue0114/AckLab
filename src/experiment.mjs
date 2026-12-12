import { withCluster, get, put } from './cluster.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

export const POLICIES = ['local', 'both'];
export const CASES = ['update', 'insert'];
export const GATES = [1, 2, 3];

function readRows(dir, role) {
  return readFileSync(join(dir, role + '.ndjson'), 'utf8')
    .split('\n').filter(Boolean).map(line => JSON.parse(line));
}

export async function crashTrial(root, policy, scenario, gate) {
  assert.ok(CASES.includes(scenario) && GATES.includes(gate));
  const key = 'order/042';
  const value = 'paid';
  return withCluster(root, policy, async c => {
    if (scenario === 'update') await put(c, key, 'pending');
    const before = await get(c, key);
    const start = performance.now();
    const { ackMs, seq, trace } = await put(c, key, value, { gate });
    const step = event => trace.push({ event, ms: performance.now() - start });
    const exit = await c.primary.stop(true);
    step('killed');
    assert.equal(c.primary.queue.length, 0, 'unexpected protocol message at crash');
    const live = await get(c, key);
    step('live');
    await c.restartReplica();
    const recovered = await get(c, key);
    step('reopened');
    const logs = { primary: readRows(c.dir, 'primary'), replica: readRows(c.dir, 'replica') };
    const ack = ackMs !== null;
    const exact = recovered.value === value;
    const record = { scenario, policy, gate, key, value, seq, before, ack, ackMs, live,
      recovered, exact, exit, trace, logs };
    // These are assertions on observations, not a substitute for the GETs.
    assert.equal(before.value, scenario === 'update' ? 'pending' : null);
    assert.equal(ack, policy === 'local' || gate === 3);
    assert.deepEqual(live, recovered);
    assert.deepEqual(logs.primary.at(-1), { seq, key, value });
    assert.deepEqual(logs.replica, logs.primary.slice(0, gate === 1 ? seq - 1 : seq));
    assert.equal(recovered.value, gate === 1 ? before.value : value);
    assert.equal(recovered.seq, logs.replica.length);
    return record;
  });
}

export function summarize(samples) {
  assert.ok(samples.length && samples.every(x => Number.isFinite(x) && x >= 0));
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = p => sorted[Math.ceil(sorted.length * p) - 1];
  return { n: sorted.length, p50: percentile(.5), p95: percentile(.95), p99: percentile(.99) };
}

export async function benchmark(root, { delays, count, warmup }, notify = () => {}) {
  assert.ok(Number.isInteger(count) && count > 0 && count % 2 === 0);
  const results = [];
  for (const delayMs of delays) {
    const runs = POLICIES.map(policy => ({ delayMs, policy, samples: [] }));
    // Two blocks per policy. Reverse the order second time to reduce drift.
    for (const block of [0, 1]) {
      for (const run of (block ? [...runs].reverse() : runs)) {
        await withCluster(root, run.policy, async c => {
          const half = count / 2;
          for (let i = -warmup; i < half; i++) {
            const key = i < 0 ? 'warm/' + (-i) : 'item/' + (i + block * half);
            const value = 'v'.repeat(64);
            const { ackMs } = await put(c, key, value, { delayMs });
            if (i >= 0) run.samples.push(ackMs);
          }
          const lastKey = 'item/' + (half * (block + 1) - 1);
          assert.deepEqual(await get(c, lastKey), { seq: warmup + half, value: 'v'.repeat(64) });
        });
      }
    }
    for (const run of runs) {
      assert.equal(run.samples.length, count);
      const row = { ...run, ...summarize(run.samples) };
      results.push(row);
      notify(row);
    }
  }
  return results;
}
