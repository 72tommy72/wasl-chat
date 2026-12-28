import type { NextConfig } from 'next';

// The browser bundle reads NEXT_PUBLIC_API_URL at build time (src/lib/config.ts). Without it the
// app falls back to http://localhost:3000, which ships a site where every form fails with
// "Cannot reach the server" and nothing ever reaches the deployed API. Fail the build instead.
if (process.env.NODE_ENV === 'production' && !process.env.NEXT_PUBLIC_API_URL) {
  throw new Error(
    'NEXT_PUBLIC_API_URL is not set. Set it in the Vercel project (Settings -> Environment ' +
      'Variables, e.g. https://wasl-chat-api.vercel.app) and redeploy.',
  );
}

const nextConfig: NextConfig = {
  reactStrictMode: true,
};

export default nextConfig;
