import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname } from "node:path";

const MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".bmp": "image/bmp" };
const EXT_BY_MIME: Record<string, string> = { "video/mp4": ".mp4", "video/webm": ".webm", "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif" };

export const isUrl = (s: string) => /^https?:\/\//i.test(s);

export function dataUrl(path: string): string {
  const mime = MIME[extname(path).toLowerCase()] ?? "image/png";
  return `data:${mime};base64,${readFileSync(path).toString("base64")}`;
}

// A reference that is already a URL stays one; a local file becomes a data URL.
export const mediaUrl = (ref: string): string => (isUrl(ref) ? ref : dataUrl(ref));

export async function downloadTo(url: string, stem: string): Promise<string> {
  const res = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!res.ok) throw new Error(`Could not download the result (${res.status}). The task finished; the URL may have expired - re-run the scene.`);
  const buf = Buffer.from(await res.arrayBuffer());
  const urlExt = extname(new URL(url).pathname).toLowerCase();
  const mime = (res.headers.get("content-type") ?? "").split(";")[0].trim();
  const ext = [".mp4", ".webm", ".mov", ".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(urlExt) ? urlExt : EXT_BY_MIME[mime] ?? ".mp4";
  const target = `${stem}${ext}`;
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, buf);
  return target;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
