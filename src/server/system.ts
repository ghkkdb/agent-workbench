import { spawn } from 'node:child_process';
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

export class Problem extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface ProcessResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function cleanEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(OPENAI_API_KEY|OPENAI_BASE_URL|GEMINI_API_KEY|GOOGLE_API_KEY|CODEX_API_KEY|AGY_ADC_AUTH|AGY_LLM_GATEWAY_.*|WORKBENCH_PROVIDER_KEY)$/i.test(key)));
}

export function scrub(value: string, secret?: string): string {
  const raw = secret ? value.split(secret).join('[已隐藏]') : value;
  return raw.replace(/\b(?:sk-(?:proj-)?[\w-]{16,}|AIza[\w-]{20,}|gh[pousr]_[\w]{20,})\b/g, '[已隐藏]')
    .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1[已隐藏]@')
    .replace(/(\bBearer\s+)[\w.~-]{12,}/gi, '$1[已隐藏]');
}

export function message(error: unknown): string {
  return scrub(error instanceof Error ? error.message : String(error)).slice(0, 4000);
}

export function processResult(file: string, args: string[], options: {
  cwd?: string; env?: NodeJS.ProcessEnv; input?: string; timeout?: number; limit?: number; signal?: AbortSignal;
} = {}): Promise<ProcessResult> {
  return new Promise((resolveResult, reject) => {
    options.signal?.throwIfAborted();
    const isolatedGroup = Boolean(options.signal) && process.platform !== 'win32';
    const child = spawn(file, args, { cwd: options.cwd, env: options.env ?? cleanEnvironment(),
      windowsHide: true, shell: false, detached: isolatedGroup });
    const limit = options.limit ?? 1_048_576;
    let stdout = '';
    let stderr = '';
    let stopped: unknown;
    const stop = (reason: unknown) => {
      stopped ??= reason;
      if (isolatedGroup && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 进程组已经退出。 */ }
      } else terminate(child.pid);
      if (!options.signal) reject(reason);
    };
    const abort = () => stop(options.signal?.reason);
    const timer = setTimeout(() => stop(new Problem(504, '本机命令执行超时。')), options.timeout ?? 30_000);
    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
    };
    options.signal?.addEventListener('abort', abort, { once: true });
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout = (stdout + chunk).slice(0, limit); });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(0, limit); });
    child.stdin.on('error', () => {});
    child.on('error', error => { cleanup(); reject(error); });
    child.on('close', code => {
      cleanup();
      if (stopped) reject(stopped);
      else resolveResult({ code: code ?? -1, stdout, stderr });
    });
    child.stdin.end(options.input);
  });
}

export function terminate(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    killer.on('error', () => {});
    killer.unref();
    return;
  }
  try { process.kill(pid, 'SIGTERM'); } catch { /* 进程已经退出。 */ }
}

export async function git(cwd: string, args: string[], options: { timeout?: number; limit?: number } = {}): Promise<string> {
  const env = { ...cleanEnvironment(), GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' };
  for (const name of Object.keys(env)) {
    if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG.*)$/i.test(name)) {
      delete env[name as keyof typeof env];
    }
  }
  const result = await processResult('git', ['--no-pager', ...args], { cwd, env, ...options });
  if (result.code !== 0) throw new Problem(422, `Git 操作失败。 ${scrub(result.stderr || result.stdout).trim().slice(0, 1800)}`);
  return result.stdout;
}

export async function projectFolder(path: string): Promise<{ root: string; gitDir: string }> {
  if (!isAbsolute(path)) throw new Problem(422, '请输入本地文件夹的绝对路径。');
  const dir = await realpath(path).catch(() => { throw new Problem(422, '找不到该目录。'); });
  if (!(await stat(dir)).isDirectory()) throw new Problem(422, '请选择文件夹。');
  let top: string;
  try {
    top = await git(dir, ['rev-parse', '--show-toplevel']);
  } catch (error) {
    if (error instanceof Problem && error.status === 422 && /not a git repository/i.test(error.message)) {
      return { root: dir, gitDir: '' };
    }
    throw error;
  }
  const root = await realpath(top.trim());
  const gitDir = await realpath((await git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim());
  return { root, gitDir };
}

export async function branches(root: string): Promise<string[]> {
  const output = await git(root, ['for-each-ref', '--format=%(refname) %(symref)', 'refs/heads', 'refs/remotes']);
  return output.trim().split(/\r?\n/).filter(Boolean).filter(line => !line.trim().includes(' ')).map(line => line.trim());
}

export async function resolveBase(root: string, ref: string): Promise<string> {
  if (!(await branches(root)).includes(ref)) throw new Problem(422, '基线分支已不存在，请选择可用分支。');
  return (await git(root, ['rev-parse', '--verify', `${ref}^{commit}`])).trim();
}

export async function clone(root: string, remote: string, destination: string): Promise<void> {
  if (!isAbsolute(destination)) throw new Problem(422, '请输入克隆目标的绝对路径。');
  const url = URL.canParse(remote) ? new URL(remote) : null;
  const allowed = (url && ['https:', 'ssh:'].includes(url.protocol) && url.hostname && !url.password
    && !url.search && !url.hash && (url.protocol !== 'https:' || !url.username))
    || /^[\w.-]+@[\w.-]+:[\w./~%-]+$/.test(remote);
  if (!allowed) throw new Problem(422, '请输入不含密码或访问令牌的 HTTPS 或 SSH 仓库地址。');
  const output = resolve(destination);
  if (await stat(output).catch(() => null)) throw new Problem(409, '克隆目标已经存在，请填写新目录。');
  await git(root, ['clone', '--', remote, output], { timeout: 180_000 });
}

const dpapiScript = `$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$inputBytes = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
$outputBytes = [Security.Cryptography.ProtectedData]::{operation}($inputBytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($outputBytes))`;

export class Vault {
  private root: string;

  constructor(root: string) {
    this.root = root;
  }

  async write(id: string, revision: number, value: string): Promise<void> {
    const encoded = await this.convert('Protect', Buffer.from(value, 'utf8').toString('base64'));
    await mkdir(this.root, { recursive: true });
    await writeFile(join(this.root, `${id}-${revision}.bin`), Buffer.from(encoded, 'base64'), { flag: 'wx', mode: 0o600 });
  }

  async read(id: string, revision: number): Promise<string> {
    const file = await readFile(join(this.root, `${id}-${revision}.bin`));
    return Buffer.from(await this.convert('Unprotect', file.toString('base64')), 'base64').toString('utf8');
  }

  private async convert(operation: 'Protect' | 'Unprotect', input: string): Promise<string> {
    if (process.platform !== 'win32') throw new Problem(501, 'API Key 的加密存储需要 Windows DPAPI。');
    const result = await processResult('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', dpapiScript.replace('{operation}', operation)], { input });
    if (result.code !== 0 || !result.stdout.trim()) throw new Problem(500, 'Windows 凭证加密或解密失败。');
    return result.stdout.trim();
  }
}
