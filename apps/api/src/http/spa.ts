import { existsSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import fastifyStatic from '@fastify/static';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { AppContext } from '../context.ts';
import { sendNotFound } from './errors.ts';

const escapeAttr = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** Rewrites the built index.html for the deployment: base path and robots policy. */
export function renderIndex(html: string, basePath: string, noindex: boolean): string {
  let out = html.replace(/<base href="[^"]*"\s*\/?>/, `<base href="${escapeAttr(basePath)}/" />`);
  if (noindex) {
    out = out.replace(
      '</head>',
      '    <meta name="robots" content="noindex, nofollow" />\n  </head>',
    );
  }
  return out;
}

/**
 * Serves the web client from `webDistDir` under the base path, with an index.html fallback
 * for client-side routes. API paths and missing files get a JSON 404 instead.
 */
export async function registerSpa(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const { basePath, webDistDir, siteNoindex } = ctx.config;
  const indexFile = join(webDistDir, 'index.html');
  const hasWeb = existsSync(indexFile);
  const cacheIndex = ctx.config.env === 'production';
  let cached: string | null = null;

  const sendIndex = (reply: FastifyReply) => {
    const html = cached ?? renderIndex(readFileSync(indexFile, 'utf8'), basePath, siteNoindex);
    if (cacheIndex) cached = html;
    return reply.type('text/html; charset=utf-8').header('cache-control', 'no-cache').send(html);
  };

  if (hasWeb) {
    const assets = `${sep}assets${sep}`;
    await app.register(fastifyStatic, {
      root: webDistDir,
      prefix: `${basePath}/`,
      index: false,
      wildcard: true,
      cacheControl: false,
      setHeaders(reply, path) {
        reply.header(
          'cache-control',
          path.includes(assets) ? 'public, max-age=31536000, immutable' : 'public, max-age=3600',
        );
      },
    });
    app.get(`${basePath}/`, (_req, reply) => sendIndex(reply));
    app.get(`${basePath}/index.html`, (_req, reply) => sendIndex(reply));
  } else {
    ctx.log.warn({ webDistDir }, 'web client build not found; serving the API only');
  }
  // The client router writes its home as `/rooms?…` (no slash); keep the query, which holds
  // the directory's filters, when sending it on to the page.
  if (basePath) {
    app.get(basePath, (req, reply) => {
      const at = req.url.indexOf('?');
      return reply.redirect(`${basePath}/${at === -1 ? '' : req.url.slice(at)}`);
    });
  }

  const apiPrefix = `${basePath}/api/`;
  app.setNotFoundHandler((req, reply) => {
    const path = req.url.split('?', 1)[0] ?? '';
    const isPage =
      hasWeb &&
      (req.method === 'GET' || req.method === 'HEAD') &&
      path.startsWith(`${basePath}/`) &&
      !path.startsWith(apiPrefix) &&
      !/\.[A-Za-z0-9]+$/.test(path);
    return isPage ? sendIndex(reply) : sendNotFound(req, reply);
  });
}
