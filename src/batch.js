import { setTimeout as delay } from 'node:timers/promises';
import { consola } from 'consola/basic';
import {
  insertBatch,
  readBatch,
  readOpenBatchItem,
  claimBatchItem,
  finishBatchItem,
  completeBatchItem,
  findLostBatchItems,
  deleteOldBatches
} from './models/batch.js';
import { holdBatchGuard, takeSuspendSlot, suspendSlotDue } from './models/batch-guard.js';
import { withinDeadline } from './deadline.js';
import { getBrowserInstance, transitionBrowserInstanceStatus } from './models/browsers.js';
import { suspendBrowserInstance, resumeBrowserInstance } from './routes/browsers/suspend.js';
import { browserMonitors } from './browser.js';
import { vms } from './vm/index.js';

const SOURCE_STATUS = { resume: 'suspended', suspend: 'running' };
const MAX_IDS = 1000;
const UNAVAILABLE = 'Unable to access batches. Please try again.';

const createBatch = async (input, { workspace, user }, scheduler) => {
  const action = input?.action;
  const ids = input?.browser_ids;
  if (action !== 'resume' && action !== 'suspend') return { status: 400, error: 'Use suspend or resume.' };
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    ids.some((id) => typeof id !== 'string' || id.length === 0 || id.length > 80 || id.includes('\0'))
  ) {
    return { status: 400, error: 'Give a list of browser IDs.' };
  }
  if (ids.length > MAX_IDS) {
    return { status: 400, error: 'Select at most ' + MAX_IDS + ' browsers. The request has ' + ids.length + '.' };
  }
  try {
    const boss = scheduler ?? (await (await import('./scheduler.js')).startScheduler());
    const data = await insertBatch({
      boss,
      action,
      browserIds: [...new Set(ids)],
      sourceStatus: SOURCE_STATUS[action],
      workspace,
      user
    });
    return { data };
  } catch (error) {
    consola.error('Unable to create batch', error);
    return { status: 503, error: UNAVAILABLE };
  }
};

const getBatch = async ({ batchId, workspaceId }) => {
  const notFound = { status: 404, error: 'Batch not found.' };
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(batchId)) return notFound;
  try {
    const data = await readBatch({ batchId, workspaceId });
    return data ? { data } : notFound;
  } catch (error) {
    consola.error('Unable to read batch', error);
    return { status: 503, error: UNAVAILABLE };
  }
};

const loadBrowser = async (item) =>
  item.browser_instance_id === null
    ? null
    : (await getBrowserInstance({ workspaceId: item.workspace_id, browserInstanceId: item.browser_instance_id })).data;

const targetStatus = (action) => (action === 'suspend' ? 'suspended' : 'running');

const probeTiming = { ms: 5000 };

const own = (signal) => {
  if (signal?.aborted) throw new Error('The batch guard was lost');
};

const vmInState = (browserId, status) =>
  withinDeadline(
    Promise.resolve().then(() =>
      status === 'suspended' ? vms.browserIsSuspended(browserId) : vms.resolveCdpUrl(browserId)
    ),
    probeTiming.ms
  );

const probeVm = async (browserId) => {
  try {
    if (await vmInState(browserId, 'suspended')) return 'suspended';
    return (await vmInState(browserId, 'running')) ? 'running' : 'missing';
  } catch {
    return 'unknown';
  }
};

const finishObservedAction = async (database, job, item, browser, signal) => {
  const { browserInstanceId, internalBrowserId } = browser;
  const workspaceId = item.workspace_id;
  const suspending = item.action === 'suspend';
  own(signal);
  const marked = await completeBatchItem(
    database,
    job,
    {
      workspaceId,
      browserInstanceId,
      toStatus: targetStatus(item.action),
      fromStatuses: suspending ? ['running', 'error', 'suspended'] : ['suspended', 'running']
    },
    signal
  );
  if (!suspending && marked.data && browser.status === 'suspended' && !signal?.aborted) {
    void browserMonitors.startBrowserMonitor({ workspaceId, browserInstanceId, internalBrowserId });
  }
};

const completeObservedAction = async (database, job, item, browser, signal) => {
  const observed = await vmInState(browser.internalBrowserId, targetStatus(item.action));
  own(signal);
  if (!observed) return false;
  await finishObservedAction(database, job, item, browser, signal);
  return true;
};

const reopenUnsuspended = async (database, item, browser, signal) => {
  own(signal);
  const reverted = await transitionBrowserInstanceStatus(
    {
      workspaceId: item.workspace_id,
      browserInstanceId: browser.browserInstanceId,
      fromStatuses: ['suspended'],
      toStatus: 'running'
    },
    database
  );
  if (reverted.data && !signal?.aborted) {
    void browserMonitors.startBrowserMonitor({
      workspaceId: item.workspace_id,
      browserInstanceId: browser.browserInstanceId,
      internalBrowserId: browser.internalBrowserId
    });
  }
  return reverted.data;
};

const markBrowserError = (database, item, browser, signal) => {
  own(signal);
  return transitionBrowserInstanceStatus(
    {
      workspaceId: item.workspace_id,
      browserInstanceId: browser.browserInstanceId,
      fromStatuses: ['running', 'suspended', 'starting'],
      toStatus: 'error'
    },
    database
  );
};

const settleLostItem = async (database, item, reason, signal) => {
  const job = { id: item.id, retryCount: item.attempt };
  const browser = await loadBrowser(item);
  own(signal);
  if (!browser) return finishBatchItem(database, job, 'skipped', 'browser_missing');
  if (browser.status === 'terminated') return finishBatchItem(database, job, 'skipped', 'wrong_state');
  if (item.expired && item.status === 'queued') return finishBatchItem(database, job, 'skipped', 'timeout');
  const suspending = item.action === 'suspend';
  const wanted = suspending ? 'suspended' : 'running';
  const state = await probeVm(browser.internalBrowserId);
  own(signal);
  if (state === wanted) {
    if (item.status === 'running') {
      return finishObservedAction(database, job, item, browser, signal).catch((error) => {
        own(signal);
        if (error.message === 'The batch guard was lost') throw error;
        return finishBatchItem(database, job, 'failed', 'wrong_state');
      });
    }
    if (browser.status === targetStatus(item.action)) return finishBatchItem(database, job, 'skipped', 'wrong_state');
    return;
  }
  if (state === 'missing') {
    await markBrowserError(database, item, browser, signal);
    own(signal);
    return finishBatchItem(database, job, 'failed', 'vm_missing');
  }
  if (state === 'unknown') {
    if (item.expired) return finishBatchItem(database, job, 'failed', 'check_failed');
    return;
  }
  if (suspending && browser.status === 'suspended') await reopenUnsuspended(database, item, browser, signal);
  own(signal);
  if (browser.status !== targetStatus(item.action) || item.status === 'running') {
    return finishBatchItem(database, job, 'failed', reason);
  }
};

const runBatchJob = async ([job], { suspend = suspendBrowserInstance, resume = resumeBrowserInstance } = {}) => {
  while (!job.signal?.aborted) {
    const candidate = await readOpenBatchItem(job.id);
    if (!candidate) return;
    const held = await holdBatchGuard(
      {
        browserId: candidate.browser_id,
        action: candidate.expired ? undefined : candidate.action
      },
      async (database, guardSignal, owner) => {
        const cancelled = () => job.signal?.aborted || guardSignal.aborted;
        const item = await readOpenBatchItem(job.id, database);
        own(guardSignal);
        if (!item || item.attempt >= job.retryCount || cancelled()) return;
        if (item.expired) return settleLostItem(database, item, 'timeout', guardSignal);
        const previous = { id: item.id, retryCount: item.attempt };
        let browser = await loadBrowser(item);
        own(guardSignal);
        if (!browser) return finishBatchItem(database, previous, 'skipped', 'browser_missing');
        if (
          item.status === 'running' &&
          browser.status !== 'terminated' &&
          (item.action === 'suspend' || browser.status !== targetStatus(item.action)) &&
          (await completeObservedAction(database, previous, item, browser, guardSignal))
        )
          return;
        if (
          item.status === 'running' &&
          item.action === 'suspend' &&
          browser.status === 'suspended' &&
          (await reopenUnsuspended(database, item, browser, guardSignal))
        ) {
          browser = { ...browser, status: 'running' };
        }
        own(guardSignal);
        if (browser.status !== SOURCE_STATUS[item.action]) {
          if (item.status === 'running' && item.action === 'suspend' && browser.status === 'error') {
            throw new Error('Unable to confirm the state of the VM');
          }
          return finishBatchItem(database, previous, 'skipped', 'wrong_state');
        }
        if (cancelled()) return;
        if (item.action === 'suspend') {
          while (!(await suspendSlotDue(database)) || !(await takeSuspendSlot(database))) {
            if (cancelled()) return;
            await delay(1000, undefined, { signal: job.signal }).catch(() => {});
          }
        }
        if (!(await claimBatchItem(database, job))) {
          const open = await readOpenBatchItem(item.id, database);
          own(guardSignal);
          if (!open) return;
          let reason = 'moved';
          if (open.expired) reason = 'timeout';
          else if (open.browser_instance_id === null) reason = 'browser_missing';
          return finishBatchItem(database, previous, 'skipped', reason);
        }
        const beforeVm = async () => {
          const open = await readOpenBatchItem(item.id, database);
          if (cancelled()) return { error: 'GUARD_LOST' };
          if (open?.expired) return { error: 'EXPIRED' };
        };

        try {
          if (cancelled()) return;
          const change = item.action === 'suspend' ? suspend : resume;
          const result = await change({
            workspaceId: item.workspace_id,
            browser,
            guarded: true,
            signal: guardSignal,
            beforeVm,
            owner,
            mark: (transition) => completeBatchItem(database, job, transition, guardSignal)
          });
          if (result.error === 'EXPIRED') return finishBatchItem(database, job, 'skipped', 'timeout');
          if (result.error) throw new Error(result.error);
        } catch (error) {
          const current = await loadBrowser(item);
          own(guardSignal);
          if (!current) return finishBatchItem(database, job, 'skipped', 'browser_missing');
          if (job.retryCount >= job.retryLimit) {
            await settleLostItem(
              database,
              { ...item, attempt: job.retryCount, status: 'running' },
              'action_failed',
              guardSignal
            );
          }
          throw error;
        }
      }
    );
    if (held || candidate.expired) return;
    await delay(2000, undefined, { signal: job.signal }).catch((error) => {
      if (!job.signal?.aborted) throw error;
    });
  }
};

const cleanupBatches = async () => {
  for (const candidate of await findLostBatchItems()) {
    try {
      await holdBatchGuard({ browserId: candidate.browser_id }, async (database, signal) => {
        const [lost] = await findLostBatchItems(candidate.id, database);
        const item = lost && (await readOpenBatchItem(lost.id, database));
        if (item) await settleLostItem(database, item, 'timeout', signal);
      });
    } catch (error) {
      consola.error('Unable to check an unfinished batch item', error);
    }
  }
  await deleteOldBatches();
};

export { createBatch, getBatch, runBatchJob, cleanupBatches, probeTiming };
