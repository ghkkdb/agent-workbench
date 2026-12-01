export type Agent = 'codex' | 'antigravity';
export type Stage = 'plan' | 'implement' | 'review';
export const stages: Stage[] = ['plan', 'implement', 'review'];
export type CredentialKind = 'chatgpt' | 'google' | 'openai-key' | 'gemini-key' | 'gateway-key';
export type Assignments = Partial<Record<Stage, string>>;
export const stageNames: Record<Stage, string> = { plan: '方案', implement: '实现', review: '评审' };
export const agentNames: Record<Agent, string> = { codex: 'Codex', antigravity: 'Antigravity' };
export const defaultProjectId = 'general';
export const credentialNames: Record<CredentialKind, string> = {
  chatgpt: 'ChatGPT 订阅', google: 'Google 账号', 'openai-key': 'OpenAI API Key',
  'gemini-key': 'Gemini API Key', 'gateway-key': '自定义接口 Key',
};

export type HarnessItem = {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  agents: Agent[];
} & (
  { kind: 'skill'; instructions: string }
  | { kind: 'stdio'; command: string; args: string[]; envNames: string[] }
  | { kind: 'http'; url: string; tokenEnv: string }
);
export interface HarnessProfile {
  id: string;
  name: string;
  stages: Partial<Record<Stage, string[]>>;
}
export interface HarnessSnapshot {
  profileName: string;
  items: HarnessItem[];
}
export interface ToolStatus {
  version: string | null;
  connected: boolean;
  account: string | null;
  path: string | null;
  override: string;
  error?: string;
}

export interface Credential {
  id: string;
  kind: CredentialKind;
  name: string;
  enabled: boolean;
  revision: number;
}

export interface ModelProfile {
  id: string;
  name: string;
  agent: Agent;
  credentialId: string | null;
  model: string;
  effort: string | null;
  baseUrl: string | null;
  timeout: number;
  verifiedAt: string | null;
}

export interface ModelChoice {
  id: string;
  name: string;
  efforts: { id: string; name: string }[];
  default: boolean;
}

export interface Template {
  name: string;
  description: string;
  criteria: string;
}

export const defaultTemplates: Template[] = [
  { name: '功能开发', description: '目标与用户场景\n', criteria: '描述可观察到的功能结果和需要覆盖的场景。' },
  { name: '缺陷修复', description: '现象、期望行为与复现步骤\n', criteria: '复现场景得到修复，并验证相关回归。' },
  { name: '重构', description: '需要改进的结构和范围\n', criteria: '保持现有行为，列出验证方式。' },
];

export interface Project {
  id: string;
  name: string;
  description: string;
  root: string;
  gitDir: string;
  source?: 'git' | 'directory';
  baseRef: string;
  buildCommand: string;
  testCommand: string;
  verifyOnBridge?: boolean;
  defaults: Assignments;
  templates: Template[];
  archived: boolean;
  harnessId?: string | null;
  createdAt: string;
}

export type TaskStatus = 'draft' | 'queued' | 'running' | 'permission' | 'plan-approval' | 'acceptance'
  | 'completed' | 'failed' | 'cancelled' | 'interrupted';
export const statusNames: Record<TaskStatus, string> = {
  draft: '草稿', queued: '排队中', running: '执行中', permission: '待工具审批',
  'plan-approval': '待确认方案', acceptance: '待人工验收', completed: '已完成',
  failed: '执行失败', cancelled: '已取消', interrupted: '执行中断',
};

export interface Snapshot extends ModelProfile {
  credentialName: string;
  credentialRevision: number | null;
}

export interface PlanVersion {
  version: number;
  text: string;
  author: string;
  at: string;
  runId?: string;
}

export interface Finding {
  id: string;
  severity: 'high' | 'medium' | 'low';
  location: string;
  impact: string;
  evidence: string;
}

export interface Evidence {
  command: string;
  status: string;
  exitCode?: number;
  output?: string;
}

export interface Review {
  commit: string;
  verdict: 'pass' | 'changes' | 'unclear';
  summary: string;
  findings: Finding[];
  id: string;
  runId?: string;
}

export interface Handoff {
  title: string;
  goal: string;
  criteria: string;
  context: string;
  projectContext: Task['projectContext'];
  baseline: string;
  codeCommit: string;
  checkedOutCommit?: string;
  workspaceDirty?: boolean;
  approvedPlan: PlanVersion | null;
  from: { runId: string; stage: Stage; agent: Agent } | null;
  implementation: string;
  commands: Pick<Evidence, 'command' | 'status' | 'exitCode'>[];
  verification?: Evidence;
  messages?: ChatMessage[];
  rework: Finding[];
  diffPreview?: string;
  preparedAt?: string;
  submittedAt?: string;
}

export interface Task {
  id: string;
  projectId: string;
  title: string;
  description: string;
  criteria: string;
  context: string;
  priority: 'high' | 'normal' | 'low';
  tags: string[];
  overrides: Assignments;
  preferredImplementation?: Agent;
  harnessId?: string | null;
  harness?: Partial<Record<Stage, HarnessSnapshot>>;
  status: TaskStatus;
  stage: Stage | null;
  createdAt: string;
  updatedAt: string;
  baseRef: string | null;
  snapshotRepo?: string;
  baseline: string | null;
  commit: string | null;
  branch: string | null;
  worktree: string | null;
  snapshots: Partial<Record<Stage, Snapshot>>;
  projectContext: Pick<Project, 'description' | 'buildCommand' | 'testCommand' | 'verifyOnBridge'> | null;
  plans: PlanVersion[];
  approvedPlan: number | null;
  implementation: string;
  implementationRunId?: string;
  reviews: Review[];
  rework: Finding[];
  error: string | null;
}

export interface Run {
  id: string;
  taskId: string;
  stage: Stage;
  purpose?: 'verify';
  verifiedCommit?: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  profile: Snapshot;
  startedAt: string;
  finishedAt: string | null;
  evidence: Evidence[];
  error: string | null;
  sessionId: string | null;
  handoff?: Handoff;
  result?: string;
}

export interface WorkEvent {
  id: number;
  taskId: string;
  runId: string | null;
  type: 'state' | 'message' | 'tool' | 'permission' | 'error';
  text: string;
  at: string;
}

export interface ChatMessage {
  id: string;
  text: string;
  at: string;
}

export interface Approval {
  id: string;
  runId: string;
  title: string;
  detail: string;
  allow: boolean;
  status: 'pending' | 'allowed' | 'denied' | 'closed';
}
