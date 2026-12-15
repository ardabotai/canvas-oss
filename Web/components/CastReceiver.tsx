"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  CAST_NAMESPACE,
  CAST_RECEIVER_URL,
  castHelloMessages,
  castSenderId,
  createCastAuthorizeSession,
  takeCastAuthorizeRequestID,
  decodeCastMessage,
  deliverCastMessage,
  listedCastSender,
  type ReceiverContext,
  type Pairing,
  type TVState,
} from "@/lib/cast";
import { Nova } from "./Nova";
import { Cube } from "./Cube";

function sendTo(
  c: ReceiverContext | null,
  id: string | undefined,
  message: unknown,
) {
  return deliverCastMessage(c, CAST_NAMESPACE, id, message);
}

export function CastReceiver() {
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const context = useRef<ReceiverContext | null>(null);
  const sender = useRef<string | undefined>(undefined);
  const latest = useRef<TVState>({
    type: "state",
    pair: null,
    status: "Connecting",
  });
  const auth = useRef<ReturnType<typeof createCastAuthorizeSession> | null>(
    null,
  );
  if (!auth.current)
    auth.current = createCastAuthorizeSession({
      sendAuthorize: (requestID) => {
        const c = context.current;
        const target =
          sender.current ||
          castSenderId(c?.getSenders()?.[0]) ||
          window.__novaCast?.senderId;
        if (target) sender.current = target;
        sendTo(c, target, { type: "authorize", requestID });
      },
      requestID: () => takeCastAuthorizeRequestID(window.__novaCast),
    });
  const publish = useCallback((pair: Pairing | null, status: string) => {
    latest.current = { type: "state", pair, status };
    sendTo(
      context.current,
      sender.current || window.__novaCast?.senderId,
      latest.current,
    );
  }, []);
  const authorize = useCallback((signal?: AbortSignal): Promise<string> => {
    return auth.current!.request(signal);
  }, []);
  useEffect(() => {
    let disposed = false;
    let cleanup = () => {};
    let script: HTMLScriptElement | null = null;
    const initialize = () => {
      if (disposed) return;
      try {
        const boot = window.__novaCast;
        const c =
          boot?.context ||
          window.cast!.framework.CastReceiverContext.getInstance();
        context.current = c;
        const message = (event: { senderId: string; data: unknown }) => {
          const data = decodeCastMessage(event.data);
          if (!data) return;
          if (data.type === "hello") {
            // First sender owns launch admission; other senders cannot replace it.
            if (
              !sender.current ||
              !listedCastSender(c.getSenders(), sender.current)
            )
              sender.current = event.senderId;
            if (sender.current === event.senderId) {
              const requestID = auth.current!.ensure();
              for (const reply of castHelloMessages(requestID, latest.current))
                sendTo(c, event.senderId, reply);
            }
          }
          if (
            event.senderId === sender.current &&
            data.type === "authorized" &&
            typeof data.ticket === "string"
          )
            auth.current!.accept(data.requestID || "", data.ticket);
        };
        if (boot) {
          boot.handler = message;
          const queued = boot.queue.splice(0, boot.queue.length);
          queued.sort((left, right) => {
            const a = decodeCastMessage(left.data)?.type === "hello" ? 0 : 1;
            const b = decodeCastMessage(right.data)?.type === "hello" ? 0 : 1;
            return a - b;
          });
          queued.forEach(message);
          cleanup = () => {
            if (boot.handler === message) boot.handler = null;
          };
        } else {
          c.addCustomMessageListener(CAST_NAMESPACE, message);
          c.start({
            disableIdleTimeout: true,
            customNamespaces: { [CAST_NAMESPACE]: "JSON" },
          });
          cleanup = () =>
            c.removeCustomMessageListener(CAST_NAMESPACE, message);
        }
        setReady(true);
      } catch {
        setFailed(true);
      }
    };
    if (
      window.__novaCast?.context ||
      window.cast?.framework.CastReceiverContext
    )
      initialize();
    else {
      script = document.createElement("script");
      script.src = CAST_RECEIVER_URL;
      script.onload = initialize;
      script.onerror = () => setFailed(true);
      document.head.appendChild(script);
    }
    return () => {
      disposed = true;
      if (!auth.current?.ticket()) auth.current?.cancel();
      cleanup();
      script?.remove();
      context.current = null;
    };
  }, []);
  if (!ready)
    return (
      <main className="cast-screen">
        <section>
          {failed ? (
            <p role="alert">Open Canvas in Chrome and cast to this TV again.</p>
          ) : (
            <>
              <Cube />
              <p role="status">Connecting…</p>
            </>
          )}
        </section>
      </main>
    );
  return (
    <Nova
      authorizeOwner={authorize}
      onPairingChange={publish}
      firstInstruction="Your TV is ready."
      receiver
    />
  );
}
