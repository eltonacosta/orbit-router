import { statsEmitter, getActiveRequests, getActiveProviders } from "@/lib/db/index.js";

export const dynamic = "force-dynamic";

// Stream only realtime patches. Dashboard overview and usage stats supply
// aggregates over HTTP; an event must never trigger a full history scan.
export async function GET(request) {
  const signal = request?.signal;
  const encoder = new TextEncoder();
  let closed = false;
  let keepalive;
  let onAbort;
  let send;
  let sendActivity;

  function cleanup() {
    if (closed) return;
    closed = true;
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    if (send) {
      statsEmitter.off("update", send);
      statsEmitter.off("pending", send);
    }
    if (sendActivity) statsEmitter.off("activity", sendActivity);
    clearInterval(keepalive);
  }

  const stream = new ReadableStream({
    start(controller) {
      const fail = (error) => {
        if (closed) return;
        cleanup();
        controller.error(error);
      };
      onAbort = () => {
        if (closed) return;
        cleanup();
        controller.close();
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });

      const enqueue = (frame) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(frame));
        } catch (error) {
          fail(error);
        }
      };
      send = async () => {
        if (closed) return;
        try {
          const snapshot = await getActiveRequests();
          enqueue(`data: ${JSON.stringify(snapshot)}\n\n`);
        } catch (error) {
          fail(error);
        }
      };
      sendActivity = () => enqueue(`event: activity\ndata: ${JSON.stringify(getActiveProviders())}\n\n`);
      statsEmitter.on("activity", sendActivity);
      statsEmitter.on("update", send);
      statsEmitter.on("pending", send);
      keepalive = setInterval(() => enqueue(": ping\n\n"), 25000);
      sendActivity();
      void send();
    },

    cancel: cleanup,
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}
