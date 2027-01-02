import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ApprovalDecision, CreateTaskRequest, SendMessageRequest, SessionEventsQuery, SetAutoAcceptRequest, SetModelRequest } from '@harness/shared';
import type { ToolResultFile } from '@harness/shared';
import type { AppContext } from '../context.ts';
import { HttpError } from '../http-error.ts';

const Params = z.object({ id: z.string().min(1) });
const OK = { ok: true } as const;

const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** The file as it is, or its start with a line at the end that says how much is missing. */
function fileText({ text, bytes, truncated }: ToolResultFile): string {
  if (!truncated) return text;
  return `${text}\n\n[ตัดที่ ${megabytes(Buffer.byteLength(text))} จาก ${megabytes(bytes)} ขอดูส่วนที่เหลือได้จาก agent]\n`;
}

/** Why the file does not open, for the person who opened it. */
const NOT_OPENED: Record<string, string> = {
  session_not_found: 'ไม่พบ session นี้',
  tool_result_not_found: 'ไม่พบไฟล์นี้ในผลลัพธ์ที่เก็บไว้ของ session',
  runner_offline: 'เปิดไฟล์ไม่ได้ตอนนี้ เพราะ runner ไม่ได้เชื่อมต่อ ลองโหลดหน้านี้ใหม่ในอีกสักครู่',
};

/** Everything that starts, changes or follows a session. */
export async function sessionRoutes(app: FastifyInstance, { ctx }: { ctx: AppContext }): Promise<void> {
  const { sessions, planner } = ctx;

  app.post('/tasks', async (request, reply) => {
    const body = CreateTaskRequest.parse(request.body);
    const created = body.skipPlanner === true ? await sessions.createTask(body) : await planner.createTask(body);
    return reply.code(201).send(created);
  });
  app.post('/tasks/:id/stop', async (request) => {
    const { id } = Params.parse(request.params);
    // While planning, Stop task stops the draft (DESIGN.md "Planner").
    await Promise.all([planner.stop(id), sessions.stopTask(id)]);
    return OK;
  });
  app.post('/tasks/:id/done', async (request) => {
    sessions.finishTask(Params.parse(request.params).id);
    return OK;
  });

  app.post('/sessions/:id/messages', async (request) => {
    await sessions.send(Params.parse(request.params).id, SendMessageRequest.parse(request.body).text);
    return OK;
  });
  app.post('/sessions/:id/interrupt', async (request) => {
    await sessions.interrupt(Params.parse(request.params).id);
    return OK;
  });
  app.post('/sessions/:id/resume', async (request) => {
    await sessions.resume(Params.parse(request.params).id);
    return OK;
  });
  app.put('/sessions/:id/auto-accept', async (request) => {
    await sessions.setAutoAccept(Params.parse(request.params).id, SetAutoAcceptRequest.parse(request.body).enabled);
    return OK;
  });
  app.put('/sessions/:id/model', async (request) => {
    await sessions.setModel(Params.parse(request.params).id, SetModelRequest.parse(request.body).model);
    return OK;
  });
  app.get('/sessions/:id/events', async (request) => {
    const { id } = Params.parse(request.params);
    return sessions.history(id, SessionEventsQuery.parse(request.query).after);
  });

  // The user opens it in a tab of its own, so it also answers in text why a file does not open. It is
  // agent output: text/plain and nosniff (helmet sets that on every answer) keep a browser from
  // rendering or running it.
  app.get('/sessions/:id/tool-result', async (request, reply) => {
    const { id } = Params.parse(request.params);
    const { path } = z.object({ path: z.string().min(1) }).parse(request.query);
    const send = (status: number, text: string) => reply.code(status).header('content-type', 'text/plain; charset=utf-8').header('cache-control', 'no-store').send(text);
    try {
      return send(200, fileText(await sessions.toolResult(id, path)));
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      return send(error.statusCode, `${NOT_OPENED[error.code] ?? `เปิดไฟล์ไม่ได้: ${error.message}`}\n`);
    }
  });

  app.post('/approvals/:id', async (request) => {
    await sessions.decide(Params.parse(request.params).id, ApprovalDecision.parse(request.body));
    return OK;
  });
}
