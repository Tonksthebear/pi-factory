// RFC 6455 WebSocket frame codec, handshake header validators, and bounded-backpressure connection state.
import type { Socket } from "node:net";
import type { ThreadTranscriptUpdate } from "../host/types.js";

export const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
export const MAX_WS_PAYLOAD_BYTES = 1024 * 1024; // 1 MiB
export const DEFAULT_MAX_WS_BUFFERED_BYTES = 4 * 1024 * 1024; // 4 MiB

const UTF8_STRICT_DECODER = new TextDecoder("utf-8", { fatal: true });

export function parseHeaderTokens(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  const raw = Array.isArray(value) ? value.join(",") : value;
  return raw
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);
}

export function isValidWsKey(value: string | string[] | undefined): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  // RFC 6455 §4.2.1: base64-encoded value that, when decoded, is 16 bytes in length.
  if (!/^[A-Za-z0-9+/]{22}==$/.test(trimmed)) return false;
  const decoded = Buffer.from(trimmed, "base64");
  return decoded.length === 16 && decoded.toString("base64") === trimmed;
}

export function isValidCloseCode(code: number): boolean {
  // RFC 6455 §7.4.1 & IANA WebSocket Close Code Registry: 1000-1003, 1007-1014, 3000-4999.
  if (code >= 1000 && code <= 1003) return true;
  if (code >= 1007 && code <= 1014) return true;
  if (code >= 3000 && code <= 4999) return true;
  return false;
}

export function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

export interface WsThreadSubscription {
  readonly threadId: string;
  state: "pending" | "live" | "closed";
  unsubscribe: (() => void) | null;
  readonly buffer: ThreadTranscriptUpdate[];
}

export class WsClient {
  #buf: Buffer = Buffer.alloc(0);
  #fragments: Buffer[] | null = null;
  #fragmentBytes = 0;
  #closed = false;
  readonly #threadSubs = new Map<string, WsThreadSubscription>();

  constructor(
    readonly socket: Socket,
    private readonly maxBufferedBytes: number,
    private readonly onMessage: (client: WsClient, text: string) => void,
    private readonly onClose: (client: WsClient) => void,
  ) {
    socket.on("data", (chunk: Buffer) => this.#onData(chunk));
    socket.on("close", () => this.#handleClose());
    socket.on("error", () => this.#handleClose());
  }

  get closed(): boolean {
    return this.#closed || this.socket.destroyed || !this.socket.writable;
  }

  feed(head: Buffer): void {
    if (head.length > 0) this.#onData(head);
  }

  sendJson(payload: unknown): boolean {
    return this.sendText(JSON.stringify(payload));
  }

  sendText(text: string): boolean {
    return this.#writeFrame(0x1, Buffer.from(text, "utf8"));
  }

  sendPong(payload: Buffer): boolean {
    return this.#writeFrame(0x0a, payload);
  }

  #writeFrame(opcode: number, payload: Buffer): boolean {
    if (this.closed) return false;
    const frame = encodeWsFrame(opcode, payload);
    // Allow a single frame on an idle socket (e.g., a large initial transcript snapshot),
    // but abort stalled connections whose queued bytes exceed the backpressure cap.
    if (this.socket.writableLength > 0 && this.socket.writableLength + frame.length > this.maxBufferedBytes) {
      this.#abortSlowClient();
      return false;
    }
    try {
      this.socket.write(frame);
      return true;
    } catch {
      this.#handleClose();
      return false;
    }
  }

  #abortSlowClient(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearThreadSubs();
    this.socket.destroy();
    this.onClose(this);
  }

  close(code = 1000, reason = ""): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearThreadSubs();
    try {
      if (!this.socket.destroyed && this.socket.writable) {
        const reasonBuf = Buffer.from(reason, "utf8").subarray(0, 123);
        const body = Buffer.allocUnsafe(2 + reasonBuf.length);
        body.writeUInt16BE(code, 0);
        reasonBuf.copy(body, 2);
        this.socket.end(encodeWsFrame(0x8, body));
      }
    } catch {
      this.socket.destroy();
    }
    this.onClose(this);
  }

  setThreadSub(threadId: string, sub: WsThreadSubscription): void {
    const existing = this.#threadSubs.get(threadId);
    if (existing !== undefined) {
      this.closeSubInstance(existing);
    }
    this.#threadSubs.set(threadId, sub);
  }

  removeThreadSub(threadId: string): boolean {
    const existing = this.#threadSubs.get(threadId);
    if (existing === undefined) return false;
    this.closeSubInstance(existing);
    return true;
  }

  isCurrentSub(sub: WsThreadSubscription): boolean {
    return !this.closed && sub.state !== "closed" && this.#threadSubs.get(sub.threadId) === sub;
  }

  closeSubInstance(sub: WsThreadSubscription): void {
    if (sub.state === "closed") return;
    sub.state = "closed";
    sub.buffer.length = 0;
    if (this.#threadSubs.get(sub.threadId) === sub) {
      this.#threadSubs.delete(sub.threadId);
    }
    const unsub = sub.unsubscribe;
    sub.unsubscribe = null;
    unsub?.();
  }

  #clearThreadSubs(): void {
    for (const sub of [...this.#threadSubs.values()]) {
      this.closeSubInstance(sub);
    }
  }

  #handleClose(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearThreadSubs();
    this.onClose(this);
  }

  #decodeStrictUtf8(buf: Buffer): string | null {
    try {
      return UTF8_STRICT_DECODER.decode(buf);
    } catch {
      return null;
    }
  }

  #onData(chunk: Buffer): void {
    if (this.#closed) return;
    this.#buf = this.#buf.length === 0 ? chunk : Buffer.concat([this.#buf, chunk]);

    while (this.#buf.length >= 2 && !this.#closed) {
      const b0 = this.#buf[0]!;
      const b1 = this.#buf[1]!;
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      const len7 = b1 & 0x7f;

      if (rsv !== 0 || !masked) {
        this.close(1002, "Protocol error");
        return;
      }

      let offset = 2;
      let payloadLen = len7;
      if (len7 === 126) {
        if (this.#buf.length < 4) return;
        payloadLen = this.#buf.readUInt16BE(2);
        // RFC 6455 §5.2: minimal number of bytes MUST be used to encode the length.
        if (payloadLen < 126) {
          this.close(1002, "Non-minimal payload length");
          return;
        }
        offset = 4;
      } else if (len7 === 127) {
        if (this.#buf.length < 10) return;
        // RFC 6455 §5.2: the most significant bit of a 64-bit length MUST be 0.
        if ((this.#buf[2]! & 0x80) !== 0) {
          this.close(1002, "Invalid 64-bit payload length");
          return;
        }
        const bigLen = this.#buf.readBigUInt64BE(2);
        if (bigLen < 65536n) {
          this.close(1002, "Non-minimal payload length");
          return;
        }
        if (bigLen > BigInt(MAX_WS_PAYLOAD_BYTES)) {
          this.close(1009, "Message too big");
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_WS_PAYLOAD_BYTES) {
        this.close(1009, "Message too big");
        return;
      }

      if (opcode >= 0x8 && (!fin || payloadLen > 125)) {
        this.close(1002, "Invalid control frame");
        return;
      }

      const frameSize = offset + 4 + payloadLen;
      if (this.#buf.length < frameSize) return;

      const mask0 = this.#buf[offset]!;
      const mask1 = this.#buf[offset + 1]!;
      const mask2 = this.#buf[offset + 2]!;
      const mask3 = this.#buf[offset + 3]!;
      const mask = [mask0, mask1, mask2, mask3];
      const payload = Buffer.allocUnsafe(payloadLen);
      const dataStart = offset + 4;
      for (let i = 0; i < payloadLen; i += 1) {
        payload[i] = this.#buf[dataStart + i]! ^ mask[i & 3]!;
      }

      this.#buf = this.#buf.subarray(frameSize);

      if (opcode === 0x8) {
        // RFC 6455 §5.5.1 & §7.4: close body must be 0 bytes or >= 2 bytes with valid status code and UTF-8 reason.
        if (payload.length === 1) {
          this.close(1002, "Invalid close payload");
          return;
        }
        if (payload.length >= 2) {
          const closeCode = payload.readUInt16BE(0);
          if (!isValidCloseCode(closeCode)) {
            this.close(1002, "Invalid close code");
            return;
          }
          if (payload.length > 2 && this.#decodeStrictUtf8(payload.subarray(2)) === null) {
            this.close(1007, "Invalid UTF-8 in close reason");
            return;
          }
          this.close(closeCode);
          return;
        }
        this.close(1000);
        return;
      }
      if (opcode === 0x9) {
        this.sendPong(payload);
        continue;
      }
      if (opcode === 0x0a) {
        continue;
      }
      if (opcode === 0x1) {
        if (this.#fragments !== null) {
          this.close(1002, "Unexpected text frame during fragmentation");
          return;
        }
        if (fin) {
          const decoded = this.#decodeStrictUtf8(payload);
          if (decoded === null) {
            this.close(1007, "Invalid UTF-8 text payload");
            return;
          }
          this.onMessage(this, decoded);
        } else {
          this.#fragments = [payload];
          this.#fragmentBytes = payload.length;
        }
        continue;
      }
      if (opcode === 0x0) {
        if (this.#fragments === null) {
          this.close(1002, "Unexpected continuation frame");
          return;
        }
        this.#fragmentBytes += payload.length;
        if (this.#fragmentBytes > MAX_WS_PAYLOAD_BYTES) {
          this.close(1009, "Message too big");
          return;
        }
        this.#fragments.push(payload);
        if (fin) {
          const fullBuf = Buffer.concat(this.#fragments);
          this.#fragments = null;
          this.#fragmentBytes = 0;
          const decoded = this.#decodeStrictUtf8(fullBuf);
          if (decoded === null) {
            this.close(1007, "Invalid UTF-8 text payload");
            return;
          }
          this.onMessage(this, decoded);
        }
        continue;
      }

      this.close(1003, "Unsupported frame opcode");
      return;
    }
  }
}
