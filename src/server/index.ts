import { fileURLToPath } from 'node:url';
import { resolve, join } from 'node:path';
import { mkdir, open, readFile, rm, stat } from 'node:fs/promises';
import { createApp } from './app.ts';
import { message } from './system.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const data = resolve(process.env.WORKBENCH_DATA ?? join(root, '.workbench'));
const staticRoot = join(root, 'dist');
const port = Number(process.env.WORKBENCH_PORT ?? '4380');
const lock = join(data, 'instance.lock');

async function acquireLock(): Promise<void> {
  await mkdir(data, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const file = await open(lock, 'wx');
      try { await file.writeFile(String(process.pid)); } finally { await file.close(); }
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt > 0) throw error;
      const pid = Number(await readFile(lock, 'utf8'));
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('工作台启动锁无效，请检查是否有其他实例正在启动。');
      try { process.kill(pid, 0); } catch (check) {
        if ((check as NodeJS.ErrnoException).code !== 'ESRCH') throw check;
        await rm(lock);
        continue;
      }
      throw new Error('这个数据目录已被另一个工作台实例使用。');
    }
  }
}

try {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('WORKBENCH_PORT 必须是有效端口。');
  if (!await stat(join(staticRoot, 'index.html')).catch(() => null)) throw new Error('请先运行 npm run build。');
  await acquireLock();
  try {
    const { app } = await createApp({ data, staticRoot });
    const address = await app.listen({ host: '127.0.0.1', port });
    console.log(`接力工作台已启动。 ${address}`);
    const close = async () => {
      await app.close();
      await rm(lock, { force: true });
    };
    process.once('SIGINT', () => { void close(); });
    process.once('SIGTERM', () => { void close(); });
  } catch (error) {
    await rm(lock, { force: true });
    throw error;
  }
} catch (error) {
  console.error(message(error));
  process.exitCode = 1;
}
