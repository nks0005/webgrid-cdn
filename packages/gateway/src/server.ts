import { createServer, type Server } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { Gateway, type PeerSocket } from "./gateway.js";
import type { Policy } from "./scheduler.js";

export interface RunningGateway {
  port: number;
  gateway: Gateway;
  close(): Promise<void>;
}

function asPeer(socket: WebSocket): PeerSocket {
  return {
    send(data: string) {
      if (socket.readyState === socket.OPEN) socket.send(data);
    },
    close() {
      socket.close();
    },
  };
}

export function startGateway(options: {
  port?: number;
  host?: string;
  gateway?: Gateway;
  policy?: Policy;
  seed?: number;
  journalPath?: string;
} = {}): Promise<RunningGateway> {
  const gateway =
    options.gateway ?? new Gateway({
      policy: options.policy,
      seed: options.seed,
      journalPath: options.journalPath,
    });
  const host = options.host ?? "127.0.0.1";
  const server: Server = createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...gateway.snapshot() }));
      return;
    }
    if (req.url === "/records") {
      res.writeHead(200, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify(gateway.journal.list(500)));
      return;
    }
    if (req.url === "/events") {
      res.writeHead(200, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify(gateway.events.list()));
      return;
    }
    if (req.url === "/state") {
      res.writeHead(200, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify(gateway.inspect()));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ server });
  const peers = new Map<WebSocket, PeerSocket>();

  wss.on("connection", (socket) => {
    const peer = asPeer(socket);
    peers.set(socket, peer);
    gateway.connect(peer);
    socket.on("message", (data) => {
      gateway.handle(peer, data.toString());
    });
    socket.on("close", () => {
      gateway.disconnect(peer);
      peers.delete(socket);
    });
  });

  const timer = setInterval(() => gateway.sweep(), 1_000);

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 8787, host, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({
        port,
        gateway,
        async close() {
          clearInterval(timer);
          for (const socket of wss.clients) socket.close();
          await Promise.all([
            new Promise<void>((done) => wss.close(() => done())),
            new Promise<void>((done, fail) => server.close((error) => error ? fail(error) : done())),
          ]);
          if (!options.gateway) gateway.journal.close();
        },
      });
    });
  });
}
