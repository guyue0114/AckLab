import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

// IPC messages are ordered. Buffer early arrivals, and fail fast on exit,
// protocol mismatch or stalled workers instead of accepting a partial run.
class Worker {
  queue = [];
  pending = null;
  error = null;
  constructor(role, path, policy) {
    this.role = role;
    this.proc = fork(new URL('./worker.mjs', import.meta.url), [role, path, policy],
      { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], execArgv: [], windowsHide: true });
    this.proc.on('message', m => {
      // A pipe read can dispatch several messages in the same turn. Detach
      // the waiter synchronously so the next message goes into the FIFO.
      const waiter = this.pending;
      if (!waiter) {
        this.queue.push(m);
        return;
      }
      this.pending = null;
      waiter.resolve(m);
    });
    this.exited = new Promise(resolve => {
      this.proc.once('exit', (code, signal) => {
        this.fail(Error(role + ' exited (' + (signal ?? code) + ')'));
        resolve({ code, signal });
      });
      this.proc.on('error', error => {
        this.fail(error);
        if (!this.proc.pid) resolve({ error: error.message });
      });
    });
  }
  fail(error) {
    this.error ??= error;
    this.pending?.reject(error);
  }
  send(message) {
    if (this.error) throw this.error;
    this.proc.send(message);
  }
  async take(kind, seq) {
    if (this.error) throw this.error;
    assert.equal(this.pending, null, 'only one outstanding receive per worker');
    let m = this.queue.shift();
    if (!m) {
      let timeout, waiter;
      try {
        m = await new Promise((resolve, reject) => {
          waiter = { resolve, reject };
          this.pending = waiter;
          timeout = setTimeout(() => reject(Error(this.role + ' timeout waiting for ' + kind)), 15000);
        });
      } finally {
        clearTimeout(timeout);
        if (this.pending === waiter) this.pending = null;
      }
    }
    assert.equal(m.kind, kind, this.role + ' sent ' + m.kind + ', expected ' + kind);
    if (seq !== undefined) assert.equal(m.seq, seq);
    return m;
  }
  async stop(crash = false) {
    if (this.proc.pid && this.proc.exitCode === null && this.proc.signalCode === null) {
      if (crash) assert.ok(this.proc.kill('SIGKILL'), 'failed to stop the primary');
      else if (this.proc.connected) this.proc.disconnect();
    }
    const result = await this.exited;
    if (crash) assert.ok(result.signal === 'SIGKILL' || result.code > 0, 'expected forced exit');
    return result;
  }
}

// The driver is both client and transport, never a storage node. Only the
// replica's own process answers GET. Recovery starts a NEW process.
export async function withCluster(root, policy, experiment) {
  assert.ok(['local', 'both'].includes(policy));
  const dir = mkdtempSync(join(root, '.acklab-'));
  const replicaPath = join(dir, 'replica.ndjson');
  const cluster = { dir, policy };
  try {
    cluster.primary = new Worker('primary', join(dir, 'primary.ndjson'), policy);
    cluster.replica = new Worker('replica', replicaPath, policy);
    await Promise.all([cluster.primary.take('ready', 0), cluster.replica.take('ready', 0)]);
    cluster.restartReplica = async () => {
      const stop = await cluster.replica.stop();
      assert.equal(stop.code, 0);
      cluster.replica = new Worker('replica', replicaPath, policy);
      await cluster.replica.take('ready');
    };
    return await experiment(cluster);
  } finally {
    await Promise.all([cluster.primary?.stop(), cluster.replica?.stop()]);
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function get(cluster, key) {
  cluster.replica.send({ kind: 'get', key });
  const { seq, value } = await cluster.replica.take('read');
  return { seq, value };
}

// Gate 1: the primary is parked before shipping the record.
// Gate 2: the replica sent a receipt, but the transport withholds it.
// Gate 3: the whole protocol completed, including delivery of the client ACK.
// With no gate, use the same transport for a failure-free latency sample.
export async function put(cluster, key, value, { delayMs = 0, gate = 0 } = {}) {
  assert.ok(Number.isInteger(delayMs) && delayMs >= 0 && delayMs <= 1000);
  assert.ok([0, 1, 2, 3].includes(gate));
  const { primary, replica, policy } = cluster;
  const trace = [];
  const start = performance.now();
  function mark(event) {
    const ms = performance.now() - start;
    if (gate) trace.push({ event, ms });
    return ms;
  }
  let ackMs = null;
  const result = () => ({ seq, ackMs, trace });
  mark('put');
  primary.send({ kind: 'put', key, value, delayMs, hold: gate === 1 });
  const { seq } = await primary.take('localSaved');
  mark('localSaved');
  async function receiveAck() {
    await primary.take('ack', seq);
    ackMs = mark('ack');
  }
  if (policy === 'local') await receiveAck();
  if (gate === 1) {
    await primary.take('parked', seq);
    return result();
  }
  const msg = await primary.take('replicate');
  assert.deepEqual(msg.row, { key, value, seq });
  replica.send(msg);
  mark('sent');
  const receipt = await replica.take('receipt', seq);
  mark('replicaSaved');
  if (gate === 2) return result();
  primary.send(receipt);
  mark('forwarded');
  if (policy === 'both') await receiveAck();
  await primary.take('complete', seq);
  mark('complete');
  return result();
}
