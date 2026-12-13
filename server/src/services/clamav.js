// Minimal clamd client using the INSTREAM protocol over TCP. No npm package
// needed, and it's simple enough to read:
//   1. send "zINSTREAM\0"
//   2. send the file as chunks: [4-byte big-endian length][bytes] ...
//   3. send a zero-length chunk to say "done"
//   4. clamd replies "stream: OK" or "stream: <VirusName> FOUND"
// We STREAM the object from storage to clamd, so a 2 GB video never sits in RAM.
import net from 'node:net';
import { config } from '../config/index.js';

const { host, port } = config.clamav;

function connect(timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error(`clamd timed out after ${timeoutMs}ms`)));
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

function readReply(socket) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    socket.on('data', (c) => chunks.push(c));
    socket.once('end', () => resolve(Buffer.concat(chunks).toString('utf8').replace(/\0/g, '').trim()));
    socket.once('error', reject);
  });
}

export async function pingClamav() {
  const socket = await connect(2000);
  const reply = readReply(socket);
  socket.end('zPING\0');
  const text = await reply;
  if (text !== 'PONG') throw new Error(`unexpected reply: ${text}`);
  return { reply: text };
}

// Scans a readable stream (e.g. the body of an S3 GetObject).
// Returns { clean: true } or { clean: false, virus: 'Eicar-Signature' }.
export async function scanStream(readable, { timeoutMs = 10 * 60_000 } = {}) {
  const socket = await connect(timeoutMs);
  const reply = readReply(socket);
  socket.write('zINSTREAM\0');

  const write = (buf) => new Promise((resolve, reject) => {
    socket.write(buf, (err) => (err ? reject(err) : resolve()));
  });

  try {
    for await (const chunk of readable) {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(chunk.length);
      await write(len);
      await write(chunk); // awaiting = backpressure: we read only as fast as clamd scans
    }
    socket.end(Buffer.alloc(4)); // zero-length chunk = end of stream
  } catch (err) {
    socket.destroy();
    throw err;
  }

  const text = await reply; // e.g. "stream: OK"
  if (/: OK$/.test(text)) return { clean: true };
  const found = text.match(/: (.+) FOUND$/);
  if (found) return { clean: false, virus: found[1] };
  throw new Error(`clamd error: ${text}`); // e.g. size limit exceeded -> job retries / fails
}
