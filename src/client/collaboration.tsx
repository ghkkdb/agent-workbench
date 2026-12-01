import { useEffect, useRef, useState } from 'react';
import { ArrowUp, Check, ClipboardCheck, FlaskConical, Folder, GitCommitHorizontal, MessageCircle, RotateCcw, ShieldCheck, Sparkles, Terminal, Workflow } from 'lucide-react';
import { agentNames, defaultProjectId, stageNames, type Agent, type Approval, type Assignments, type ChatMessage, type HarnessProfile, type ModelProfile, type Project, type Run, type Task } from '../shared.ts';
import { HarnessSelect } from './harness.tsx';
import { api, AssignFields, Button, Field, formatTime, Notice, Select, useAction } from './ui.tsx';

export function ComposeTask({ projects, projectId, models, harnessProfiles, refresh }: {
  projects: Project[]; projectId?: string; models: ModelProfile[]; harnessProfiles: HarnessProfile[]; refresh: () => Promise<void>;
}) {
  const available = projects.filter(item => !item.archived);
  const [project, setProject] = useState(projectId ?? defaultProjectId);
  const [goal, setGoal] = useState('');
  const [criteria, setCriteria] = useState('');
  const [implementer, setImplementer] = useState<Agent>('codex');
  const [overrides, setOverrides] = useState<Assignments>({});
  const [harnessId, setHarnessId] = useState<string | null | undefined>();
  const [draft, setDraft] = useState<Task>();
  const action = useAction();
  const selected = available.find(item => item.id === project);
  return <div className="collaboration-start">
    <div className="chat-welcome"><span className="chat-welcome-icon"><MessageCircle size={25} /></span>
      <h1>今天一起做什么？</h1>
      <p>在同一间聊天室里，由 Codex 和 Antigravity 接力完成任务。</p>
    </div>
    <form className="panel collaboration-compose" onSubmit={event => { event.preventDefault(); void action.act(async () => {
      const input = { title: goal.trim().split(/\r?\n/)[0].slice(0, 90), description: goal, criteria, context: '',
        priority: 'normal', tags: [], overrides, harnessId, preferredImplementation: implementer };
      const current = draft?.projectId === project
        ? await api<Task>(`/tasks/${draft.id}`, 'PUT', input)
        : await api<Task>(`/projects/${project}/tasks`, 'POST', input);
      setDraft(current);
      await api(`/tasks/${current.id}/publish`, 'POST');
      await refresh();
      location.hash = `#/task/${current.id}`;
    }); }}>
      <textarea aria-label="任务目标" className="chat-input" required maxLength={24_000} rows={3} value={goal} onChange={event => setGoal(event.target.value)}
        placeholder="告诉团队你想完成什么…" />
      <textarea aria-label="验收标准" className="chat-input chat-criteria-input" required maxLength={24_000} rows={2} value={criteria}
        onChange={event => setCriteria(event.target.value)} placeholder="怎么判断任务完成了？填写验收标准…" />
      <details className="chat-settings"><summary>协作配置</summary>
        <Field label="默认实现工具"><Select value={implementer} onChange={event => setImplementer(event.target.value as Agent)}>
          <option value="codex">Codex 实现 · Antigravity 方案与评审</option>
          <option value="antigravity">Antigravity 实现 · Codex 方案与评审</option>
        </Select></Field>
        <AssignFields values={overrides} onChange={setOverrides} models={models} label="使用项目或工作台配置" />
        <HarnessSelect profiles={harnessProfiles} value={harnessId} change={setHarnessId} inherited="继承项目工具配置" />
      </details>
      <Notice error={action.error} />
      <div className="conversation-actions">
        <span><Folder size={15} /><Select aria-label="项目" value={project} onChange={event => setProject(event.target.value)}>
          {available.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </Select></span>
        {draft && action.error && <a className="button button-quiet" href={`#/task/${draft.id}`}>打开已保存草稿</a>}
        <Button type="submit" variant="primary" disabled={action.busy || !selected || !goal.trim() || !criteria.trim()}>
          <ArrowUp size={16} />{action.busy ? '正在发起' : '发送任务'}</Button>
      </div>
    </form>
  </div>;
}

const runStatus = { queued: '排队中', running: '执行中', completed: '已完成', failed: '执行失败', cancelled: '已取消', interrupted: '已中断' };

export function TaskConversation({ task, runs, messages, approvals, busy, submit, editPlan, openArtifact }: {
  task: Task; runs: Run[]; messages: ChatMessage[]; approvals: Approval[]; busy: boolean;
  submit: (action: string, body?: unknown) => Promise<boolean>;
  editPlan: () => void;
  openArtifact: (tab: 'plans' | 'code' | 'review') => void;
}) {
  const [notes, setNotes] = useState('');
  const stream = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const plan = task.plans.at(-1);
  const review = task.reviews.at(-1);
  const awaitingPlan = task.status === 'plan-approval' && plan;
  const awaitingReview = task.status === 'acceptance' && review;
  const latest = runs.at(-1);
  const failedTest = task.status === 'failed' && latest?.purpose === 'verify' && (latest.evidence[0]?.exitCode ?? 0) !== 0;
  const editable = task.status !== 'draft' && task.status !== 'completed';
  const timeline = [
    ...runs.map(run => ({ at: run.finishedAt ?? run.startedAt, run, message: undefined })),
    ...messages.map(message => ({ at: message.at, run: undefined, message })),
  ].sort((left, right) => left.at.localeCompare(right.at));
  useEffect(() => {
    const area = stream.current;
    if (follow.current && area) area.scrollTop = area.scrollHeight;
  }, [runs.length, latest?.status, messages.length, approvals.length, task.status]);
  const userReplies = new Set<string>();
  return <section className="task-conversation" aria-label="任务协作对话">
    <div className="chat-scroll" ref={stream} onScroll={event => {
      const area = event.currentTarget;
      follow.current = area.scrollHeight - area.clientHeight - area.scrollTop < 90;
    }}>
    <div className="conversation-user">
      <div className="conversation-label"><strong>你</strong><time>{formatTime(task.createdAt)}</time></div>
      <p className="prose-text">{task.description || task.title}</p>
      {task.criteria && <div className="conversation-criteria"><strong>验收标准</strong><p className="prose-text">{task.criteria}</p></div>}
      {task.context && <div className="conversation-criteria"><strong>补充上下文</strong><p className="prose-text">{task.context}</p></div>}
    </div>
    <div className="conversation-stream" aria-live="polite">
      {timeline.map(({ run, message }) => {
        if (message) return <article className="conversation-user" key={message.id}>
          <div className="conversation-label"><strong>你</strong><time>{formatTime(message.at)}</time></div>
          <div className="prose-text">{message.text}</div>
        </article>;
        if (run.purpose === 'verify') return <article className="chat-system" key={run.id}>
          <FlaskConical size={16} /><div><strong>工作台 · 独立验证</strong> · {run.evidence[0]?.status ?? runStatus[run.status]}
            {run.error && <p>{run.error}</p>}</div>
          <Button variant="quiet" onClick={() => openArtifact('code')}>测试记录</Button>
        </article>;
        const handoff = run.handoff;
        const approved = task.plans.find(item => item.runId === run.id);
        const assessed = task.reviews.find(item => item.runId === run.id);
        const output = run.stage === 'review' ? assessed?.summary ?? run.result
          : run.result ?? approved?.text;
        const sentPlan = run.stage === 'implement' && !handoff?.rework.length ? handoff?.approvedPlan : undefined;
        const planKey = sentPlan ? `plan-${sentPlan.version}` : '';
        const reworkKey = handoff?.rework.length ? `rework-${handoff.rework.map(item => item.id).join('-')}` : '';
        const userReplyKey = planKey || reworkKey;
        const firstReply = Boolean(userReplyKey && !userReplies.has(userReplyKey));
        if (userReplyKey) userReplies.add(userReplyKey);
        return <article className="conversation-step" key={run.id}>
          {firstReply && <div className="conversation-user">
            <div className="conversation-label"><strong>你</strong><span>{sentPlan ? '确认了方案' : '发起了返工'}</span></div>
            {sentPlan ? <details><summary>已确认版本 {sentPlan.version}</summary><div className="prose-text">{sentPlan.text}</div></details>
              : handoff?.rework.map(item => <p className="prose-text" key={item.id}>{item.impact}</p>)}
          </div>}
          {handoff && <details className="record conversation-handoff">
            <summary><Workflow size={17} /><span>{handoff.from ? agentNames[handoff.from.agent] : '任务记录'} 交接给 {agentNames[run.profile.agent]}</span>
              <span className="tag">{handoff.submittedAt ? '已交接' : handoff.preparedAt ? '已准备' : '待交接'}</span></summary>
            <dl>
              <dt>目标</dt><dd className="prose-text">{handoff.goal}</dd>
              <dt>验收标准</dt><dd className="prose-text">{handoff.criteria}</dd>
              <dt>已确认方案</dt><dd>{handoff.approvedPlan ? <details><summary>版本 {handoff.approvedPlan.version}</summary>
                <div className="prose-text">{handoff.approvedPlan.text}</div></details> : '等待方案确认'}</dd>
              <dt>交接提交</dt><dd><code>{handoff.codeCommit}</code></dd>
              {handoff.checkedOutCommit && handoff.checkedOutCommit !== handoff.codeCommit &&
                <><dt>实际检出提交</dt><dd><code>{handoff.checkedOutCommit}</code></dd></>}
              {handoff.workspaceDirty && <><dt>任务目录</dt><dd>含上次保留的未提交修改。</dd></>}
              {!!handoff.rework.length && <><dt>返工意见</dt><dd>{handoff.rework.map(item => <p key={item.id}>{item.impact}</p>)}</dd></>}
              {handoff.implementation && <><dt>上一步的实现说明</dt><dd className="prose-text">{handoff.implementation}</dd></>}
              {run.sessionId && <><dt>独立会话</dt><dd><code>{run.sessionId}</code></dd></>}
              {handoff.submittedAt && <><dt>交接时间</dt><dd>{formatTime(handoff.submittedAt)}</dd></>}
            </dl>
          </details>}
          <div className={`conversation-agent agent-${run.profile.agent}`}>
            <span className="chat-avatar">{run.profile.agent === 'codex' ? <Terminal size={17} /> : <Sparkles size={17} />}</span>
            <div className="conversation-stage">
            <div className="conversation-label"><strong>{agentNames[run.profile.agent]}</strong><span>{stageNames[run.stage]}</span>
              <time>{formatTime(run.finishedAt ?? run.startedAt)}</time></div>
            {output ? <div className="prose-text">{output.length > 900 ? `${output.slice(0, 900)}…` : output}</div>
              : !run.error && <p className={run.status === 'running' ? 'chat-typing' : 'muted'}>{runStatus[run.status]}</p>}
            {!!assessed?.findings.length && <ul>{assessed.findings.map(item => <li key={item.id}>{item.location} · {item.impact}</li>)}</ul>}
            {run.error && <Notice error={run.error} />}
            {output && <Button variant="quiet" className="chat-artifact-link"
              onClick={() => openArtifact(run.stage === 'plan' ? 'plans' : run.stage === 'implement' ? 'code' : 'review')}>
              {run.stage === 'plan' ? '打开方案' : run.stage === 'implement' ? '查看代码与测试' : '打开评审'}
            </Button>}
            </div>
          </div>
        </article>;
      })}
      {approvals.map(item => <article className="chat-approval" key={item.id}>
        <div className="conversation-label"><ShieldCheck size={17} /><strong>工具请求权限</strong></div>
        <p className="chat-command-preview"><code>{item.title.length > 180 ? `${item.title.slice(0, 180)}…` : item.title}</code></p>
        <details><summary>查看请求详情</summary><pre>{item.title}{'\n'}{item.detail}</pre></details>
        <div className="conversation-actions"><Button disabled={busy} onClick={() => void submit(`approvals/${item.id}`, { allow: false })}>拒绝</Button>
          {item.allow && <Button variant="primary" disabled={busy} onClick={() => void submit(`approvals/${item.id}`, { allow: true })}>允许本次</Button>}</div>
      </article>)}
      {task.status === 'completed' && <div className="chat-system"><GitCommitHorizontal size={17} />已验收 <code>{task.commit}</code></div>}
    </div>
    </div>
    {editable && <form className="panel conversation-reply" onSubmit={event => {
      event.preventDefault();
      const text = notes.trim();
      if (text) {
        follow.current = true;
        void submit('messages', { text }).then(ok => { if (ok) setNotes(''); });
      }
    }}>
      <textarea className="chat-input" aria-label="协作补充" rows={2} maxLength={8000} value={notes} onChange={event => setNotes(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing && !busy) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }} placeholder="补充说明，交给下一阶段…" />
      <div className="conversation-actions">
        {awaitingPlan && <>
          <Button onClick={editPlan}>编辑方案</Button>
          <Button disabled={busy} onClick={() => {
            const text = notes.trim();
            const approved = text ? `${awaitingPlan.text}\n\n用户确认补充\n${text}` : awaitingPlan.text;
            void submit('approve', { plan: approved, version: awaitingPlan.version }).then(ok => { if (ok) setNotes(''); });
          }}><Check size={16} />确认并交接</Button>
        </>}
        {awaitingReview && <>
          <Button disabled={busy || !notes.trim()} onClick={() => void submit('rework',
            { reviewId: awaitingReview.id, findings: [], notes: notes.trim() }).then(ok => { if (ok) setNotes(''); })}>
            <RotateCcw size={16} />发起返工</Button>
          <Button disabled={busy} onClick={() => void submit('accept', { reviewId: awaitingReview.id })}>
            <ClipboardCheck size={16} />通过验收</Button>
        </>}
        {failedTest && <Button disabled={busy} onClick={() => void submit('fix-verification')}><RotateCcw size={16} />交回实现者</Button>}
        <Button type="submit" variant="primary" disabled={busy || !notes.trim()}><ArrowUp size={16} />发送</Button>
      </div>
    </form>}
  </section>;
}
