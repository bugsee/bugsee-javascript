import 'reflect-metadata';
import { Controller, Get, Header, Module, Redirect } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupNest } from './index';

// `jsProfilingDocumentPolicy` against REAL NestJS, on both HTTP platforms, over real HTTP.
@Controller()
class AppController {
  @Get('html')
  @Header('Content-Type', 'text/html')
  html(): string {
    return '<html><body>hi</body></html>';
  }
  @Get('json')
  json(): { ok: boolean } {
    return { ok: true };
  }
  @Get('own')
  @Header('Content-Type', 'text/html')
  @Header('Document-Policy', 'force-load-at-top')
  own(): string {
    return '<p>own</p>';
  }
  @Get('own-off')
  @Header('Content-Type', 'text/html')
  @Header('Document-Policy', 'js-profiling=?0')
  ownOff(): string {
    return '<p>own</p>';
  }
  @Get('redirect')
  @Redirect('/html', 302)
  redirect(): void {}
}

@Module({ controllers: [AppController] })
class AppModule {}

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function serve(
  platform: 'express' | 'fastify',
  options: Record<string, unknown> | undefined,
) {
  const onError = vi.fn();
  const app =
    platform === 'fastify'
      ? await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter(), {
          logger: false,
        })
      : await NestFactory.create(AppModule, { logger: false });
  setupNest(app as never, { getClient: () => undefined, onError, ...options } as never);
  await app.listen(0, '127.0.0.1');
  closers.push(() => app.close());
  const url = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  const get = (path: string) =>
    fetch(`${url}${path}`, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  return { get, onError };
}

describe.each([
  'express',
  'fastify',
] as const)('@bugsee/nestjs: jsProfilingDocumentPolicy on real Nest (%s platform)', (platform) => {
  it('is OFF by default, and a non-boolean value stays OFF and is reported', async () => {
    const off = await serve(platform, undefined);
    expect((await off.get('/html')).headers.has('document-policy')).toBe(false);
    const bad = await serve(platform, { jsProfilingDocumentPolicy: 'true' });
    expect((await bad.get('/html')).headers.has('document-policy')).toBe(false);
    expect(bad.onError).toHaveBeenCalledTimes(1);
  });

  it('adds the header to an HTML response and not to JSON or a redirect', async () => {
    const { get, onError } = await serve(platform, { jsProfilingDocumentPolicy: true });
    const html = await get('/html');
    expect(html.status).toBe(200);
    expect(html.headers.get('document-policy')).toBe('js-profiling');
    expect(await html.text()).toBe('<html><body>hi</body></html>');
    expect((await get('/json')).headers.has('document-policy')).toBe(false);
    const redirect = await get('/redirect');
    expect(redirect.status).toBe(302);
    expect(redirect.headers.has('document-policy')).toBe(false);
    expect(onError).not.toHaveBeenCalled();
  });

  it('appends to the route own Document-Policy and keeps js-profiling=?0', async () => {
    const { get } = await serve(platform, { jsProfilingDocumentPolicy: true });
    expect((await get('/own')).headers.get('document-policy')).toBe(
      'force-load-at-top, js-profiling',
    );
    expect((await get('/own-off')).headers.get('document-policy')).toBe('js-profiling=?0');
  });
});
