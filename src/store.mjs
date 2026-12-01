import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_PREFERENCES } from './picker-engine.mjs';

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

async function writeJson(path, value) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(value, null, 2) + '\n', 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, path);
  } finally {
    await unlink(temp).catch(() => {});
  }
}

export { newPlayer, publicPlayer, rebuildCounts } from '../public/player-state.mjs';

export async function createStore(dataDir) {
  await mkdir(dataDir, { recursive: true });
  const storePath = join(dataDir, 'store.json');
  const cachePath = join(dataDir, 'encyclopedia-cache.json');
  const [saved, savedCatalog] = await Promise.all([
    readJson(storePath, { version: 1, players: [], preferences: { ...DEFAULT_PREFERENCES }, history: [] }),
    readJson(cachePath, null).catch(error => {
      if (error instanceof SyntaxError) return null;
      throw error;
    }),
  ]);
  if (!Array.isArray(saved?.players) || !Array.isArray(saved.history)) throw new Error('data/store.json 格式无效');
  let state = saved;
  let catalog = Array.isArray(savedCatalog?.ships) ? savedCatalog : null;
  let queue = Promise.resolve();

  return {
    get state() { return state; },
    get catalog() { return catalog; },
    update(change) {
      const task = queue.then(async () => {
        const updated = structuredClone(state);
        const result = change(updated);
        await writeJson(storePath, updated);
        state = updated;
        return result;
      });
      queue = task.catch(() => {});
      return task;
    },
    async saveCatalog(value) {
      await writeJson(cachePath, value);
      catalog = value;
    },
  };
}
