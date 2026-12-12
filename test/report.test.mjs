import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { audit, report } from '../src/report.mjs';

const sample = JSON.parse(readFileSync(new URL('../docs/acklab.json', import.meta.url), 'utf8'));

test('the local ACK has a counterexample for an insert and an update', () => {
  const { failures, unknown } = audit(sample);
  assert.equal(failures.length, 2);
  assert.ok(failures.every(r => r.policy === 'local' && r.gate === 1));
  assert.equal(unknown.length, 2);
  assert.ok(unknown.every(r => r.policy === 'both' && r.gate === 2));
});

test('detect an invalid GET, receipt, latency summary or omitted trial', () => {
  for (const change of [
    d => { d.trials[0].recovered.value = 'paid'; },
    d => { d.trials[0].trace.splice(2, 1); },
    d => { d.latency[0].p95 += 1; },
    d => { d.trials.pop(); }
  ]) {
    const data = structuredClone(sample);
    change(data);
    assert.throws(() => audit(data));
  }
});

test('published demo can be regenerated from the checked-in measurements', () => {
  const demo = readFileSync(new URL('../docs/index.html', import.meta.url), 'utf8');
  assert.equal(report(sample, 'en').replaceAll('\r\n', '\n'), demo.replaceAll('\r\n', '\n'));
  assert.match(report(sample), /<html lang="zh-CN">/);
});
