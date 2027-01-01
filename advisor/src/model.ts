// 参谋运行时的模型：走军师现有的密钥和路由（运营后台「参谋运行时」用途，OpenAI 兼容端点、Chat Completions + 工具调用）。
// getModel 在 Temporal 的模型活动里跑，可以读库：每次调用前按流程编号找到是哪份开通、哪件事，
// 一件事的模型请求数到上限就不再调（显式失败），调完把用量记进 token_usage（kind=advisor，运营后台「Token 用量」能看到）。
// 每个参谋（Agent）的 model 写的是自己的 key（jun / bian），这里据此在调模型前写「谁在干什么」（读消息流时带出）。
import { Context } from '@temporalio/activity';
import type { Model, ModelProvider, ModelRequest, ModelResponse, StreamEvent } from '@openai/agents-core';
import { OpenAIChatCompletionsModel } from '@openai/agents-openai';
import OpenAI from 'openai';
import { ADVISOR_CORE_KEYS, ADVISOR_PRESENCE_TTL_MS, advisorLimits, board, prisma, recordTokenUsage, resolveRoute, type AdvisorKey } from './bridge.js';

export interface InnerModel { model: Model; provider: string; name: string }
/** 测试 seam：换成假模型（按脚本返回工具调用）。真实路径不走它。 */
export type InnerFactory = () => InnerModel | Promise<InnerModel>;
let fakeFactory: InnerFactory | null = null;
export function __setAdvisorModelForTest(f: InnerFactory | null): void { fakeFactory = f; }

/** 真实模型：运营后台给「参谋运行时」配的那条路由的生效端点。没配就显式失败，不回落到对话模型。 */
async function routeModel(): Promise<InnerModel> {
  const route = await resolveRoute('advisor');
  const ep = route?.endpoints.find((e) => e.primary) ?? route?.endpoints[0];
  if (!ep || ep.provider === 'mock') throw new Error('参谋运行时的模型还没配（运营后台 → 模型 → 参谋运行时）');
  const client = new OpenAI({ apiKey: ep.apiKey, baseURL: ep.baseUrl, timeout: 180_000, maxRetries: 0,
    ...(ep.baseUrl === 'https://api.deepseek.com/v1' ? { fetchOptions: { redirect: 'error' as const } } : {}),
  });
  return { model: new OpenAIChatCompletionsModel(client, ep.model), provider: ep.provider, name: ep.model };
}

interface Owner { grantId: string; taskId: string | null; orderId: string | null; taskAdvisor: string | null; userId: string | null; tenantId: string | null }

/** 流程编号 → 开通、事。advisor-chat-<开通> / advisor-task-<事>。 */
async function ownerOf(workflowId: string): Promise<Owner | null> {
  let grantId: string | null = null;
  let taskId: string | null = null;
  let orderId: string | null = null;
  let taskAdvisor: string | null = null;
  if (workflowId.startsWith('advisor-chat-')) grantId = workflowId.slice('advisor-chat-'.length);
  else if (workflowId.startsWith('advisor-task-')) {
    taskId = workflowId.slice('advisor-task-'.length);
    const t = await prisma.advisorTask.findUnique({ where: { id: taskId }, select: { grantId: true, orderId: true, advisor: true } });
    grantId = t?.grantId ?? null;
    orderId = t?.orderId ?? null;
    taskAdvisor = t?.advisor ?? null;
  }
  if (!grantId) return null;
  const g = await prisma.opsPlanGrant.findUnique({ where: { id: grantId }, select: { userId: true, tenantId: true } });
  return { grantId, taskId, orderId, taskAdvisor, userId: g?.userId ?? null, tenantId: g?.tenantId ?? null };
}

export class RequestCapError extends Error {
  constructor(cap: number) { super(`这件事调模型已经 ${cap} 次，到了上限`); this.name = 'AdvisorRequestCap'; }
}

export class JunshiAdvisorModelProvider implements ModelProvider {
  async getModel(modelName?: string): Promise<Model> {
    const workflowId = Context.current().info.workflowExecution?.workflowId ?? '';
    const advisor: AdvisorKey = (ADVISOR_CORE_KEYS as readonly string[]).includes(modelName ?? '') ? modelName as AdvisorKey : 'bian';
    const owner = await ownerOf(workflowId);
    const inner = await (fakeFactory ?? routeModel)();
    return {
      async getResponse(request: ModelRequest): Promise<ModelResponse> {
        if (owner?.taskId) {
          const cap = (await advisorLimits()).maxRequestsPerTask;
          if ((await board.countTaskRequest(owner.taskId, cap)) == null) throw new RequestCapError(cap);
        }
        if (owner) {
          // 对话里是在回老板；一件事里：被请来看一眼的说帮忙看，写的是某一条的脚本就说写脚本，别的说整理。不出工具名。
          const text = !owner.taskId ? '正在输入' : owner.taskAdvisor && owner.taskAdvisor !== advisor ? '正在帮忙看'
            : owner.orderId && advisor === 'bian' ? '正在写脚本' : '正在整理';
          await board.setAdvisorPresence({ grantId: owner.grantId, workflowId, advisor, text, taskId: owner.taskId, ttlMs: ADVISOR_PRESENCE_TTL_MS });
        }
        const res = await inner.model.getResponse(request);
        const u = res.usage;
        const cached = Number((u.inputTokensDetails?.[0] as { cached_tokens?: number } | undefined)?.cached_tokens ?? 0);
        await recordTokenUsage({
          kind: 'advisor', provider: inner.provider, model: inner.name, productCode: 'junshi', agentKey: `advisor:${advisor}`,
          tenantId: owner?.tenantId ?? null, userId: owner?.userId ?? null,
          usage: { inputTokens: u.inputTokens, outputTokens: u.outputTokens, cachedInput: cached },
        });
        return res;
      },
      getStreamedResponse(): AsyncIterable<StreamEvent> {
        throw new Error('参谋运行时不用流式：消息整条写进库');
      },
    };
  }
}
