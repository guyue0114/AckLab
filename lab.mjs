import { POLICIES, CASES, GATES, benchmark, crashTrial } from './src/experiment.mjs';
import { audit, report } from './src/report.mjs';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = dirname(fileURLToPath(import.meta.url));
const out = join(root, 'results');
function render(data, demo = false) {
  const path = demo ? join(root, 'docs', 'index.html') : join(out, 'AckLab.html');
  const { failures, unknown } = audit(data);
  console.log('Acknowledged writes missing or stale on replica:', failures.length);
  console.log('Unacknowledged writes present on replica:', unknown.length);
  writeFileSync(path, report(data, demo ? 'en' : 'zh-CN'));
  console.log('Report: ' + path);
}

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--demo') {
  render(JSON.parse(readFileSync(join(root, 'docs', 'acklab.json'), 'utf8')), true);
} else if (args.length === 1 && args[0] === '--render') {
  render(JSON.parse(readFileSync(join(out, 'acklab.json'), 'utf8')));
} else {
  const option = (name, fallback) => {
    const match = args.find(a => a.startsWith('--' + name + '='));
    return match ? match.split('=')[1] : fallback;
  };
  if (args.some(a => !/^--(count=\d+|delays=\d+(,\d+)*)$/.test(a))) {
    throw Error('Usage: node lab.mjs [--count=100] [--delays=0,5,20] or node lab.mjs --render | --demo');
  }
  const count = Number(option('count', '100'));
  const delays = [...new Set(option('delays', '0,5,20').split(',').map(Number))].sort((a,b)=>a-b);
  assert.ok(Number.isInteger(count) && count >= 4 && count <= 2000 && count % 2 === 0,
    'count must be even, between 4 and 2000');
  assert.ok(delays.length <= 8 && delays.every(x => Number.isInteger(x) && x >= 0 && x <= 1000),
    'choose up to eight integer delays between 0 and 1000 ms');
  const config = { count, delays, warmup: 5, blocks: 2, valueBytes: 64, concurrency: 1 };
  const started = new Date().toISOString();
  const trials = [];
  console.log('AckLab | Crash tests');
  for (const scenario of CASES) {
    for (const gate of GATES) {
      for (const policy of POLICIES) {
        const run = await crashTrial(root, policy, scenario, gate);
        trials.push(run);
        console.log(scenario, gate, policy.padEnd(5), run.ack ? 'ACK   ' : 'no ACK',
          '->', run.recovered.value ?? '(missing)');
      }
    }
  }
  console.log('Healthy runs | delay / policy / client latency');
  const latency = await benchmark(root, config, r =>
    console.log(r.delayMs + 'ms', r.policy.padEnd(5), 'p50', r.p50.toFixed(3), 'p95', r.p95.toFixed(3), 'ms'));
  const data = { schema: 1, started, finished: new Date().toISOString(),
    system: { runtime: process.version, platform: process.platform, arch: process.arch, transport: 'node-ipc' },
    config, trials, latency };
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'acklab.json'), JSON.stringify(data, null, 2) + '\n');
  render(data);
}
