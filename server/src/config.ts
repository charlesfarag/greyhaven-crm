export interface Config {
  nodeEnv: string;
  databaseUrl: string;
  port: number;
  appOrigin: string;
  sessionTtlHours: number;
  devLogin: boolean;
  oidc: { issuer: string; clientId: string; clientSecret: string; redirectUri: string } | null;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const nodeEnv = env.NODE_ENV ?? 'development';
  const devLogin = env.AUTH_DEV_LOGIN === 'true';
  if (devLogin && nodeEnv === 'production') {
    throw new Error('AUTH_DEV_LOGIN must never be enabled in production');
  }
  const oidc = env.OIDC_ISSUER
    ? {
        issuer: env.OIDC_ISSUER,
        clientId: required(env, 'OIDC_CLIENT_ID'),
        clientSecret: required(env, 'OIDC_CLIENT_SECRET'),
        redirectUri: required(env, 'OIDC_REDIRECT_URI'),
      }
    : null;
  if (nodeEnv === 'production' && !oidc) throw new Error('OIDC_* settings are required in production');
  return {
    nodeEnv,
    databaseUrl: required(env, 'DATABASE_URL'),
    port: Number(env.PORT ?? 3000),
    appOrigin: env.APP_ORIGIN ?? 'http://localhost:5173',
    sessionTtlHours: Number(env.SESSION_TTL_HOURS ?? 12),
    devLogin,
    oidc,
  };
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const v = env[key];
  if (!v) throw new Error(`Missing required environment variable ${key}`);
  return v;
}
