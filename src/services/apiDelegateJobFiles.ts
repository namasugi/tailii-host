import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export const API_DELEGATE_JOB_DIGEST = /^[a-f0-9]{64}$/;
export const API_DELEGATE_IMAGE_NAME = /^(api-image-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.(?:png|jpeg|webp)$/;

export function delegateJobDirectory(home = homedir()): string {
  return join(home, ".tailii", "api-delegate-jobs");
}

/** ジョブの生成原本を次の添付に使える。DBやジョブディレクトリ内の他のファイルは認めない。 */
export function isDelegateGeneratedImage(path: string, directory: string): boolean {
  const parent = dirname(path);
  return dirname(parent) === directory && API_DELEGATE_JOB_DIGEST.test(basename(parent)) && API_DELEGATE_IMAGE_NAME.test(basename(path));
}
