import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { consola } from 'consola/basic';
import { getDatabase } from '../db/database.js';
import { withinDeadline } from '../deadline.js';
import { SUSPEND_RATE_PER_MINUTE } from './batch.js';

const timing = { beatMs: 10000, staleSeconds: 60, deadlineMs: 5000, suspendGapSeconds: 60 / SUSPEND_RATE_PER_MINUTE };

const held = new Set();

const release = async (database, owner) => {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await database.query('DELETE FROM batch_guards WHERE owner = $1', [owner]);
      return;
    } catch (error) {
      if (attempt === 2) consola.error('Unable to release the batch guard', error);
      else await delay(1000);
    }
  }
};

const releaseWithinDeadline = (database, owner) =>
  withinDeadline(release(database, owner), timing.deadlineMs).catch(() => {
    consola.error('The batch guard release took too long');
  });

const holdBatchGuard = async ({ browserId, action }, run) => {
  const database = await getDatabase();
  const owner = randomUUID();
  const keys = [];
  let closed = false;
  const drop = () => {
    closed = true;
    keys.forEach((key) => held.delete(key));
  };
  const acquired = await withinDeadline(
    database.transaction(async (tx) => {
      const lock = async (key) => {
        if (closed || held.has(key)) return false;
        const { rowCount } = await tx.query(
          `INSERT INTO batch_guards (key, owner) VALUES ($1, $2)
           ON CONFLICT (key) DO UPDATE SET owner = $2, beat = now()
           WHERE batch_guards.beat < now() - make_interval(secs => $3)`,
          [key, owner, timing.staleSeconds]
        );
        if (rowCount > 0 && !closed) {
          keys.push(key);
          held.add(key);
        }
        return rowCount > 0 && !closed;
      };
      if (!(await lock('browser:' + browserId))) return false;
      if (!action || (await lock(action + ':1')) || (await lock(action + ':2'))) return true;
      await tx.query('DELETE FROM batch_guards WHERE owner = $1', [owner]);
      return false;
    }),
    timing.deadlineMs
  ).catch(async (error) => {
    drop();
    await releaseWithinDeadline(database, owner);
    throw error;
  });
  if (!acquired) {
    drop();
    return false;
  }
  const lost = new AbortController();
  const limitMs = (timing.staleSeconds * 1000) / 2;
  let lastBeat = Date.now();
  let pending = false;
  const timer = setInterval(() => {
    if (Date.now() - lastBeat >= limitMs) lost.abort();
    if (pending) return;
    pending = true;
    database
      .query('UPDATE batch_guards SET beat = now() WHERE owner = $1', [owner])
      .then(({ rowCount }) => {
        if (rowCount === keys.length) lastBeat = Date.now();
        else lost.abort();
      })
      .catch(() => {})
      .finally(() => {
        pending = false;
      });
  }, timing.beatMs);
  timer.unref();
  try {
    await run(database, lost.signal, owner);
    return true;
  } finally {
    clearInterval(timer);
    drop();
    await releaseWithinDeadline(database, owner);
  }
};

const takeSuspendSlot = async (database) => {
  const { rowCount } = await database.query(
    `INSERT INTO batch_guards (key, owner, beat) VALUES ('pace:suspend', $1, clock_timestamp())
     ON CONFLICT (key) DO UPDATE SET beat = clock_timestamp()
     WHERE batch_guards.beat <= clock_timestamp() - make_interval(secs => $2)`,
    [randomUUID(), timing.suspendGapSeconds]
  );
  return rowCount > 0;
};

const suspendSlotDue = async (database) => {
  const { rows } = await database.query(
    `SELECT NOT EXISTS (
       SELECT 1 FROM batch_guards WHERE key = 'pace:suspend' AND beat > clock_timestamp() - make_interval(secs => $1)
     ) AS due`,
    [timing.suspendGapSeconds]
  );
  return rows[0].due;
};

export { holdBatchGuard, takeSuspendSlot, suspendSlotDue, timing };
