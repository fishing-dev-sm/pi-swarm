import { randomBytes } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function isMissingError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function abortError(message = "Aborted"): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

export function throwIfAborted(signal: AbortSignal | undefined, message = "Aborted"): void {
  if (signal?.aborted) throw abortError(message);
}

export function combineSignals(...signals: Array<AbortSignal | undefined>): AbortSignal {
  const concrete = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  return concrete.length === 0
    ? new AbortController().signal
    : concrete.length === 1
      ? concrete[0]
      : AbortSignal.any(concrete);
}

export async function abortableSleep(milliseconds: number, signal?: AbortSignal, message = "Aborted"): Promise<void> {
  throwIfAborted(signal, message);
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (error) rejectPromise(error);
      else resolvePromise();
    };
    const timer = setTimeout(() => finish(), milliseconds);
    const onAbort = () => finish(abortError(message));
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

/** Truncate UTF-8 text on a Unicode code-point boundary so multibyte characters never expand into U+FFFD. */
export function truncateUtf8Bytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let bytes = 0;
  let end = 0;
  for (const char of value) {
    const size = Buffer.byteLength(char, "utf8");
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += char.length;
  }
  return value.slice(0, end);
}

export async function writeFileAtomic(
  targetPath: string,
  content: string | Uint8Array,
  options: { mode?: number; mkdir?: boolean; tempPath?: string } = {},
): Promise<void> {
  const mode = options.mode ?? 0o600;
  if (options.mkdir) {
    await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
  }
  const temporary = options.tempPath ?? `${targetPath}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
  try {
    if (typeof content === "string") {
      await writeFile(temporary, content, { encoding: "utf8", mode, flag: "wx" });
    } else {
      await writeFile(temporary, content, { mode, flag: "wx" });
    }
    await rename(temporary, targetPath);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

export function extractJsonCandidates(text: string): string[] {
  const candidates: string[] = [];
  for (const match of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/giu)) {
    const body = match[1]?.trim();
    if (body) candidates.push(body);
  }
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    candidates.push(trimmed);
  } else {
    const firstBrace = text.indexOf("{");
    const lastBrace = text.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      candidates.push(text.slice(firstBrace, lastBrace + 1));
    }
  }
  return candidates;
}

export function pickDefined<T extends object, K extends keyof T>(source: T, keys: readonly K[]): Partial<Pick<T, K>> {
  const out: Partial<Pick<T, K>> = {};
  for (const key of keys) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return out;
}
