import { Journal } from './journal.mjs';
import assert from 'node:assert/strict';

const [, , role, file, policy] = process.argv;
assert.ok(['primary', 'replica'].includes(role));
assert.ok(['local', 'both'].includes(policy));
const log = new Journal(file);
const send = (kind, fields = {}) => process.send({ kind, ...fields });
let outstanding = null;

function onPrimary(message) {
  if (message.kind === 'put') {
    assert.equal(outstanding, null, 'one request at a time');
    const { key, value, delayMs, hold } = message;
    const seq = log.sequence + 1;
    outstanding = { key, value, seq };
    log.append(outstanding);
    send('localSaved', { seq });
    if (policy === 'local') send('ack', { seq });
    // Deliberately park here until the driver ends the process. This gives
    // an exact pre-send fault point without guessing a wall-clock timeout.
    if (hold) return send('parked', { seq });
    const ship = () => send('replicate', { row: outstanding });
    if (delayMs > 0) setTimeout(ship, delayMs);
    else ship();
    return;
  }
  assert.equal(message.kind, 'receipt');
  const { seq } = message;
  assert.equal(seq, outstanding.seq);
  if (policy === 'both') send('ack', { seq });
  outstanding = null;
  send('complete', { seq });
}

function onReplica(message) {
  if (message.kind === 'get') {
    return send('read', { value: log.get(message.key), seq: log.sequence });
  }
  assert.equal(message.kind, 'replicate');
  log.append(message.row);
  send('receipt', { seq: message.row.seq });
}

process.on('message', role === 'primary' ? onPrimary : onReplica);
process.on('disconnect', () => {
  log.close();
  process.exit(0);
});
send('ready', { seq: log.sequence });
