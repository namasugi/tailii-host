import { randomBytes, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export function opsOwner(): number {
  const uid = process.getuid?.();
  if (uid === undefined || uid !== process.geteuid?.()) throw new Error("ops requires an OS user account");
  return uid;
}

export function opsDirectory(): string {
  return path.join(os.homedir(), ".tailii", "ops");
}

function checkPrivateDirectory(directory: string): void {
  const parent = fs.statSync(path.dirname(directory));
  if (!parent.isDirectory() || (parent.uid !== 0 && parent.uid !== opsOwner()) ||
      ((parent.mode & 0o022) !== 0 && (parent.mode & 0o1000) === 0)) {
    throw new Error("ops requires a trusted parent directory");
  }
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== opsOwner() || (stat.mode & 0o777) !== 0o700) {
    throw new Error("ops requires a private directory owned by the host user");
  }
}

export function ensureOpsDirectory(directory: string): void {
  const absolute = path.resolve(directory);
  const firstCreated = fs.mkdirSync(absolute, { recursive: true, mode: 0o700 });
  checkPrivateDirectory(absolute);
  if (firstCreated === undefined) return;
  // 台帳ファイルだけでなく、新規ディレクトリへのリンクも適用前に永続化する。
  const ancestor = path.dirname(firstCreated);
  for (let parent = path.dirname(absolute); ; parent = path.dirname(parent)) {
    syncDirectory(parent);
    if (parent === ancestor) break;
  }
}

function syncDirectory(directory: string): void {
  const fd = fs.openSync(directory, "r");
  try { fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}

export function writeOpsFile(file: string, data: string): void {
  const temporary = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
      fs.writeFileSync(fd, data, "utf8");
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
    syncDirectory(path.dirname(file));
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function readOpsToken(directory = opsDirectory()): string {
  checkPrivateDirectory(directory);
  const fd = fs.openSync(path.join(directory, "auth"), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== opsOwner() || (stat.mode & 0o777) !== 0o600 || stat.size !== 64) {
      throw new Error("invalid ops credential file");
    }
    const token = fs.readFileSync(fd, "utf8");
    if (!/^[a-f0-9]{64}$/u.test(token)) throw new Error("invalid ops credential");
    return token;
  } finally { fs.closeSync(fd); }
}

export function setupOpsToken(directory = opsDirectory()): string {
  ensureOpsDirectory(directory);
  const token = randomBytes(32).toString("hex");
  writeOpsFile(path.join(directory, "auth"), token);
  return token;
}

export function isOpsToken(candidate: unknown, expected: string): boolean {
  return typeof candidate === "string" && /^[a-f0-9]{64}$/u.test(candidate) &&
    timingSafeEqual(Buffer.from(candidate, "hex"), Buffer.from(expected, "hex"));
}
