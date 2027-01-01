// 参谋运行时：老板消息带的附件，整理成给参谋看的材料（docs/agents/08-backend.md §8.5）。
// 规则都复用老对话的：图片由看图模型先读一遍（chatImage.resolveImageRefsDetailed + imageObservation.groupImageBatches +
// gateway.observeImageBatch，记 token_usage.kind='image_observation'）；报告 / 知识 / 项目 / 记忆引用走 retrieval.resolveReferences；
// 长文字附件按条数和字数截断，截了就在材料里写明。
// 读图结果存在老板那条消息的 metaJson.observed 上：worker 重试、流程重放都不再调一次看图模型。
import { Prisma } from '@prisma/client';
import type { MessageRef } from '../../../shared/contracts';
import { prisma } from '../db.js';
import { observeImageBatch } from '../llm/gateway.js';
import { resolveImageRefsDetailed } from './chatImage.js';
import { groupImageBatches } from './imageObservation.js';
import { resolveReferences, waitForFreshDocs } from './retrieval.js';
import { lockAdvisorMessages, refsOf, textsOf } from './advisorBoard.js';
import { ADVISOR_TEXT_READ_EACH, ADVISOR_TEXT_READ_TOTAL } from '../data/advisorRuntime.js';

type Observer = typeof observeImageBatch;
let observer: Observer = observeImageBatch;
/** 测试 seam：换掉看图模型。传 null 恢复。 */
export function __setAdvisorImageObserverForTest(value: Observer | null): void { observer = value ?? observeImageBatch; }

interface Observed { text: string; tokens: number }

/** 图片：读过就用存下的；没读过按批读，每批失败只标那几张，不整体失败。 */
async function observeImages(grantId: string, seq: number, question: string, refs: MessageRef[], who: { userId: string; tenantId: string }): Promise<Observed | null> {
  const images = refs.filter((r) => r.kind === 'image');
  if (!images.length) return null;
  const row = await prisma.advisorMessage.findUnique({ where: { grantId_seq: { grantId, seq } } });
  const saved = (row?.metaJson as { observed?: Observed } | null)?.observed;
  if (saved) return saved;
  const resolved = await resolveImageRefsDetailed(who.tenantId, images);
  const parts: string[] = [];
  const failed = new Set(resolved.skipped.map((s) => s.index));
  let tokens = 0;
  for (const batch of groupImageBatches(resolved.images)) {
    try {
      const out = await observer({
        images: batch.images.map(({ index, mediaType, base64 }) => ({ index, mediaType, base64 })),
        userQuestion: question,
        usageMeta: { tenantId: who.tenantId, userId: who.userId, agentKey: 'advisor:image' },
      });
      if (!out.result.trim()) throw new Error('看图结果为空');
      parts.push(out.result.trim().slice(0, 4_000));
      tokens += out.usage.billableTokens ?? (out.usage.inputTokens + out.usage.outputTokens);
    } catch {
      batch.images.forEach((img) => failed.add(img.index));
    }
  }
  const miss = [...failed].sort((a, b) => a - b);
  const text = [
    `【老板发来的 ${images.length} 张图（看图模型先读过一遍，下面是它看到的；你没有看到原图）】`,
    ...parts,
    miss.length ? `没读成：${miss.map((i) => `图${i}`).join('、')}。说到这几张要照实说没看到，不要猜。` : '',
  ].filter(Boolean).join('\n');
  const observed = { text, tokens };
  await prisma.$transaction(async (tx) => {
    await lockAdvisorMessages(tx, grantId);
    const cur = await tx.advisorMessage.findUnique({ where: { grantId_seq: { grantId, seq } } });
    if (!cur) return;
    const meta = (cur.metaJson ?? {}) as Record<string, unknown>;
    if (meta.observed) return;
    await tx.advisorMessage.update({ where: { id: cur.id }, data: { metaJson: { ...meta, observed } as Prisma.InputJsonValue } });
  });
  return observed;
}

/** 文字附件：每份最多读前 ADVISOR_TEXT_READ_EACH 字，合计 ADVISOR_TEXT_READ_TOTAL 字；截了写明。 */
export function textMaterial(texts: { name: string; text: string }[]): string | null {
  if (!texts.length) return null;
  let left = ADVISOR_TEXT_READ_TOTAL;
  const out: string[] = [];
  texts.forEach((t, i) => {
    const chars = [...t.text];
    const take = Math.max(0, Math.min(ADVISOR_TEXT_READ_EACH, left, chars.length));
    left -= take;
    const head = `【文字附件 ${i + 1}：${t.name}，共 ${chars.length} 字】`;
    if (!take) { out.push(`${head}\n（这一份没有给你看：附件合计超过 ${ADVISOR_TEXT_READ_TOTAL} 字。说到它要照实说没看。）`); return; }
    const cut = take < chars.length ? `\n（只给了你前 ${take} 字，后面 ${chars.length - take} 字没有给你看。说到后面的内容要照实说没看完。）` : '';
    out.push(`${head}\n${chars.slice(0, take).join('')}${cut}`);
  });
  return out.join('\n\n');
}

export interface AttachmentMaterial { text: string | null; imageTokens: number }

/** 这条没带资料时，往前 10 条老板的话里最近一批资料（含长文字附件）：追问也要看得到全文，规则同老对话的 earlierDocRefs。 */
async function earlierDocs(grantId: string, conversationId: string | null, seq: number) {
  const rows = await prisma.advisorMessage.findMany({
    where: { grantId, conversationId, from: 'boss', seq: { lt: seq } }, orderBy: { seq: 'desc' }, take: 10, select: { metaJson: true },
  });
  return rows.map((r) => ({ refs: refsOf(r.metaJson).filter((x) => x.kind === 'knowledge'), texts: textsOf(r.metaJson) }))
    .find((r) => r.refs.length || r.texts.length) ?? null;
}

/** 老板第 seq 条消息带的附件，或前面最近一批资料 → 给参谋看的材料（都没有 text 为 null）。 */
export async function advisorAttachmentMaterial(grantId: string, seq: number): Promise<AttachmentMaterial> {
  const row = await prisma.advisorMessage.findUnique({ where: { grantId_seq: { grantId, seq } } });
  if (!row || row.from !== 'boss') return { text: null, imageTokens: 0 };
  let refs = refsOf(row.metaJson);
  let texts = textsOf(row.metaJson);
  const carried = refs.some((r) => r.kind === 'knowledge') || texts.length ? null : await earlierDocs(grantId, row.conversationId, seq);
  if (carried) { refs = [...refs, ...carried.refs]; texts = carried.texts; }
  if (!refs.length && !texts.length) return { text: null, imageTokens: 0 };
  const g = await prisma.opsPlanGrant.findUnique({ where: { id: grantId }, select: { userId: true, tenantId: true } });
  const who = g?.userId && g.tenantId ? { userId: g.userId, tenantId: g.tenantId } : null;
  const parts: string[] = carried ? ['（下面的资料是老板前面发来的，这条没有重新带。）'] : [];
  let imageTokens = 0;
  if (who) {
    const observed = await observeImages(grantId, seq, row.text, refs, who);
    if (observed) { parts.push(observed.text); imageTokens = observed.tokens; }
    const others = refs.filter((r) => r.kind !== 'image');
    if (others.length) {
      await waitForFreshDocs(who.tenantId, others);
      const r = await resolveReferences(who.tenantId, who.userId, others);
      if (r.lines.length) parts.push(['【老板引用的资料】', ...r.lines].join('\n'));
      if (r.notices.length) parts.push(`（${r.notices.join('；')}）`);
    }
  } else if (refs.length) {
    parts.push('（老板带了附件，但这份方案没有关联到军师账号，附件读不到。照实说。）');
  }
  const t = textMaterial(texts);
  if (t) parts.push(t);
  return { text: parts.join('\n\n') || null, imageTokens };
}
