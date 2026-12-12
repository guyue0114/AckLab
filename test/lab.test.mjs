import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withCluster, get, put } from '../src/cluster.mjs';
import { Journal } from '../src/journal.mjs';
import { POLICIES, GATES, CASES, crashTrial, summarize, benchmark } from '../src/experiment.mjs';

const root = dirname(fileURLToPath(import.meta.url));

test('a single IPC read may deliver several messages before any promise resumes', async () => {
  await withCluster(root, 'local', async ({ primary }) => {
    // Reproduce back-to-back delivery without depending on OS pipe scheduling.
    const saved = primary.take('localSaved', 1);
    primary.proc.emit('message', { kind: 'localSaved', seq: 1 });
    primary.proc.emit('message', { kind: 'ack', seq: 1 });
    primary.proc.emit('message', { kind: 'replicate', row: { seq: 1 } });
    await saved;
    assert.deepEqual(primary.queue.map(m => m.kind), ['ack', 'replicate']);
    await primary.take('ack', 1);
    assert.equal((await primary.take('replicate')).row.seq, 1);
    assert.equal(primary.queue.length, 0);
  });
});

test('journal rejects incomplete or discontinuous records', () => {
  const dir = mkdtempSync(join(root, '.acktest-'));
  try {
    const path = join(dir, 'log');
    writeFileSync(path, '{"seq":1');
    assert.throws(() => new Journal(path), /incomplete/);
    writeFileSync(path, '{"seq":2,"key":"a","value":"b"}\n');
    assert.throws(() => new Journal(path), /order/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('nearest rank, no in-place sort or empty percentiles', () => {
  const values = [4, 2, 1, 3];
  assert.deepEqual(summarize(values), { n: 4, p50: 2, p95: 4, p99: 4 });
  assert.equal(values[0], 4);
  assert.throws(() => summarize([]));
});

for (const policy of POLICIES) {
  test(policy + ' replays multiple keys, updates and empty strings', () =>
    withCluster(root, policy, async c => {
      assert.equal((await get(c, 'missing')).value, null);
      await put(c, 'a', 'old');
      await put(c, 'b', '');
      await put(c, 'a', 'new\n你好');
      await c.restartReplica();
      assert.equal((await get(c, 'a')).value, 'new\n你好');
      assert.equal((await get(c, 'b')).value, '');
      await put(c, 'b', 'next');
      assert.deepEqual(await get(c, 'b'), { value: 'next', seq: 4 });
    }));
  for (const scenario of CASES) {
    for (const gate of GATES) {
      test([policy, scenario, 'gate', gate].join(' '), async () => {
        const r = await crashTrial(root, policy, scenario, gate);
        const events = r.trace.map(t => t.event);
        assert.deepEqual(events.slice(-3), ['killed', 'live', 'reopened']);
        assert.equal(events.includes('ack'), r.ack);
        assert.equal(r.ack && !r.exact, policy === 'local' && gate === 1);
        assert.equal(events.includes('replicaSaved'), gate > 1);
        if (r.ack && gate > 1) {
          assert.equal(events.indexOf('ack') < events.indexOf('replicaSaved'), policy === 'local');
        }
      });
    }
  }
}

test('latency samples exclude warmups and separate delay groups', async () => {
  const results = await benchmark(root, { count: 4, delays: [0, 2], warmup: 1 });
  assert.equal(results.length, 4);
  for (const r of results) {
    assert.equal(r.n, 4);
    assert.deepEqual(summarize(r.samples), { n:r.n, p50:r.p50, p95:r.p95, p99:r.p99 });
  }
});
