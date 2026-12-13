// Child for test/agent-tail.test.js: records continuously for 1.5 s into the default tail sink (process.stdout),
// measuring the largest event-loop gap and the slowest record() call, then reports on inherited fd 3.
import { writeSync } from 'node:fs';
import { createTail } from '../../src/tail.js';

const record = createTail({ env: { AGENT_TAIL: '1' } });
let maxGap = 0;
let last = Date.now();
let accepted = 0;
let total = 0;
let maxCall = 0;
const end = last + 1500;
const tick = () => {
  const now = Date.now();
  maxGap = Math.max(maxGap, now - last);
  last = now;
  for (let i = 0; i < 50; i++) {
    const t0 = process.hrtime.bigint();
    if (record('GET', '/stalled-' + 'x'.repeat(100), 200, 1, 1)) accepted++;
    maxCall = Math.max(maxCall, Number(process.hrtime.bigint() - t0) / 1e6);
    total++;
  }
  if (now < end) setImmediate(tick);
  else {
    writeSync(3, JSON.stringify({ isTTY: process.stdout.isTTY, maxGap, accepted, total, maxCall }) + '\n');
    process.exit(0);
  }
};
tick();
