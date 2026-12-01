import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { stages, stageNames, agentNames, type Agent, type HarnessItem, type HarnessSnapshot, type Stage } from '../shared.ts';
import type { Store } from './store.ts';
import { cleanEnvironment, Problem } from './system.ts';

const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,99}$/);
const base = {
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(1000),
  enabled: z.boolean(),
  agents: z.array(z.enum(['codex', 'antigravity'])).min(1).max(2),
};
const input = z.discriminatedUnion('kind', [
  z.object({ ...base, kind: z.literal('skill'), instructions: z.string().trim().min(1).max(24_000) }),
  z.object({ ...base, kind: z.literal('stdio'), command: z.string().trim().min(1).max(1024),
    args: z.array(z.string().max(2048)).max(24), envNames: z.array(envName).max(12) }),
  z.object({ ...base, kind: z.literal('http'), url: z.string().trim().max(2000),
    tokenEnv: z.union([z.literal(''), envName]) }),
]);

export function harnessItem(raw: unknown, id: string = randomUUID()): HarnessItem {
  const item = input.parse(raw);
  if (item.kind === 'stdio' && /[\r\n\0]|^[-]/.test(item.command)) throw new Problem(422, '请填写可执行文件，参数在下方逐项输入。');
  if (item.kind === 'http') {
    const url = URL.canParse(item.url) ? new URL(item.url) : null;
    if (!url || url.username || url.password || url.search || url.hash || (url.protocol !== 'https:'
      && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) {
      throw new Problem(422, '请输入 HTTPS 或本机 HTTP MCP 地址。凭证使用环境变量填写。');
    }
  }
  return { ...item, id, agents: [...new Set(item.agents)] };
}

export const profileInput = z.object({
  name: z.string().trim().min(1).max(120),
  stages: z.object({ plan: z.array(z.uuid()).max(8).optional(), implement: z.array(z.uuid()).max(8).optional(),
    review: z.array(z.uuid()).max(8).optional() }),
});

export function selectHarness(store: Store, value: string | null | undefined, agents: Record<Stage, Agent>) {
  if (!value) return {};
  const profile = store.get('harnessProfiles', value);
  if (!profile) throw new Problem(422, '所选工具配置已不存在。');
  const snapshots: Partial<Record<Stage, HarnessSnapshot>> = {};
  for (const stage of stages) {
    const items = [...new Set(profile.stages[stage])].map(id => {
      const item = store.get('harnessItems', id);
      if (!item?.enabled) throw new Problem(422, `${stageNames[stage]}阶段包含未启用的工具「${item?.name ?? '未知工具'}」。`);
      if (!item.agents.includes(agents[stage])) {
        throw new Problem(422, `「${item.name}」不适用于${stageNames[stage]}阶段的 ${agentNames[agents[stage]]}。`);
      }
      return item;
    });
    if (items.length) snapshots[stage] = { profileName: profile.name, items };
  }
  return snapshots;
}

export function mcpName(item: HarnessItem): string {
  return `relay_${item.id.replace(/-/g, '')}`;
}

export function mcpEnv(item: HarnessItem): Record<string, string> {
  const env = cleanEnvironment();
  const names = item.kind === 'stdio' ? item.envNames : item.kind === 'http' && item.tokenEnv ? [item.tokenEnv] : [];
  return Object.fromEntries(names.map(name => {
    const value = env[name];
    if (!value) throw new Problem(422, `「${item.name}」需要本机环境变量 ${name}。`);
    return [name, value];
  }));
}

export function skillContext(items: HarnessItem[]): string {
  return items.map(item => item.kind === 'skill'
    ? `【Skill：${item.name}】\n${item.instructions}\n【Skill 结束】`
    : `MCP「${item.name}」的调用标识为 ${mcpName(item)}。`).join('\n\n');
}
