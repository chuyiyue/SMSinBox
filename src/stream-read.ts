// Shared capped response-body reader (security batch 3, audit A06).
//
// A response body must never be buffered in full before truncation: a hostile
// or broken third-party endpoint could otherwise exhaust Worker memory. This
// reader:
//   - checks the declared Content-Length first and cancels the body
//     immediately when it already exceeds the cap;
//   - otherwise counts ACTUAL bytes read from the stream and cancels the
//     reader the moment the cap is exceeded, keeping only the first maxBytes;
//   - reports whether truncation happened, so callers keep their existing
//     truncation semantics (notify JSON 4_000, HeroSMS 16 KiB) without ever
//     holding more than maxBytes of body in memory.
export interface CappedBody {
  text: string;
  truncated: boolean;
  bytesRead: number;
}

export async function readBodyCapped(response: Response, maxBytes: number, signal?: AbortSignal): Promise<CappedBody> {
  const body = response.body;
  if (!body) return { text: "", truncated: false, bytesRead: 0 };

  const declaredRaw = response.headers.get("content-length");
  const declared = declaredRaw === null ? null : Number(declaredRaw);
  if (declared !== null && Number.isFinite(declared) && declared > maxBytes) {
    // The declared size alone exceeds the cap: never read a byte.
    await body.cancel().catch(() => undefined);
    return { text: "", truncated: true, bytesRead: 0 };
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  let truncated = false;
  try {
    for (;;) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => undefined);
        truncated = true;
        break;
      }
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (error) {
        if (signal?.aborted) {
          truncated = true;
          break;
        }
        throw error;
      }
      if (chunk.done) break;
      const value = chunk.value;
      received += value.byteLength;
      if (received > maxBytes) {
        // Keep only the bytes that fit inside the cap, then stop reading.
        const room = maxBytes - (received - value.byteLength);
        if (room > 0) chunks.push(value.subarray(0, room));
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  let text: string;
  if (chunks.length === 0) {
    text = "";
  } else if (chunks.length === 1) {
    text = new TextDecoder().decode(chunks[0]);
  } else {
    const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    text = new TextDecoder().decode(merged);
  }
  return { text, truncated, bytesRead: received };
}

/** Cancel a response body we never intend to parse (fire-and-forget drain). */
export async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The body may already be consumed or errored; nothing to do.
  }
}
