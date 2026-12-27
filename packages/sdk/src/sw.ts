/// <reference lib="webworker" />
import { CDN_RESERVE_MS, type Manifest, type ManifestObject, type PeerPath } from "@webgrid/protocol";
import { matchesManifest } from "./hash.js";

declare const self: ServiceWorkerGlobalScope;

const PAGE_TIMEOUT_MS = 20_000;
const SHARE_DIR = new URL(self.location.href).searchParams.get("share") ?? "/share/";
const MANIFEST_URL = `${SHARE_DIR}manifest.json`;

let manifestPromise: Promise<Manifest> | null = null;

function loadManifest(): Promise<Manifest> {
  if (!manifestPromise) {
    manifestPromise = fetch(MANIFEST_URL, { cache: "no-store" }).then(
      async (response) => {
        if (!response.ok) throw new Error("manifest-missing");
        return (await response.json()) as Manifest;
      },
    );
  }
  return manifestPromise;
}

function cacheName(buildId: string): string {
  return `webgrid-${buildId}`;
}

function eligible(request: Request): boolean {
  if (request.method !== "GET") return false;
  if (request.headers.has("range") || request.headers.has("authorization")) {
    return false;
  }
  if (request.cache === "reload") return false;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return false;
  if (url.search) return false;
  if (!url.pathname.startsWith(SHARE_DIR)) return false;
  if (url.pathname === MANIFEST_URL) return false;
  return true;
}

async function findObject(url: string): Promise<{
  manifest: Manifest;
  object: ManifestObject;
} | null> {
  try {
    const manifest = await loadManifest();
    const pathname = new URL(url).pathname;
    const object = manifest.objects.find((entry) => entry.url === pathname);
    return object ? { manifest, object } : null;
  } catch {
    return null;
  }
}

async function readCached(
  manifest: Manifest,
  object: ManifestObject,
): Promise<ArrayBuffer | null> {
  const cache = await caches.open(cacheName(manifest.buildId));
  const hit = await cache.match(object.url);
  if (!hit) return null;
  const buffer = await hit.arrayBuffer();
  if (await matchesManifest(buffer, object.bytes, object.sha256)) return buffer;
  await cache.delete(object.url);
  return null;
}

function trustedResponse(
  buffer: ArrayBuffer,
  object: ManifestObject,
  source: "cache" | "peer" | "cdn",
): Response {
  return new Response(buffer, {
    status: 200,
    headers: {
      "content-type": object.mime,
      "content-length": String(object.bytes),
      "cache-control": "no-store",
      "x-webgrid-source": source,
      "x-webgrid-sha256": object.sha256,
    },
  });
}

async function askPage(
  clientId: string,
  object: ManifestObject,
  started: number,
) {
  const client = await self.clients.get(clientId);
  if (!client) return null;
  const requestId = crypto.randomUUID();
  const remainingMs = Math.max(0, PAGE_TIMEOUT_MS - (performance.now() - started));
  const channel = new MessageChannel();
  type Reply = { requestId: string; buffer: ArrayBuffer | null; path?: PeerPath };
  const reply = new Promise<Reply | null>((resolve) => {
    const timer = setTimeout(() => {
      channel.port1.close();
      resolve({ requestId, buffer: null });
    }, Math.max(0, remainingMs - CDN_RESERVE_MS));
    channel.port1.onmessage = (event: MessageEvent) => {
      clearTimeout(timer);
      channel.port1.close();
      if (event.data?.type === "object-bytes" && event.data.buffer) {
        resolve({ requestId, buffer: event.data.buffer, path: event.data.path });
        return;
      }
      resolve(event.data?.type === "object-skipped" ? null : { requestId, buffer: null });
    };
  });
  client.postMessage(
    {
      type: "need-object",
      requestId,
      url: object.url,
      objectId: object.sha256,
      sha256: object.sha256,
      bytes: object.bytes,
      mime: object.mime,
      remainingMs,
    },
    [channel.port2],
  );
  return reply;
}

async function note(
  clientId: string | undefined,
  level: "info" | "warn" | "error",
  event: string,
  detail: string,
): Promise<void> {
  if (!clientId) return;
  const client = await self.clients.get(clientId);
  client?.postMessage({ type: "log", at: Date.now(), level, event, detail });
}

async function fetchOrigin(object: ManifestObject): Promise<ArrayBuffer | null> {
  const response = await fetch(object.url, {
    credentials: "omit",
    cache: "no-store",
  });
  if (!response.ok) return null;
  return response.arrayBuffer();
}

async function store(
  manifest: Manifest,
  object: ManifestObject,
  buffer: ArrayBuffer,
): Promise<void> {
  const cache = await caches.open(cacheName(manifest.buildId));
  await cache.put(object.url, trustedResponse(buffer, object, "cache"));
}

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "claim") {
    event.waitUntil(self.clients.claim());
    return;
  }
  if (event.data?.type === "manifest-reset") {
    manifestPromise = null;
    return;
  }
  const port = event.ports[0];
  if (!port || event.data?.type !== "inventory") return;
  event.waitUntil(
    (async () => {
      const manifest = await loadManifest();
      const objectIds: string[] = [];
      for (const object of manifest.objects) {
        const cached = await readCached(manifest, object);
        if (cached) objectIds.push(object.sha256);
      }
      port.postMessage({ type: "inventory", objectIds });
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  if (!eligible(event.request)) return;
  event.respondWith(
    (async () => {
      const started = performance.now();
      const found = await findObject(event.request.url);
      if (!found) return fetch(event.request);
      await note(
        event.clientId,
        "info",
        "sw-request",
        `${found.object.url} ${found.object.bytes}B`,
      );
      const cached = await readCached(found.manifest, found.object);
      if (cached) {
        await note(event.clientId, "info", "cache-hit", found.object.url);
        return trustedResponse(cached, found.object, "cache");
      }
      await note(event.clientId, "info", "cache-miss", found.object.url);

      // Return telemetry only on this response, never on the cached copy or origin fetch.
      const headers = new Headers();
      const verify = async (body: ArrayBuffer) => {
        const start = performance.now();
        const valid = await matchesManifest(body, found.object.bytes, found.object.sha256);
        headers.set("x-webgrid-verify-ms", String(performance.now() - start));
        return valid;
      };
      let buffer: ArrayBuffer | null = null;
      let source: "peer" | "cdn" = "cdn";
      if (event.clientId) {
        await note(event.clientId, "info", "ask-page", "피어 수신 요청");
        const reply = await askPage(event.clientId, found.object, started);
        if (reply) headers.set("x-webgrid-request-id", reply.requestId);
        buffer = reply?.buffer ?? null;
        if (buffer && await verify(buffer)) {
          source = "peer";
          headers.set("x-webgrid-path", reply?.path ?? "unknown");
          await note(
            event.clientId,
            "info",
            "peer-verified",
            `${buffer.byteLength}B`,
          );
        } else {
          await note(
            event.clientId,
            "warn",
            "peer-miss",
            buffer ? "피어 본문 검증 실패" : "피어 수신 없음",
          );
          buffer = null;
        }
      } else {
        await note(event.clientId, "warn", "no-client", "요청 페이지를 찾지 못함");
      }
      if (!buffer) {
        await note(event.clientId, "info", "cdn-fetch", found.object.url);
        headers.delete("x-webgrid-verify-ms");
        const cdnStart = performance.now();
        let failure = "cdn-http";
        try {
          buffer = await fetchOrigin(found.object);
        } catch {
          failure = "cdn-network";
        }
        headers.set("x-webgrid-cdn-ms", String(performance.now() - cdnStart));
        if (!buffer || !(await verify(buffer))) {
          if (buffer) failure = "integrity-failed";
          headers.set("x-webgrid-source", "cdn");
          headers.set("x-webgrid-error", failure);
          await note(event.clientId, "error", failure, found.object.url);
          return new Response(failure, { status: 502, headers });
        }
      }
      const response = trustedResponse(buffer, found.object, source);
      headers.forEach((value, key) => response.headers.set(key, value));
      try {
        await store(found.manifest, found.object, buffer);
      } catch {
        await note(event.clientId, "warn", "store-failed", found.object.url);
        return response;
      }
      await note(event.clientId, "info", "stored", `${found.object.url} source=${source}`);
      const client = event.clientId ? await self.clients.get(event.clientId) : undefined;
      client?.postMessage({ type: "stored", objectId: found.object.sha256 });
      return response;
    })(),
  );
});
