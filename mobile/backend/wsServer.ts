/**
 * Minimal zero-dependency RFC 6455 WebSocket server for Node.js `http.Server` upgrade.
 */

import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_FRAME_BYTES = 1024 * 1024

export class WsConnection {
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0)
  private closed = false
  private fragmentOpcode: number | null = null
  private fragmentChunks: Buffer<ArrayBufferLike>[] = []
  private readonly messageListeners = new Set<(text: string) => void>()
  private readonly closeListeners = new Set<() => void>()

  constructor(private readonly socket: Duplex, initialHead: Buffer) {
    if (initialHead.length > 0) this.onData(initialHead)
    socket.on('data', chunk => this.onData(chunk))
    socket.on('close', () => this.handleClose())
    socket.on('error', () => this.handleClose())
  }

  onMessage(listener: (text: string) => void): () => void {
    this.messageListeners.add(listener)
    return () => { this.messageListeners.delete(listener) }
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener)
    return () => { this.closeListeners.delete(listener) }
  }

  sendJson(payload: unknown): boolean {
    return this.sendText(JSON.stringify(payload))
  }

  sendText(text: string): boolean {
    if (this.closed || this.socket.destroyed) return false
    return this.writeFrame(0x1, Buffer.from(text, 'utf8'))
  }

  close(code = 1000): void {
    if (this.closed) return
    const body = Buffer.alloc(2)
    body.writeUInt16BE(code, 0)
    this.writeFrame(0x8, body)
    this.handleClose()
    try { this.socket.end() } catch { /* ignore */ }
  }

  private writeFrame(opcode: number, payload: Buffer): boolean {
    const len = payload.length
    let header: Buffer
    if (len < 126) {
      header = Buffer.alloc(2)
      header[0] = 0x80 | opcode
      header[1] = len
    } else if (len <= 0xffff) {
      header = Buffer.alloc(4)
      header[0] = 0x80 | opcode
      header[1] = 126
      header.writeUInt16BE(len, 2)
    } else {
      header = Buffer.alloc(10)
      header[0] = 0x80 | opcode
      header[1] = 127
      header.writeBigUInt64BE(BigInt(len), 2)
    }
    try {
      this.socket.write(Buffer.concat([header, payload]))
      return true
    } catch {
      this.handleClose()
      return false
    }
  }

  private handleClose(): void {
    if (this.closed) return
    this.closed = true
    this.fragmentChunks = []
    this.buffer = Buffer.alloc(0)
    for (const listener of [...this.closeListeners]) {
      try { listener() } catch { /* ignore */ }
    }
    this.messageListeners.clear()
    this.closeListeners.clear()
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0]!
      const b1 = this.buffer[1]!
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let payloadLen = b1 & 0x7f
      let offset = 2
      if (payloadLen === 126) {
        if (this.buffer.length < 4) return
        payloadLen = this.buffer.readUInt16BE(2)
        offset = 4
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return
        const bigLen = this.buffer.readBigUInt64BE(2)
        if (bigLen > BigInt(MAX_FRAME_BYTES)) { this.close(1009); return }
        payloadLen = Number(bigLen)
        offset = 10
      }
      if (payloadLen > MAX_FRAME_BYTES) { this.close(1009); return }
      const maskOffset = offset
      if (masked) offset += 4
      if (this.buffer.length < offset + payloadLen) return

      const payload = Buffer.from(this.buffer.subarray(offset, offset + payloadLen))
      if (masked) {
        const mask = this.buffer.subarray(maskOffset, maskOffset + 4)
        for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i % 4]!
      }
      this.buffer = this.buffer.subarray(offset + payloadLen)

      if (opcode === 0x8) { this.close(1000); return }
      if (opcode === 0x9) { this.writeFrame(0xA, payload); continue }
      if (opcode === 0xA) continue

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          if (opcode === 0x1) this.emitText(payload.toString('utf8'))
        } else {
          this.fragmentOpcode = opcode
          this.fragmentChunks = [payload]
        }
      } else if (opcode === 0x0 && this.fragmentOpcode !== null) {
        this.fragmentChunks.push(payload)
        const total = this.fragmentChunks.reduce((sum, part) => sum + part.length, 0)
        if (total > MAX_FRAME_BYTES) { this.close(1009); return }
        if (fin) {
          const full = Buffer.concat(this.fragmentChunks)
          const orig = this.fragmentOpcode
          this.fragmentOpcode = null
          this.fragmentChunks = []
          if (orig === 0x1) this.emitText(full.toString('utf8'))
        }
      }
    }
  }

  private emitText(text: string): void {
    for (const listener of [...this.messageListeners]) {
      try { listener(text) } catch { /* ignore */ }
    }
  }
}

export function upgradeWebSocket(req: IncomingMessage, socket: Duplex, head: Buffer): WsConnection | null {
  const key = req.headers['sec-websocket-key']
  const upgrade = req.headers.upgrade
  if (typeof key !== 'string' || !upgrade || upgrade.toLowerCase() !== 'websocket') {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n')
    socket.destroy()
    return null
  }
  const accept = createHash('sha1').update(`${key.trim()}${WS_MAGIC}`).digest('base64')
  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '\r\n',
  ].join('\r\n'))
  return new WsConnection(socket, head)
}
