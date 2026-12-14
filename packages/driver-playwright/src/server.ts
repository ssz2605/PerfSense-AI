import http from "http";
import fs from "fs";
import path from "path";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".gif": "image/gif",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".ttf": "font/ttf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
};

/** Maps a request URL to a file inside `root`, or null when it points outside. */
export function resolveRequestPath(root: string, requestUrl: string): string | null {
  let pathname: string;
  try {
    pathname = decodeURIComponent(requestUrl.split("?")[0].split("#")[0]);
  } catch {
    return null;
  }
  if (pathname === "/" || pathname === "") pathname = "/index.html";
  const base = path.resolve(root);
  const file = path.join(base, pathname);
  const relative = path.relative(base, file);
  return relative.startsWith("..") || path.isAbsolute(relative) ? null : file;
}

/** Static file server for the pages under test. Listens on loopback only. */
export function startStaticServer(root: string, port = 0): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    const file = resolveRequestPath(root, req.url ?? "/");
    if (!file) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      res.writeHead(200, {
        "Content-Type": MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream",
        "Cache-Control": "no-store",
      });
      res.end(data);
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}
