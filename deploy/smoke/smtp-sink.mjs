// 假邮件服务器，只用于本机冒烟（deploy/smoke/compose.yaml）。
//
// SMTP 端口接收本机演练邮件（不加密、不认证）。内存中最多保留 200 封的摘要，
// 保留的摘要对应最近 10 MiB 的邮件，单封超限邮件仅保留信封与头部信息。
// GET /messages 提供信封地址、主题和汇总正文的各节场次，供 smoke.mjs 核对。
//
//   node smtp-sink.mjs        SINK_SMTP_PORT（默认 2525）、SINK_HTTP_PORT（默认 8025）
//
// 只依赖 Node 自带的模块，可以直接在应用镜像里运行。
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';

const SMTP_PORT = Number(process.env.SINK_SMTP_PORT ?? 2525);
const HTTP_PORT = Number(process.env.SINK_HTTP_PORT ?? 8025);
const KEEP = 200;
const MAX_BYTES = 10 * 1024 * 1024;

const messages = [];
let storedBytes = 0;

/** RFC 2047 encoded words, as nodemailer writes non-ASCII subjects. */
function decodeWords(value) {
  return value
    .replace(/\?=\s+=\?/g, '?==?')
    .replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_, _charset, enc, data) =>
      enc.toUpperCase() === 'B'
        ? Buffer.from(data, 'base64').toString('utf8')
        : Buffer.from(
            data
              .replace(/_/g, ' ')
              .replace(/=([0-9A-Fa-f]{2})/g, (_m, h) => String.fromCharCode(parseInt(h, 16))),
            'latin1',
          ).toString('utf8'),
    );
}

function header(raw, name) {
  const end = raw.indexOf('\r\n\r\n');
  const head = (end < 0 ? raw : raw.slice(0, end)).replace(/\r\n[ \t]+/g, ' ');
  for (const line of head.split('\r\n')) {
    const colon = line.indexOf(':');
    if (colon > 0 && line.slice(0, colon).trim().toLowerCase() === name) {
      return line.slice(colon + 1).trim();
    }
  }
  return '';
}

const address = (arg) => /<([^>]*)>/.exec(arg)?.[1] ?? arg.trim();

/** Extract the plain-text alternative from the multipart messages nodemailer sends here. */
function digestSections(raw) {
  const boundary = /boundary="([^"]+)"/i.exec(header(raw, 'content-type'))?.[1];
  const parts = boundary ? raw.split(`\r\n--${boundary}`) : [raw];
  const part = parts.find((p) => /^text\/plain\b/i.test(header(p, 'content-type')));
  if (!part) return [];
  let body = part.slice(part.indexOf('\r\n\r\n') + 4);
  const encoding = header(part, 'content-transfer-encoding').toLowerCase();
  if (encoding === 'base64') body = Buffer.from(body, 'base64').toString('utf8');
  else if (encoding === 'quoted-printable') {
    const bytes = body
      .replace(/=\r\n/g, '')
      .replace(/=([0-9a-f]{2})/gi, (_match, hex) => String.fromCharCode(parseInt(hex, 16)));
    body = Buffer.from(bytes, 'latin1').toString('utf8');
  }
  const sections = [];
  for (const line of body.split(/\r?\n/)) {
    if (line.startsWith('■ ')) sections.push({ title: line.slice(2), sessions: [] });
    else if (line.startsWith('  · ')) sections.at(-1)?.sessions.push(line.slice(4));
  }
  return sections;
}

createTcpServer((socket) => {
  let buffer = Buffer.alloc(0);
  let mode = 'command';
  let from = '';
  let to = [];
  let data = [];
  let size = 0;
  const reply = (line) => socket.write(`${line}\r\n`);
  const reset = () => {
    from = '';
    to = [];
    data = [];
    size = 0;
  };

  function finish() {
    const raw = Buffer.concat(data).toString('utf8');
    messages.push({
      from,
      to,
      subject: decodeWords(header(raw, 'subject')),
      messageId: header(raw, 'message-id'),
      sections: size <= MAX_BYTES ? digestSections(raw) : [],
      size,
      receivedAt: new Date().toISOString(),
    });
    storedBytes += size;
    while (messages.length > KEEP || (messages.length > 1 && storedBytes > MAX_BYTES)) {
      storedBytes -= messages.shift().size;
    }
    console.log(`received ${size} bytes for ${to.join(', ')}`);
    reset();
    reply('250 2.0.0 OK');
  }

  function line(text) {
    if (mode === 'data') {
      if (text === '.') {
        mode = 'command';
        return finish();
      }
      const body = text.startsWith('..') ? text.slice(1) : text;
      size += body.length + 2;
      if (size <= MAX_BYTES) data.push(Buffer.from(`${body}\r\n`, 'latin1'));
      return;
    }
    const verb = text.slice(0, 4).toUpperCase();
    const arg = text.slice(text.indexOf(':') + 1);
    switch (verb) {
      case 'EHLO':
        return reply('250-mail-sink\r\n250-PIPELINING\r\n250-8BITMIME\r\n250 SMTPUTF8');
      case 'HELO':
        return reply('250 mail-sink');
      case 'MAIL':
        reset();
        from = address(arg);
        return reply('250 2.1.0 OK');
      case 'RCPT':
        to.push(address(arg));
        return reply('250 2.1.5 OK');
      case 'DATA':
        if (to.length === 0) return reply('554 5.5.1 No recipients');
        mode = 'data';
        return reply('354 End data with <CR><LF>.<CR><LF>');
      case 'RSET':
        reset();
        return reply('250 2.0.0 OK');
      case 'NOOP':
        return reply('250 2.0.0 OK');
      case 'QUIT':
        reply('221 2.0.0 Bye');
        return socket.end();
      default:
        return reply('502 5.5.2 Command not implemented');
    }
  }

  reply('220 mail-sink ESMTP');
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    let at;
    while ((at = buffer.indexOf('\r\n')) >= 0) {
      // Lines are handled byte for byte; the message is decoded as UTF-8 once it is complete.
      line(buffer.subarray(0, at).toString('latin1'));
      buffer = buffer.subarray(at + 2);
    }
  });
  socket.on('error', () => socket.destroy());
}).listen(SMTP_PORT, '0.0.0.0', () => console.log(`SMTP on :${SMTP_PORT}`));

createHttpServer((req, res) => {
  if (req.method === 'GET' && req.url === '/messages') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify(messages));
  }
  if (req.method === 'GET' && req.url === '/healthz') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('ok');
  }
  res.writeHead(404).end();
}).listen(HTTP_PORT, '0.0.0.0', () => console.log(`HTTP on :${HTTP_PORT}`));

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));
