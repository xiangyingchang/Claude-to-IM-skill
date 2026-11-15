import fs from 'node:fs';
import path from 'node:path';

export interface UnsafeSkillPath { entry: string; target: string }

/** Resolve symlink chains without ever stat'ing inside a protected directory. */
export function findProtectedSkillPaths(home: string): UnsafeSkillPath[] {
  const homes = new Set([path.resolve(home)]);
  try { homes.add(fs.realpathSync(home)); } catch { /* nonexistent test home */ }
  const protectedRoots = [...homes].flatMap((base) => [
    'Documents', 'Desktop', 'Downloads', 'Library/CloudStorage', 'Library/Mobile Documents',
  ].map((p) => path.resolve(base, p)));
  const protectedPath = (p: string) => protectedRoots.some((root) => p === root || p.startsWith(root + path.sep));
  const resolve = (input: string, depth = 0): string => {
    const full = path.resolve(input);
    if (protectedPath(full) || depth >= 40) return full;
    const parts = full.split(path.sep).filter(Boolean);
    let current = path.parse(full).root;
    for (let i = 0; i < parts.length; i++) {
      current = path.join(current, parts[i]);
      if (protectedPath(current)) return full;
      try {
        if (fs.lstatSync(current).isSymbolicLink()) {
          const dest = fs.readlinkSync(current);
          return resolve(path.resolve(path.dirname(current), dest, ...parts.slice(i + 1)), depth + 1);
        }
      } catch { return full; }
    }
    return full;
  };
  const issues: UnsafeSkillPath[] = [];
  for (const kind of ['skills', 'commands', 'agents']) {
    const dir = path.join(home, '.claude', kind);
    const rootTarget = resolve(dir);
    if (protectedPath(rootTarget)) { issues.push({ entry: dir, target: rootTarget }); continue; }
    let entries: string[];
    try { entries = fs.readdirSync(dir); } catch { continue; }
    for (const name of entries) {
      const entry = path.join(dir, name);
      const target = resolve(entry);
      if (protectedPath(target)) issues.push({ entry, target });
    }
  }
  return issues;
}

export function assertBackgroundSkillPathsSafe(): void {
  if (process.platform !== 'darwin') return;
  const home = process.env.HOME;
  if (!home) return;
  const issues = findProtectedSkillPaths(home);
  if (issues.length === 0) return;
  throw new Error(
    'Claude 启动已停止：技能或命令指向 macOS 受保护目录，后台读取可能挂起。' +
    '请将其复制到非受保护目录后更新链接，不需要授予整个服务完全磁盘访问权限。\n' +
    issues.map(({ entry, target }) => `${entry} -> ${target}`).join('\n'),
  );
}
