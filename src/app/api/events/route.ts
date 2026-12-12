import { getCurrentSessionToken } from "@/lib/auth";
import { findSessionUser } from "@/db/repos/users";
import { subscribeLiveEvents } from "@/lib/events";

/**
 * SSE-поток живых обновлений: сервер присылает `update`, когда кто-то создал
 * или изменил задачу, контрагента или сотрудника. Клиент (`LiveUpdates`)
 * по этому сигналу делает `router.refresh()` — новые данные появляются без
 * перезагрузки страницы.
 *
 * Поток требует Node.js-рантайма: шина событий — это Set в памяти процесса.
 */
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const HEARTBEAT_MS = 25000;

export async function GET(req: Request) {
  const token = await getCurrentSessionToken();
  const user = token ? (await findSessionUser(token))?.user : null;
  if (!user || !token) {
    return Response.json({ error: "Требуется авторизация" }, { status: 401 });
  }

  const encoder = new TextEncoder();
  let stop: () => void = () => {};

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let unsubscribe: (() => void) | undefined;
      const send = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          stop();
        }
      };

      stop = () => {
        if (closed) return;
        closed = true;
        if (heartbeat) clearInterval(heartbeat);
        req.signal.removeEventListener("abort", stop);
        unsubscribe?.();
        try {
          controller.close();
        } catch {
          // поток уже закрыт клиентом
        }
      };

      // `retry` — подсказка браузеру, как быстро переподключаться после обрыва.
      send("retry: 3000\n\n");
      send(": connected\n\n");

      unsubscribe = subscribeLiveEvents((event) => {
        // Личные сообщения и закрытые группы уходят только участникам: чужие тексты
        // в браузер постороннего сотрудника попадать не должны.
        if (event.scope === "chat" && event.chat) {
          const chat = event.chat;
          if (chat.senderId === user.id) return;
          if (chat.roomId && chat.roomId > 0) {
            const allowed = Boolean(chat.isSharedRoom) || Boolean(chat.memberIds?.includes(user.id));
            if (!allowed) return;
          } else if (chat.recipientId !== null && chat.recipientId !== user.id) {
            return;
          }
        }
        send(`event: update\ndata: ${JSON.stringify(event)}\n\n`);
      });

      // Комментарии-«пинги» не дают прокси и балансировщикам закрыть простой поток.
      heartbeat = setInterval(async () => {
        try {
          const session = await findSessionUser(token);
          if (session?.user.id !== user.id) return stop();
          send(": ping\n\n");
        } catch {
          stop();
        }
      }, HEARTBEAT_MS);

      if (req.signal.aborted) stop();
      else req.signal.addEventListener("abort", stop);
    },
    cancel() {
      stop();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      // nginx и подобные прокси иначе буферизуют поток.
      "X-Accel-Buffering": "no",
    },
  });
}
