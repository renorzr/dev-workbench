import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { createHash } from 'node:crypto';

const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.ktx2': 'image/ktx2',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

// Standalone host: each request resolves the current symlink once, so a publish
// cannot mix directories midway through a request. It never serves the workspace
// or deployment metadata, and remains alive across Backend restarts.
export function createStaticHost(directory: () => string) {
  return createServer(async (request, response) => {
    try {
      if (!['GET', 'HEAD'].includes(request.method ?? '')) {
        response.writeHead(405, { Allow: 'GET, HEAD' }).end();
        return;
      }
      const root = await realpath(directory());
      const name = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname);
      if (name.includes('\0') || name.includes('\\')) {
        response.writeHead(400).end();
        return;
      }
      let path = resolve(root, '.' + name);
      if (path !== root && !path.startsWith(root + '/')) {
        response.writeHead(404).end();
        return;
      }
      if ((await stat(path)).isDirectory()) path = resolve(path, 'index.html');
      path = await realpath(path);
      if (!path.startsWith(root + '/')) {
        response.writeHead(404).end();
        return;
      }
      const metadata = await stat(path);
      if (!metadata.isFile()) {
        response.writeHead(404).end();
        return;
      }
      const etag =
        '"' +
        createHash('sha256')
          .update(`${path}:${metadata.size}:${metadata.mtimeMs}`)
          .digest('hex')
          .slice(0, 24) +
        '"';
      response.setHeader(
        'Content-Type',
        types[extname(path).toLowerCase()] ?? 'application/octet-stream',
      );
      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.setHeader('Accept-Ranges', 'bytes');
      response.setHeader('ETag', etag);
      response.setHeader('Last-Modified', metadata.mtime.toUTCString());
      response.setHeader('Cache-Control', 'no-cache');
      if (request.headers['if-none-match'] === etag) {
        response.writeHead(304).end();
        return;
      }
      let start = 0,
        end = metadata.size - 1;
      const range = request.headers.range;
      if (range && (!request.headers['if-range'] || request.headers['if-range'] === etag)) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (match && (match[1] || match[2])) {
          if (!match[1]) {
            start = Math.max(0, metadata.size - Number(match[2]));
          } else {
            start = Number(match[1]);
            if (match[2]) end = Math.min(end, Number(match[2]));
          }
        } else {
          start = -1;
        }
        if (
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) ||
          start < 0 ||
          start > end ||
          start >= metadata.size
        ) {
          response.writeHead(416, { 'Content-Range': `bytes */${metadata.size}` }).end();
          return;
        }
        response.statusCode = 206;
        response.setHeader('Content-Range', `bytes ${start}-${end}/${metadata.size}`);
      }
      response.setHeader('Content-Length', Math.max(0, end - start + 1));
      if (request.method === 'HEAD' || metadata.size === 0) {
        response.end();
        return;
      }
      const stream = createReadStream(path, { start, end });
      stream.on('error', () => response.destroy());
      response.on('close', () => stream.destroy());
      stream.pipe(response);
    } catch (error) {
      if (response.headersSent) response.destroy();
      else response.writeHead(error instanceof URIError ? 400 : 404).end();
    }
  });
}
