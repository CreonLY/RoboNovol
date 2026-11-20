import { z } from "zod";
import { resumeRun } from "@/lib/agent/workflow";
import type { AgentEvent } from "@/lib/agent/events";
import { CancelledError } from "@/lib/llm/gateway";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BodySchema = z.object({ runId: z.string().min(1).max(64) }).strict();

/**
 * 断点续跑。
 *
 * 沿用原来的 runId，不新建任务——trace 是连续的，能看出"第一次跑挂在哪、第二次从哪接上"。
 * 与 /api/generate 共用同一套 SSE 事件契约，前端可以复用同一个消费函数。
 */
export async function POST(req: Request) {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return Response.json({ error: "请求体不是合法 JSON" }, { status: 400 });
  }

  const parsed = BodySchema.safeParse(raw);
  if (!parsed.success) {
    return Response.json(
      {
        error: "参数校验失败",
        issues: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`),
      },
      { status: 422 },
    );
  }

  const encoder = new TextEncoder();
  let closed = false;
  const ac = new AbortController();
  req.signal.addEventListener("abort", () => ac.abort());

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: AgentEvent) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        } catch {
          closed = true;
        }
      };

      try {
        await resumeRun(parsed.data.runId, send, { signal: ac.signal });
      } catch (err) {
        if (!(err instanceof CancelledError)) {
          send({ type: "error", message: err instanceof Error ? err.message : String(err) });
        }
      } finally {
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            // 客户端已断开
          }
        }
      }
    },
    cancel() {
      closed = true;
      ac.abort();
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}
