import { readdir, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
import { agentNames, type Agent } from '../shared.ts';
import { Problem, processResult } from './system.ts';

export async function installedTool(agent: Agent, saved = '', env = process.env): Promise<{ path: string; version: string }> {
  const windows = process.platform === 'win32';
  const name = agent === 'codex' ? 'codex' : 'agy';
  const binary = windows ? `${name}.exe` : name;
  const override = saved || env[agent === 'codex' ? 'WORKBENCH_CODEX' : 'WORKBENCH_AGY'] || '';
  const pathVariable = Object.keys(env).find(value => value.toLowerCase() === 'path');
  const pathCandidates = (pathVariable ? env[pathVariable] ?? '' : '').split(delimiter).map(value => value.replace(/^"|"$/g, ''))
    .filter(value => isAbsolute(value)).map(value => join(value, binary));
  const candidates = override ? [override] : [...pathCandidates];
  if (!override && windows) {
    const local = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    if (agent === 'codex') {
      const root = join(local, 'OpenAI', 'Codex', 'bin');
      candidates.push(join(root, binary));
      const children = await readdir(root, { withFileTypes: true }).catch(() => []);
      const paths = children.filter(entry => entry.isDirectory()).map(entry => join(root, entry.name, binary));
      const versions = await Promise.all(paths.map(async path => ({ path, time: (await stat(path).catch(() => null))?.mtimeMs ?? 0 })));
      candidates.push(...versions.sort((a, b) => b.time - a.time).map(entry => entry.path));
    } else candidates.push(join(local, 'agy', 'bin', binary));
  }
  let found = false;
  for (const path of new Set(candidates)) {
    if (!isAbsolute(path) || (windows && !path.toLowerCase().endsWith('.exe'))) continue;
    if (!(await stat(path).catch(() => null))?.isFile()) continue;
    found = true;
    const result = await processResult(path, ['--version'], { timeout: 5000 }).catch(() => null);
    if (result?.code === 0 && result.stdout.trim()) return { path, version: result.stdout.trim() };
  }
  const agentLabel = agentNames[agent];
  throw new Problem(422, found ? `找到了 ${agentLabel}，但无法运行。请检查页面中的可执行文件路径和本机权限。`
    : `未找到 ${agentLabel} CLI。请安装工具，或在此填写 ${binary} 的绝对路径。`);
}
