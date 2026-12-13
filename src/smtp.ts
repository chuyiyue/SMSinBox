import { bytesToBase64 } from "./auth";

export class SmtpError extends Error {
  constructor(message: string, readonly code: number | null = null) {
    super(message);
  }
}

export interface LineSocket {
  readLine(): Promise<string>;
  write(data: string): Promise<void>;
  close(): Promise<void>;
}

export interface SmtpMessage {
  username: string;
  password: string;
  from: string;
  to: string;
  subject: string;
  text: string;
}

// B07: bounds for reading server replies so a faulty or hostile SMTP server
// cannot grow memory without limit: a single line, the whole (possibly
// multi-line) reply, and the reply line count are all capped.
export const SMTP_MAX_LINE_BYTES = 2_048;
export const SMTP_MAX_REPLY_BYTES = 16 * 1024;
export const SMTP_MAX_REPLY_LINES = 64;

export async function sendSmtp(socket: LineSocket, message: SmtpMessage): Promise<void> {
  try {
    await sendSmtpExchange(socket, message);
  } catch (error) {
    // B07: a failed exchange actively closes the connection instead of
    // leaving it half-open for the caller to clean up.
    await socket.close().catch(() => undefined);
    throw error;
  }
  await socket.close().catch(() => undefined);
}

async function sendSmtpExchange(socket: LineSocket, message: SmtpMessage): Promise<void> {
  await expectReply(socket, [220]);
  await command(socket, "EHLO smsinbox", [250]);
  await command(socket, "AUTH LOGIN", [334]);
  await command(socket, base64(message.username), [334]);
  await command(socket, base64(message.password), [235]);
  await command(socket, `MAIL FROM:<${message.from}>`, [250]);
  await command(socket, `RCPT TO:<${message.to}>`, [250]);
  await command(socket, "DATA", [354]);
  await socket.write(`${dotStuff(renderData(message))}\r\n.\r\n`);
  await expectReply(socket, [250]);
  // The server accepted DATA. Cleanup failures cannot undo that acceptance.
  await command(socket, "QUIT", [221]).catch(() => undefined);
}

export function createLineSocket(
  readable: ReadableStream<Uint8Array>,
  writable: WritableStream<Uint8Array>,
): LineSocket {
  const reader = readable.getReader();
  const writer = writable.getWriter();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  // B07: track buffered bytes so a server that never sends a newline cannot
  // make the buffer grow past SMTP_MAX_LINE_BYTES.
  let bufferBytes = 0;
  return {
    async readLine() {
      for (;;) {
        const index = buffer.indexOf("\n");
        if (index !== -1) {
          const consumed = buffer.slice(0, index + 1);
          const line = buffer.slice(0, index).replace(/\r$/, "");
          buffer = buffer.slice(index + 1);
          bufferBytes = Math.max(0, bufferBytes - encoder.encode(consumed).byteLength);
          return line;
        }
        if (bufferBytes > SMTP_MAX_LINE_BYTES) throw new Error("SMTP 响应行过长");
        const { done, value } = await reader.read();
        if (done) throw new Error("SMTP 连接已关闭");
        if (value) {
          buffer += decoder.decode(value, { stream: true });
          bufferBytes += value.byteLength;
        }
      }
    },
    async write(data: string) {
      await writer.write(new TextEncoder().encode(data));
    },
    async close() {
      await writer.close().catch(() => undefined);
      await reader.cancel().catch(() => undefined);
    },
  };
}

export async function openSmtpSocket(host: string, port: number, signal?: AbortSignal): Promise<LineSocket> {
  const { connect } = await import("cloudflare:sockets");
  signal?.throwIfAborted();
  const socket = connect(
    { hostname: host, port },
    { secureTransport: "on", allowHalfOpen: false },
  );
  const abort = () => { void socket.close().catch(() => undefined); };
  signal?.addEventListener("abort", abort, { once: true });
  const lines = createLineSocket(socket.readable, socket.writable);
  return {
    async readLine() {
      try {
        signal?.throwIfAborted();
        return await lines.readLine();
      } catch {
        throw new SmtpError("SMTP 连接已关闭");
      }
    },
    async write(data) {
      try {
        signal?.throwIfAborted();
        await lines.write(data);
      } catch {
        throw new SmtpError("SMTP 连接已关闭");
      }
    },
    async close() {
      try {
        await socket.close();
      } finally {
        signal?.removeEventListener("abort", abort);
      }
    },
  };
}

export function renderData(message: SmtpMessage): string {
  const subject = `=?UTF-8?B?${base64(message.subject)}?=`;
  return [
    `From: ${message.from}`,
    `To: ${message.to}`,
    `Subject: ${subject}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: 8bit",
    "",
    message.text.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n"),
  ].join("\r\n");
}

export function dotStuff(body: string): string {
  const normalized = body.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n/g, "\r\n");
  return normalized
    .split("\r\n")
    .map((line) => (line.startsWith(".") ? `.${line}` : line))
    .join("\r\n");
}

async function command(socket: LineSocket, line: string, expected: number[]): Promise<void> {
  await socket.write(`${line}\r\n`);
  await expectReply(socket, expected);
}

async function expectReply(socket: LineSocket, expected: number[]): Promise<void> {
  const reply = await readReply(socket);
  if (!expected.includes(reply.code)) {
    throw new SmtpError(`SMTP 返回 ${reply.code}`, reply.code);
  }
}

async function readReply(socket: LineSocket): Promise<{ code: number }> {
  // B07: cap the total bytes and line count of a multi-line reply, not just
  // the per-line length enforced by readLine.
  let totalBytes = 0;
  let lines = 0;
  let line = await socket.readLine();
  const code = smtpCode(line);
  totalBytes += line.length + 2;
  lines += 1;
  while (line.length >= 4 && line[3] === "-") {
    if (lines >= SMTP_MAX_REPLY_LINES || totalBytes >= SMTP_MAX_REPLY_BYTES) {
      throw new SmtpError("SMTP 响应过大");
    }
    line = await socket.readLine();
    if (smtpCode(line) !== code) throw new Error("SMTP 响应无效");
    totalBytes += line.length + 2;
    lines += 1;
  }
  if (totalBytes > SMTP_MAX_REPLY_BYTES) throw new SmtpError("SMTP 响应过大");
  return { code };
}

function smtpCode(line: string): number {
  if (!/^\d{3}([ -]|$)/.test(line)) throw new Error("SMTP 响应无效");
  return Number(line.slice(0, 3));
}

function base64(value: string): string {
  return bytesToBase64(new TextEncoder().encode(value));
}
