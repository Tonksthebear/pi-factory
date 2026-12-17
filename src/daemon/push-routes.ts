// Dedicated HTTP route handler for `/api/push/*` and FactoryEvent -> Web Push dispatcher.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { FactoryEvent } from "../host/types.js";
import type { Store } from "../store/store.js";
import type { WebPushService } from "./web-push.js";

export type ReadJsonBodyFn = (
  req: IncomingMessage,
) => Promise<{ ok: true; value: unknown } | { ok: false; statusCode: number; error: string }>;

export type SendJsonFn = (
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
) => void;

/** Handle authenticated `/api/push/*` routes; returns `true` when the route matched. */
export async function handlePushApiRequest(ctx: {
  req: IncomingMessage;
  res: ServerResponse;
  method: string;
  pathname: string;
  parsedUrl: URL;
  webPush: WebPushService;
  readJsonBody: ReadJsonBodyFn;
  sendJson: SendJsonFn;
}): Promise<boolean> {
  const { req, res, method, pathname, parsedUrl, webPush, readJsonBody, sendJson } = ctx;

  // GET /api/push/vapid-key
  if (pathname === "/api/push/vapid-key") {
    if (method !== "GET") {
      sendJson(res, 405, { ok: false, error: "Method not allowed." });
      return true;
    }
    sendJson(res, 200, webPush.getPublicKey());
    return true;
  }

  // POST /api/push/subscribe & DELETE /api/push/subscribe
  if (pathname === "/api/push/subscribe") {
    if (method === "POST") {
      const body = await readJsonBody(req);
      if (!body.ok) {
        sendJson(res, body.statusCode, { ok: false, error: body.error, code: "FACTORY_ERROR" });
        return true;
      }
      if (typeof body.value !== "object" || body.value === null || Array.isArray(body.value)) {
        sendJson(res, 400, { ok: false, error: "Subscription payload must be a JSON object.", code: "FACTORY_ERROR" });
        return true;
      }
      const raw = body.value as { endpoint?: unknown; keys?: unknown; label?: unknown };
      if (typeof raw.endpoint !== "string") {
        sendJson(res, 400, { ok: false, error: "Subscription requires a string endpoint.", code: "FACTORY_ERROR" });
        return true;
      }
      if (typeof raw.keys !== "object" || raw.keys === null || Array.isArray(raw.keys)) {
        sendJson(res, 400, { ok: false, error: "Subscription requires a keys object.", code: "FACTORY_ERROR" });
        return true;
      }
      const keys = raw.keys as { p256dh?: unknown; auth?: unknown };
      if (typeof keys.p256dh !== "string" || typeof keys.auth !== "string") {
        sendJson(res, 400, { ok: false, error: "Subscription keys must include string p256dh and auth.", code: "FACTORY_ERROR" });
        return true;
      }
      if (raw.label !== undefined && typeof raw.label !== "string") {
        sendJson(res, 400, { ok: false, error: "Subscription label must be a string.", code: "FACTORY_ERROR" });
        return true;
      }
      const row = await webPush.subscribe({
        endpoint: raw.endpoint,
        keys: { p256dh: keys.p256dh, auth: keys.auth },
        ...(raw.label === undefined ? {} : { label: raw.label }),
      });
      sendJson(res, 200, { ok: true, id: row.id });
      return true;
    }

    if (method === "DELETE") {
      const body = await readJsonBody(req);
      if (!body.ok) {
        sendJson(res, body.statusCode, { ok: false, error: body.error, code: "FACTORY_ERROR" });
        return true;
      }
      if (typeof body.value !== "object" || body.value === null || Array.isArray(body.value)) {
        sendJson(res, 400, { ok: false, error: "Unsubscribe payload must be a JSON object.", code: "FACTORY_ERROR" });
        return true;
      }
      const bodyEndpoint = (body.value as { endpoint?: unknown }).endpoint;
      const queryEndpoint = parsedUrl.searchParams.get("endpoint");
      const endpoint = bodyEndpoint !== undefined ? bodyEndpoint : queryEndpoint;
      if (typeof endpoint !== "string" || endpoint.trim() === "") {
        sendJson(res, 400, { ok: false, error: "Unsubscribe requires a non-empty string endpoint.", code: "FACTORY_ERROR" });
        return true;
      }
      const removed = webPush.unsubscribe(endpoint);
      sendJson(res, 200, { ok: true, removed });
      return true;
    }

    sendJson(res, 405, { ok: false, error: "Method not allowed." });
    return true;
  }

  // POST /api/push/test
  if (pathname === "/api/push/test") {
    if (method !== "POST") {
      sendJson(res, 405, { ok: false, error: "Method not allowed." });
      return true;
    }
    const body = await readJsonBody(req);
    if (!body.ok) {
      sendJson(res, body.statusCode, { ok: false, error: body.error, code: "FACTORY_ERROR" });
      return true;
    }
    if (typeof body.value !== "object" || body.value === null || Array.isArray(body.value)) {
      sendJson(res, 400, { ok: false, error: "Test push payload must be a JSON object.", code: "FACTORY_ERROR" });
      return true;
    }
    const endpoint = (body.value as { endpoint?: unknown }).endpoint;
    if (endpoint !== undefined && (typeof endpoint !== "string" || endpoint.trim() === "")) {
      sendJson(res, 400, { ok: false, error: "Test push endpoint must be a non-empty string.", code: "FACTORY_ERROR" });
      return true;
    }
    const result = await webPush.broadcast(
      {
        title: "pi-factory test notification",
        body: "Web Push notifications are active.",
        tag: "pi-factory-test",
        url: "/",
        kind: "test",
      },
      endpoint === undefined ? {} : { endpoint: endpoint.trim() },
    );
    sendJson(res, 200, { ok: true, sent: result.sent, failed: result.failed });
    return true;
  }

  return false;
}

/** Dispatch a non-blocking Web Push notification for eligible Factory events without querying subscriptions on unrelated events. */
export function dispatchPushForFactoryEvent(event: FactoryEvent, store: Store, webPush: WebPushService): void {
  if (event.taskKey === null) return;
  const taskKey = event.taskKey;

  if (
    event.kind === "card" ||
    event.kind === "card_opened" ||
    event.kind === "card_escalated" ||
    event.kind === "card_routed"
  ) {
    const cardId = event.cardId ?? null;
    if (cardId === null) return;
    const card = store.card(cardId);
    if (card === null || card.task_key !== taskKey || card.status !== "open" || card.holder_kind !== "human") {
      return;
    }
    webPush.dispatchNonBlocking({
      title: `Needs you: ${taskKey}`,
      body: card.question,
      tag: `card:${card.id}`,
      taskKey,
      cardId: card.id,
      url: `/tasks/${encodeURIComponent(taskKey)}`,
      kind: "card_opened",
    });
    return;
  }

  if (event.kind === "gate_failed") {
    webPush.dispatchNonBlocking({
      title: `Checks/review failed: ${taskKey}`,
      body: event.body,
      tag: `gate_failed:${taskKey}`,
      taskKey,
      url: `/tasks/${encodeURIComponent(taskKey)}`,
      kind: "gate_failed",
    });
    return;
  }

  if (event.kind === "merged") {
    webPush.dispatchNonBlocking({
      title: `Merged: ${taskKey}`,
      body: event.body,
      tag: `merged:${taskKey}`,
      taskKey,
      url: `/tasks/${encodeURIComponent(taskKey)}`,
      kind: "merged",
    });
  }
}
