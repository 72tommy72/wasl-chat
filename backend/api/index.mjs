// Vercel entry for the chat API, kept as ESM because the framework ships ESM.
// The Socket.IO server from src/main.ts is not used on a serverless host.
let handlerPromise = null;

async function build() {
    const { NestFactory } = await import('@nestjs/core');
    const { AppModule } = await import('../dist/app.module.js');
    const { configureApp } = await import('../dist/app.setup.js');

    const app = await NestFactory.create(AppModule, { bufferLogs: true });
    configureApp(app);
    await app.init();
    return app.getHttpAdapter().getInstance();
}

export default async function entry(req, res) {
    if (!handlerPromise) handlerPromise = build();
    const handler = await handlerPromise;

    const url = typeof req.url === 'string' ? req.url : '/';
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
