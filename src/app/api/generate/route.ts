import { z } from "zod";
import { generateChapter } from "@/lib/agent/workflow";
import type { AgentEvent } from "@/lib/agent/events";
import { CancelledError } from "@/lib/llm/gateway";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BodySchema = z
  .object({
    chapterIdx: z.number().int().min(1).max(9999).optional(),
    brief: z.string().max(2000).optional(),
    tokenBudget: z.number().int().min(2000).max(64000).optional(),
    intent: z
      .object({
        mode: z.enum(["auto", "none", "must"]).optional(),
        constraintIds: z.array(z.string()).max(20).optional(),
      })
      .strict()
      .optional(),
    /** 跳过章纲批准，直接生成正文（调试用） */
    skipApproval: z.boolean().optional(),
    /** De-Slop 超阈值时自动局部手术润色（默认 true） */
    autoPolish: z.boolean().optional(),
  })
  .strict();

/**
 * SSE 生成接口。
 *
 * 为什么用 SSE 而不是 WebSocket：
 *   这里只有"服务端 → 客户端"的单向推送，SSE 基于普通 HTTP，不需要额外握手、
 *   不需要升级连接、可以复用同一套鉴权与代理配置。WebSocket 是给双向实时场景的。
 *
 * 为什么不用"轮询任务状态"：
 *   轮询的延迟感和数据库写放大都不值得。但注意——SSE 只解决"推送"，
 *   真正的可靠性来自 steps 表：连接断了，run 仍然可续。
 */
export async function POST(req: Request) {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return Response.json({ error: "请求体不是合法 JSON" }, { status: 400 });
  }

  const parsed = BodySchema.safeParse(raw ?? {});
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
  // 客户端断开（cancel / 页面关闭）时中止上游模型请求，别让它白烧 token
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
        await generateChapter(parsed.data, send, { signal: ac.signal });
      } catch (err) {
        // 取消不是错误：客户端已经走了，没必要再写一条 error 事件
        if (!(err instanceof CancelledError)) {
          send({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
      } finally {
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            // 客户端已断开，忽略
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
