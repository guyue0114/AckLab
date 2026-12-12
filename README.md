# AckLab

**Can a client read an acknowledged write after the primary crashes?** AckLab is a small replicated key-value store and a crash experiment that checks that question against the replica’s actual log.

Start with an order marked `pending`. Change it to `paid`, force the primary to exit before it forwards the update, and read the order from the replica. With a local acknowledgement, the client has a success response in hand while the replica still says `pending`.

[中文说明](README.zh-CN.md) · [Offline demo](docs/index.html) · [Raw measurements](docs/acklab.json)

## Try it

Open **docs/index.html** locally to explore a recorded run in English or Chinese. Switch between **Update** and **Insert**, choose a crash point and expand the event logs. The demo is self-contained and works offline.

To run the experiment, use Node.js 22 or newer. It only uses built-in modules.

```sh
node --test
node lab.mjs
```

Open `results/AckLab.html` for your run. The file `results/acklab.json` contains the timestamps, both logs for each fault, readback results and raw latency samples. On Windows, `run.cmd` runs the experiment and opens the report.

| Command | What it does |
| --- | --- |
| `node lab.mjs --count=20 --delays=0,5` | Short run with 20 measured writes per policy and delay |
| `node lab.mjs --render` | Audit local results and rebuild the report without rerunning the experiment |
| `node lab.mjs --demo` | Regenerate the English demo from the committed sample |

Use an even count from 4 to 2,000 and up to eight integer delays from 0 to 1,000 ms. A large delay applies to every write, including warmups.

## What the client sees

**Local ACK** returns success after the primary appends a record and calls `fsync`. **Replica ACK** also waits for the replica to append, call `fsync` and return a receipt. For each policy, a separate driver observes the client response, stops the primary and issues two reads. The first read goes to the running replica. The second goes to a fresh process that rebuilds its index from the replica’s log.

| Primary stops | Local ACK · client / restarted replica | Replica ACK · client / restarted replica |
| --- | --- | --- |
| Before the write is forwarded | ACK / `pending` | No ACK / `pending` |
| After replica fsync, before the receipt reaches the primary | ACK / `paid` | No ACK / `paid` |
| After the protocol finishes | ACK / `paid` | ACK / `paid` |

This table uses the update trials. For a new order, the first row returns a missing key. The middle row shows why a missing response is ambiguous. The change may already be on disk.

## Reproducing the fault

The primary and replica are child processes with independent append-only journals. A third process acts as client and relays ordered IPC messages. It parks the primary before forwarding a record, withholds a receipt, or waits for completion. Each barrier makes a specific ordering reproducible without racing a timer. The driver then forcibly terminates only its own primary process.

```mermaid
sequenceDiagram
    participant C as Client
    participant P as Primary
    participant R as Replica
    C->>P: PUT order/042 paid
    P->>P: Append and fsync
    opt Local ACK
        P-->>C: Success
    end
    Note over P: Fault point 1
    P->>R: Replicate record
    R->>R: Append and fsync
    Note over P,R: Fault point 2
    R-->>P: Receipt
    opt Replica ACK
        P-->>C: Success
    end
    Note over P: Fault point 3
```

Each of the 12 trials combines a policy, an operation and a fault point. The audit checks the event order, exit status, both journals and both GET responses. It flags acknowledged writes absent or stale on the restarted replica separately from unacknowledged writes that are already present. The journal rejects sequence gaps and incomplete trailing records.

## What does waiting cost?

The included run used Node.js 24.22.3 on Windows x64. Each row summarizes 100 healthy writes **per policy**. Values are in milliseconds.

| Configured delay before send | Local P50 | Replica P50 | Local P95 | Replica P95 |
| ---: | ---: | ---: | ---: | ---: |
| 0 | 1.33 | 2.82 | 1.78 | 4.02 |
| 5 | 2.28 | 15.48 | 2.60 | 23.75 |
| 20 | 2.41 | 31.44 | 2.94 | 41.16 |

The client clock starts before PUT and stops on receipt of the ACK. The driver waits for replication to finish before issuing the next write. Each value is 64 bytes. There are two blocks with reversed policy order, each with five warmups per policy. Percentiles use nearest rank. The timer before forwarding is a requested delay. Scheduling and disk flush times vary by machine.

## Scope

A stale replica shows that an acknowledged value can be unavailable during primary downtime. The primary’s own journal can still contain the write. These targeted trials cannot estimate a production failure rate. The experiment covers one outstanding write, a single host and process failure between journal appends. Power loss, torn-write repair, network partitions, leader election and concurrent requests remain outside its scope.

## Code map

| Path | Responsibility |
| --- | --- |
| [src/journal.mjs](src/journal.mjs) | Append, flush, validate and replay records |
| [src/worker.mjs](src/worker.mjs) | Primary and replica protocol handlers |
| [src/cluster.mjs](src/cluster.mjs) | IPC routing, barriers, process lifecycle and client timer |
| [src/experiment.mjs](src/experiment.mjs) | Crash matrix, healthy workloads and percentiles |
| [src/report.mjs](src/report.mjs) | Offline audit and report generation |
| [test](test) | Recovery, ordering, corruption and reproducibility checks |
