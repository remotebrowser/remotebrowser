import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cdpLogAttributes, createCdpLogForwarder, parseCdpLog, parseCdpLogLine } from './cdp.js';

const TAB = '59A16104BA948F25216FA9A2A38B4945';

test('parseCdpLogLine reads the event, the time, and each key', () => {
  assert.deepEqual(
    parseCdpLogLine(`{"event":"navigation","time":"${TIME}","tab":"${TAB}","status":200,"url":"https://example.com/"}`),
    { event: 'navigation', time: TIME, tab: TAB, status: 200, url: 'https://example.com/' }
  );
});

test('parseCdpLogLine reads an event with no other keys', () => {
  assert.deepEqual(parseCdpLogLine(`{"event":"connected","time":"${TIME}"}`), { event: 'connected', time: TIME });
});

test('parseCdpLogLine reads the escapes in a string', () => {
  const line = String.raw`{"event":"url-changed","time":"${TIME}","tab":"${TAB}","url":"https://a/?q=\"x\"\u00e9 é"}`;
  assert.equal(parseCdpLogLine(line)?.url, 'https://a/?q="x"é é');
});

test('parseCdpLogLine reads the list of cut strings', () => {
  const line = `{"event":"redirect","time":"${TIME}","tab":"${TAB}","status":301,"from":"a","to":"b","truncated":["from","to"]}`;
  assert.deepEqual(parseCdpLogLine(line)?.truncated, ['from', 'to']);
});

test('parseCdpLogLine refuses what is not an event', () => {
  for (const line of [
    '',
    'navigation',
    'null',
    '42',
    '["navigation"]',
    `{"event":"navigation"}`,
    `{"time":"${TIME}"}`,
    `{"event":"Navigation","time":"${TIME}"}`,
    `{"event":"navigation","time":1}`,
    `{"event":"navigation","time":"${TIME}","tab":"${TAB}"`,
    String.raw`{"event":"navigation","time":"${TIME}","url":"\x"}`
  ]) {
    assert.equal(parseCdpLogLine(line), null, line);
  }
});

test('parseCdpLog skips a last line with no newline, and lines that are not events', () => {
  const text = [
    `{"event":"connected","time":"${TIME}"}`,
    'junk',
    `{"event":"tab-closed","time":"${TIME}","tab":"${TAB}"}`,
    '{"event":"tab-op'
  ].join('\n');
  assert.deepEqual(parseCdpLog(text), [
    { event: 'connected', time: TIME },
    { event: 'tab-closed', time: TIME, tab: TAB }
  ]);
  assert.deepEqual(parseCdpLog(''), []);
});

const ID = 'Qabc12345';
const TIME = '2026-11-05T23:13:37.394Z';
const line = (fields) => `${JSON.stringify({ time: TIME, ...fields })}\n`;

const setup = async (t) => {
  const machinesDir = await mkdtemp(path.join(tmpdir(), 'cdp-log-forward-'));
  t.after(() => rm(machinesDir, { recursive: true, force: true }));
  const dir = path.join(machinesDir, ID);
  await mkdir(dir);
  const logFile = path.join(dir, 'cdp.log');
  /** @type {{level: string, message: string, attributes: Record<string, unknown>}[]} */
  const sent = [];
  const log = {
    info: (message, attributes) => sent.push({ level: 'info', message, attributes }),
    warn: (message, attributes) => sent.push({ level: 'warn', message, attributes })
  };
  const forwarder = createCdpLogForwarder({ machinesDir, log });
  return { machinesDir, dir, logFile, sent, forwarder };
};

test('cdpLogAttributes prefixes each key, and keeps its value as is', () => {
  const event = { event: 'redirect', time: TIME, tab: 'T1', status: 301, from: 'https://a/?q=1', to: 'https://b/#f' };
  assert.deepEqual(cdpLogAttributes(ID, event), {
    'event.domain': 'cdp',
    'rb.browser_id': ID,
    'rb.cdp_event': 'redirect',
    'rb.cdp_time': TIME,
    'rb.cdp_tab': 'T1',
    'rb.cdp_status': 301,
    'rb.cdp_from': 'https://a/?q=1',
    'rb.cdp_to': 'https://b/#f'
  });
});

test('forward sends each complete line once, and keeps a partial one for later', async (t) => {
  const { dir, logFile, sent, forwarder } = await setup(t);
  await writeFile(logFile, line({ event: 'connected' }) + line({ event: 'tab-opened', tab: 'T1', url: 'about:blank' }));
  await appendFile(logFile, '{"event":"navig');
  await forwarder.forward(ID);
  assert.deepEqual(
    sent.map((s) => [s.message, s.attributes['rb.cdp_event']]),
    [
      ['BROWSER activity', 'connected'],
      ['BROWSER activity', 'tab-opened']
    ]
  );
  await forwarder.forward(ID);
  assert.equal(sent.length, 2);
  await appendFile(logFile, `ation","time":"${TIME}","tab":"T1","status":200,"url":"https://example.com/"}\n`);
  await forwarder.forward(ID);
  assert.equal(sent.length, 3);
  assert.equal(sent[2].attributes['rb.cdp_status'], 200);
  assert.equal(Number(await readFile(path.join(dir, 'cdp.log.offset'), 'utf8')), (await readFile(logFile)).length);
});

test('forward goes on from the saved offset, as after an app restart', async (t) => {
  const { machinesDir, logFile, sent, forwarder } = await setup(t);
  await writeFile(logFile, line({ event: 'connected' }));
  await forwarder.forward(ID);
  await appendFile(logFile, line({ event: 'disconnected' }));
  const restarted = createCdpLogForwarder({
    machinesDir,
    log: { info: (message, attributes) => sent.push({ level: 'info', message, attributes }), warn: () => {} }
  });
  await restarted.forward(ID);
  assert.deepEqual(
    sent.map((s) => s.attributes['rb.cdp_event']),
    ['connected', 'disconnected']
  );
});

test('forward logs crashes and failed navigations as warnings, and skips lines that are not events', async (t) => {
  const { logFile, sent, forwarder } = await setup(t);
  await writeFile(
    logFile,
    line({ event: 'tab-crashed', tab: 'T1', status: 'crashed', code: 132 }) +
      'junk\n' +
      line({ event: 'navigation-failed', tab: 'T1', frame: 'main', error: 'net::ERR_FAILED', url: 'x' })
  );
  await forwarder.forward(ID);
  assert.deepEqual(
    sent.map((s) => s.level),
    ['warn', 'warn']
  );
});

test('forward starts again from the top of a file shorter than the offset', async (t) => {
  const { dir, logFile, sent, forwarder } = await setup(t);
  await writeFile(path.join(dir, 'cdp.log.offset'), '99999');
  await writeFile(logFile, line({ event: 'connected' }));
  await forwarder.forward(ID);
  assert.equal(sent.length, 1);
});

test('concurrent forwards send each line once', async (t) => {
  const { logFile, sent, forwarder } = await setup(t);
  await writeFile(logFile, line({ event: 'connected' }) + line({ event: 'disconnected' }));
  await Promise.all([forwarder.forward(ID), forwarder.forward(ID), forwarder.forwardAll()]);
  assert.equal(sent.length, 2);
});

test('stop sends what is left', async (t) => {
  const { logFile, sent, forwarder } = await setup(t);
  forwarder.start();
  await writeFile(logFile, line({ event: 'connected' }));
  await forwarder.stop();
  assert.equal(sent.length, 1);
});

test('forwardAll ignores dirs that are not browsers, and a missing machines dir', async (t) => {
  const { machinesDir, sent } = await setup(t);
  await mkdir(path.join(machinesDir, 'lost+found'));
  await writeFile(path.join(machinesDir, 'lost+found', 'cdp.log'), line({ event: 'connected' }));
  const log = { info: () => sent.push(null), warn: () => sent.push(null) };
  await createCdpLogForwarder({ machinesDir, log }).forwardAll();
  await createCdpLogForwarder({ machinesDir: path.join(machinesDir, 'none'), log }).forwardAll();
  assert.equal(sent.length, 0);
});

test('onEvent gets each event, and net-usage stays out of the log', async (t) => {
  const { logFile, sent, forwarder } = await setup(t);
  /** @type {unknown[]} */
  const handled = [];
  forwarder.start({ onEvent: async (browserId, event) => handled.push([browserId, event.event, event.rx]) });
  await writeFile(logFile, line({ event: 'connected' }) + line({ event: 'net-usage', rx: 10, tx: 2 }));
  await forwarder.stop();
  assert.deepEqual(
    sent.map((s) => s.attributes['rb.cdp_event']),
    ['connected']
  );
  assert.deepEqual(handled, [
    [ID, 'connected', undefined],
    [ID, 'net-usage', 10]
  ]);
});

test('a failing onEvent is logged, and the next lines still go', async (t) => {
  const { logFile, sent, forwarder } = await setup(t);
  forwarder.start({
    onEvent: (_, event) => {
      if (event.event === 'net-usage') throw new Error('database down');
    }
  });
  await writeFile(logFile, line({ event: 'net-usage', rx: 1, tx: 1 }) + line({ event: 'connected' }));
  await forwarder.stop();
  assert.deepEqual(
    sent.map((s) => [s.message, s.attributes['error.type'] ?? s.attributes['rb.cdp_event']]),
    [
      ['BROWSER unable to handle a cdp.log event', 'database down'],
      ['BROWSER activity', 'connected']
    ]
  );
});
