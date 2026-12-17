// Minimal loopback-only synthetic WebSocket peer; never connects to a native RUN.
import http from "node:http";
import { createHash } from "node:crypto";
import type { Duplex } from "node:stream";
export async function rpcServer(
  handle: (value: any, send: (text: string) => void, drop: () => void) => void,
) {
  const sockets = new Set<Duplex>(),
    server = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
  server.on("upgrade", (req, socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    const accept = createHash("sha1")
      .update(
        String(req.headers["sec-websocket-key"]) +
          "258EAFA5-E914-47DA-95CA-C5AB0DC85B11",
      )
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " +
        accept +
        "\r\n\r\n",
    );
    const send = (text: string) => {
      const bytes = Buffer.from(text),
        header =
          bytes.length < 126
            ? Buffer.from([0x81, bytes.length])
            : Buffer.alloc(4);
      if (bytes.length >= 126) {
        header[0] = 0x81;
        header[1] = 126;
        header.writeUInt16BE(bytes.length, 2);
      }
      socket.write(Buffer.concat([header, bytes]));
    };
    let buffer: Buffer = Buffer.alloc(0);
    socket.on("data", (data) => {
      buffer = Buffer.concat([buffer, Buffer.from(data)]);
      while (buffer.length >= 2) {
        const opcode = buffer[0] & 15,
          masked = !!(buffer[1] & 128);
        let length = buffer[1] & 127,
          offset = 2;
        if (length === 127) {
          socket.destroy();
          return;
        }
        if (length === 126) {
          if (buffer.length < 4) return;
          length = buffer.readUInt16BE(2);
          offset = 4;
        }
        if (!masked) {
          socket.destroy();
          return;
        }
        if (buffer.length < offset + 4 + length) return;
        const mask = buffer.subarray(offset, offset + 4),
          payload = Buffer.from(
            buffer.subarray(offset + 4, offset + 4 + length),
          );
        for (let n = 0; n < payload.length; n++) payload[n] ^= mask[n % 4];
        buffer = buffer.subarray(offset + 4 + length);
        if (opcode === 8) {
          socket.end(Buffer.from([0x88, 0]));
          return;
        }
        if (opcode !== 1) {
          socket.destroy();
          return;
        }
        try {
          handle(JSON.parse(payload.toString()), send, () => socket.destroy());
        } catch {
          socket.destroy();
        }
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    url: `ws://127.0.0.1:${(server.address() as any).port}`,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
