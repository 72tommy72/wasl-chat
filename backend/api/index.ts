// Vercel entry for the chat API. One Nest instance per function instance; the
// Socket.IO server from src/main.ts is not used on a serverless host.
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';

type Handler = (req: unknown, res: unknown) => void;

let handlerPromise: Promise<Handler> | null = null;

async function build(): Promise<Handler> {
    const app = await NestFactory.create<NestExpressApplication>(AppModule, { bufferLogs: true });
    configureApp(app);
    await app.init();
    return app.getHttpAdapter().getInstance() as Handler;
}

export default async function entry(req: any, res: any): Promise<void> {
    if (!handlerPromise) handlerPromise = build();
    const handler = await handlerPromise;

    const url: string = typeof req.url === 'string' ? req.url : '/';
    const queryAt = url.indexOf('?');
    const params = new URLSearchParams(queryAt >= 0 ? url.slice(queryAt + 1) : '');
    const forwarded = params.getAll('path');
    if (forwarded.length) {
        const rest = new URLSearchParams();
        params.forEach((value, key) => {
            if (!key.includes('path')) rest.append(key, value);
        });
        const suffix = rest.toString();
        req.url = '/' + (forwarded[0] ?? '').replace(/^\/+/, '') + (suffix ? '?' + suffix : '');
    }
    return handler(req, res);
}
