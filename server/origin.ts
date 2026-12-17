import { readFileSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";

export const devPort = 5182;

export function readTailnetOrigin(): URL | undefined {
  const file = join(homedir(), "Library", "Application Support", "Cotalkie", "tailnet.json");
  try {
    const { origin } = JSON.parse(readFileSync(file, "utf8"));
    const url = new URL(origin);
    if (url.protocol === "https:" && origin === url.origin) return url;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
  }
  console.warn("Invalid Cotalkie tailnet.json. Only local browser origins are enabled.");
  return undefined;
}

export function browserOriginCheck(port: number, development: boolean, tailnet?: URL) {
  const allowed = new Map<string, string>();
  for (const localPort of development ? [port, devPort] : [port]) {
    for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
      const url = new URL(`http://${host}:${localPort}`);
      allowed.set(url.origin, url.host);
    }
  }
  if (tailnet) allowed.set(tailnet.origin, tailnet.host);

  // The browser sets Origin. Never derive the allowed origins from request headers.
  return (headers: IncomingHttpHeaders) => {
    const host = headers["x-forwarded-host"] ?? headers.host;
    return typeof host === "string" && allowed.get(headers.origin ?? "") === host;
  };
}
