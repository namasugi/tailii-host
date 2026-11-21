import { realpath, stat } from "node:fs/promises";
import { gitMainWorktreeRoot } from "../services/gitService.js";
import { standardize } from "../shared/paths.js";
import type { TaskProject } from "./types.js";

const GIT_LOOKUP_TIMEOUT_MS = 1_000;
const PROJECT_LOOKUP_TIMEOUT_MS = 2_500;
const PROJECT_CACHE_MS = 30_000;
const PROJECT_CACHE_LIMIT = 256;

/** 会話が別のフォルダに移っても、枠は登録時に解決したプロジェクトに残す。 */
export async function resolveTaskProject(cwd: string): Promise<TaskProject> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      resolveDirectory(cwd),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("作業フォルダの確認が時間切れ")), PROJECT_LOOKUP_TIMEOUT_MS);
        timeout.unref();
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

async function resolveDirectory(cwd: string): Promise<TaskProject> {
  if (cwd.trim() === "") throw new Error("作業フォルダが空");
  const directory = await realpath(standardize(cwd));
  if (!(await stat(directory)).isDirectory()) throw new Error("作業フォルダを開けない");
  const root = await gitMainWorktreeRoot(directory, GIT_LOOKUP_TIMEOUT_MS);
  return root === null ? { path: directory, kind: "directory" } : { path: await realpath(root), kind: "git" };
}

/** 会話の枠計算では同じ cwd を毎周期 Git に問い合わせない。登録・編集では実在を確認し直す。 */
export function cacheTaskProjects(resolve: typeof resolveTaskProject, now: () => number): typeof resolveTaskProject {
  const entries = new Map<string, { until: number; project: Promise<TaskProject> }>();
  return (cwd) => {
    const entry = entries.get(cwd);
    const at = now();
    if (entry !== undefined && entry.until > at) return entry.project;
    entries.delete(cwd);
    const project = Promise.resolve().then(() => resolve(cwd));
    entries.set(cwd, { until: at + PROJECT_CACHE_MS, project });
    if (entries.size > PROJECT_CACHE_LIMIT) entries.delete(entries.keys().next().value!);
    return project;
  };
}
