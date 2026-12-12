import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { POLICIES, CASES, GATES, summarize } from './experiment.mjs';

const template = readFileSync(new URL('./report.template.html', import.meta.url), 'utf8');
const marker = '/*ACKLAB_JSON*/null';

// Recheck each observation from the saved evidence, independently of the
// live driver's policy assertions. A missing ACK is not a failed write.
export function audit(data) {
  assert.equal(data.schema, 1);
  const { trials, latency, config } = data;
  const failures = [], unknown = [];
  assert.equal(trials.length, CASES.length * POLICIES.length * GATES.length);
  for (const scenario of CASES) for (const gate of GATES) for (const policy of POLICIES) {
    const r = trials.find(x => x.gate === gate && x.scenario === scenario && x.policy === policy);
    assert.ok(r, 'missing trial ' + [scenario, gate, policy].join('/'));
    assert.equal(r.key, 'order/042');
    assert.equal(r.value, 'paid');
    const initial = scenario === 'update' ? [{ key:r.key, seq:1, value:'pending' }] : [];
    const last = { key:r.key, seq:initial.length + 1, value:r.value };
    const expected = [...initial, last];
    assert.deepEqual(r.logs.primary, expected, 'primary log mismatch');
    assert.deepEqual(r.logs.replica, gate === 1 ? initial : expected, 'replica log mismatch');
    assert.deepEqual(r.before, { seq: initial.length, value: initial.at(-1)?.value ?? null });
    assert.equal(r.seq, last.seq);
    const replay = r.logs.replica.at(-1);
    assert.deepEqual(r.recovered, {seq:replay?.seq ?? 0, value:replay?.value ?? null}, 'replay mismatch');
    assert.deepEqual(r.live, r.recovered);
    assert.equal(r.exact, r.recovered.value === r.value);
    const events = ['put', 'localSaved'];
    if (policy === 'local') events.push('ack');
    if (gate > 1) events.push('sent', 'replicaSaved');
    if (gate === 3) {
      events.push('forwarded');
      if (policy === 'both') events.push('ack');
      events.push('complete');
    }
    events.push('killed', 'live', 'reopened');
    assert.deepEqual(r.trace.map(e=>e.event), events, 'trace mismatch');
    assert.ok(r.trace.every((e,i) => Number.isFinite(e.ms) && e.ms >= (r.trace[i-1]?.ms ?? 0)));
    assert.ok(r.exit.signal === 'SIGKILL' || r.exit.code > 0);
    const ack = r.trace.find(e => e.event === 'ack');
    assert.equal(r.ack, Boolean(ack));
    assert.equal(r.ackMs, ack?.ms ?? null);
    if (r.ack && !r.exact) failures.push(r);
    if (!r.ack && r.exact) unknown.push(r);
  }
  assert.ok(Number.isInteger(config.count) && Number.isInteger(config.warmup));
  assert.ok(config.delays.length && config.delays.every(x => Number.isInteger(x) && x >= 0));
  assert.equal(new Set(config.delays).size, config.delays.length);
  assert.equal(latency.length, config.delays.length * POLICIES.length);
  for (const delayMs of config.delays) for (const policy of POLICIES) {
    const row = latency.find(x => x.delayMs === delayMs && x.policy === policy);
    assert.ok(row, 'missing latency group');
    const { samples, n, p50, p95, p99 } = row;
    assert.equal(n, config.count);
    assert.deepEqual({ n, p50, p95, p99 }, summarize(samples), 'percentile mismatch');
  }
  return { failures, unknown };
}

export function report(data, lang='zh-CN') {
  audit(data);
  assert.equal(template.split(marker).length, 2);
  assert.ok(['zh-CN', 'en'].includes(lang));
  return template.replace('<html lang="zh-CN">', '<html lang="' + lang + '">')
    .replace(marker, () => JSON.stringify(data).replaceAll('<', '\\u003c'));
}
