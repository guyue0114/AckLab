import { openSync, readFileSync, closeSync, writeFileSync, fsyncSync } from 'node:fs';
import assert from 'node:assert/strict';

function validate(row, expected) {
  assert.equal(row.seq, expected, 'out-of-order log entry');
  assert.ok(typeof row.key === 'string' && row.key.length > 0, 'empty key');
  assert.equal(typeof row.value, 'string', 'values must be strings');
}

// A node only opens its own file. Refuse partial records instead of silently
// claiming recovery. The experiment only injects failures BETWEEN appends.
export class Journal {
  #fd;
  #values = new Map();
  #last = 0;
  constructor(file) {
    this.#fd = openSync(file, 'a+');
    try {
      const data = readFileSync(this.#fd, 'utf8');
      if (data && !data.endsWith('\n')) throw Error('incomplete log tail');
      for (const line of data.split('\n').slice(0, -1)) {
        const row = JSON.parse(line);
        validate(row, this.#last + 1);
        this.#index(row);
      }
    } catch (e) {
      this.close();
      throw e;
    }
  }
  get sequence() { return this.#last; }
  get(key) { return this.#values.get(key) ?? null; }
  #index(row) {
    this.#last = row.seq;
    this.#values.set(row.key, row.value);
  }
  append(row) {
    validate(row, this.#last + 1);
    writeFileSync(this.#fd, JSON.stringify(row) + '\n', 'utf8');
    fsyncSync(this.#fd);
    this.#index(row);
  }
  close() { closeSync(this.#fd); }
}
