import { open } from 'node:fs/promises';
import path from 'node:path';
import { delay } from './host.js';

/**
 * Writes `content` into a guest file through the guest agent. The agent may
 * not answer yet right after the VM starts, so this retries, and throws the
 * last error.
 * @param {{dir: string, file: string, content: Buffer, connectQmp: Function, attempts?: number, signal?: AbortSignal}} params
 */
const writeGuestFile = async ({ dir, file, content, connectQmp, attempts = 20, signal }) => {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    signal?.throwIfAborted();
    try {
      const agent = await connectQmp(path.join(dir, 'qga.sock'), { agent: true, timeoutMs: 3000 });
      try {
        const handle = await agent.execute('guest-file-open', { path: file, mode: 'w' });
        try {
          const { count } = await agent.execute('guest-file-write', {
            handle,
            'buf-b64': content.toString('base64')
          });
          if (count !== content.length) {
            throw new Error(`wrote ${count} of ${content.length} bytes`);
          }
        } finally {
          await agent.execute('guest-file-close', { handle });
        }
        return;
      } finally {
        agent.close();
      }
    } catch (error) {
      lastError = error;
      if (attempt < attempts - 1) {
        await delay(500);
      }
    }
  }
  throw lastError;
};

// The agent reads each command as a whole into memory.
const CHUNK_BYTES = 1024 * 1024;
const CHUNK_TIMEOUT_MS = 30000;

/**
 * Copies a host file of any size into the guest.
 * @param {{dir: string, source: string, file: string, connectQmp: Function, signal: AbortSignal}} params
 */
const sendGuestFile = async ({ dir, source, file, connectQmp, signal }) => {
  const input = await open(source);
  try {
    const agent = await connectQmp(path.join(dir, 'qga.sock'), { agent: true, timeoutMs: CHUNK_TIMEOUT_MS });
    try {
      const handle = await agent.execute('guest-file-open', { path: file, mode: 'w' });
      for await (const chunk of input.createReadStream({ highWaterMark: CHUNK_BYTES, autoClose: false })) {
        signal.throwIfAborted();
        const { count } = await agent.execute('guest-file-write', { handle, 'buf-b64': chunk.toString('base64') });
        if (count !== chunk.length) {
          throw new Error(`wrote ${count} of ${chunk.length} bytes`);
        }
      }
      await agent.execute('guest-file-close', { handle });
    } finally {
      agent.close();
    }
  } finally {
    await input.close();
  }
};

export { sendGuestFile, writeGuestFile };
