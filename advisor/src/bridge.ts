// advisor 碰军师业务代码的唯一入口。只有活动（activities.ts）和 worker 启动代码能 import 这里；流程代码（workflows.ts）不能，
// 它跑在 Temporal 的确定性沙箱里，不许碰数据库、文件和时间。
//
// 为什么能直接 import ../server/src：开发和测试用 tsx 跑源码；线上 npm run build 把这些引用改指 ../server/dist（接口进程同一份编译结果，
// 见 scripts/build.mjs）。两种情况 Node 都按「被 import 的文件所在位置」找依赖，所以 server 代码里的 `zod`、`@prisma/client`
// 解析到 server/node_modules（zod 3、同一份 Prisma Client），advisor 自己的代码解析到 advisor/node_modules（zod 4、Agents SDK）。
// 前提：server 先装好依赖、跑过 prisma generate（线上还要先 npm run build）。
export { prisma } from '../../server/src/db.js';
export { now, dateKey } from '../../server/src/services/clock.js';
export * as board from '../../server/src/services/advisorBoard.js';
export { advisorGrantList, advisorLimits } from '../../server/src/services/advisorFlag.js';
export { ORDER_SELECT, OpsPlanError, grantTasks, isOpen, snapshotOf, type OrderRow, type StoredTopic } from '../../server/src/services/opsPlanGrant.js';
export { checkTopic, draftTopics, writeTopics, bossSaid } from '../../server/src/services/opsTopics.js';
export { applyWeekAdjustments, generateWeekReview, weekReviewView } from '../../server/src/services/opsWeekly.js';
export { bizRows } from '../../server/src/services/opsBiz.js';
export { bizItemDef } from '../../server/src/data/businessProfile.js';
export { queueRegistrationsQuietly } from '../../server/src/services/opsRegister.js';
export { advisorSettings, permOf } from '../../server/src/services/opsTeam.js';
export { itemOrEmpty, profileSnapshot, profileExtras, profileNotes, rememberFromChat, putChatValue, putUserValue } from '../../server/src/services/businessProfile.js';
export { libraryPassages } from '../../server/src/services/bizLibraryView.js';
export { readOnboardingState } from '../../server/src/services/bizOnboarding.js';
export { gatherEvidence, missingOf } from '../../server/src/services/opsDiagnosis.js';
export { addDays, weekOf } from '../../server/src/services/opsSchedule.js';
export { resolveRoute } from '../../server/src/services/aiRoutes.js';
export { recordTokenUsage } from '../../server/src/services/usage.js';
export { advisorAttachmentMaterial } from '../../server/src/services/advisorAttachments.js';
export * from '../../server/src/data/advisorRuntime.js';
