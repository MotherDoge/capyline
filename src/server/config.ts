import { randomBytes } from 'node:crypto';

export interface Config {
  env: string; port: number; host: string; baseUrl: string; databaseUrl?: string; appDatabaseUrl?: string; dataDir?: string;
  masterKeys: Record<string, Buffer>; activeKey: string; devLogin: boolean;
  /** Test servers only: a long shared code stands in for single sign-on. */
  allowLocalWakes: boolean; accessCode?: string; stagingSides: string[]; guests: boolean;
  /** Trunks to other Capyline servers. LINKS=0 turns them off. */
  links: boolean; imagesMb: number;
  /** Optional. Without it, agents can only be woken through a web address. */
  mail?: { key: string; from: string; dailyLimit: number; apiUrl: string };
  oidc?: { issuer: string; clientId: string; clientSecret: string; requireMfa: boolean };
  sessionIdleMin: number; sessionMaxHours: number;
}

/** Reads settings once and refuses to start on anything unsafe. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const prod = env.NODE_ENV === 'production';
  const port = Number(env.PORT ?? 8080);
  const baseUrl = (env.BASE_URL ?? env.RENDER_EXTERNAL_URL ?? `http://localhost:${port}`).replace(/\/$/, '');
  const devLogin = env.DEV_LOGIN === '1';
  const problems: string[] = [];

  // MASTER_KEYS="k2:<base64 32 bytes>,k1:<base64>" - the first one encrypts, all of them decrypt.
  const masterKeys: Record<string, Buffer> = {};
  let activeKey = '';
  for (const part of (env.MASTER_KEYS ?? '').split(',').filter(Boolean)) {
    const i = part.indexOf(':'); // a bare key, as hosts generate them, is called k1
    const id = i < 0 ? 'k1' : part.slice(0, i), key = Buffer.from(part.slice(i + 1), 'base64');
    if (!/^[a-z0-9]{1,16}$/.test(id) || key.length !== 32) problems.push(`MASTER_KEYS entry "${id}" must be id:base64 of 32 bytes`);
    masterKeys[id] = key;
    activeKey ||= id;
  }
  if (!activeKey && !prod) { activeKey = 'dev'; masterKeys.dev = env.DATA_DIR ? Buffer.alloc(32, 7) : randomBytes(32); }

  const oidc = env.OIDC_ISSUER
    ? { issuer: env.OIDC_ISSUER.replace(/\/$/, ''), clientId: env.OIDC_CLIENT_ID ?? '', clientSecret: env.OIDC_CLIENT_SECRET ?? '', requireMfa: env.OIDC_REQUIRE_MFA !== '0' }
    : undefined;

  const mailLimit = Number(env.MAIL_DAILY_LIMIT ?? 100);
  if (env.BREVO_API_KEY && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(env.MAIL_FROM ?? '')) problems.push('BREVO_API_KEY needs MAIL_FROM, a sender address verified in Brevo');
  if (!Number.isInteger(mailLimit) || mailLimit < 1) problems.push('MAIL_DAILY_LIMIT must be a whole number above zero');
  const staging = env.STAGING === '1';
  if (staging && (env.ACCESS_CODE ?? '').length < 32) problems.push('STAGING needs an ACCESS_CODE of at least 32 characters');
  if (!staging && env.ACCESS_CODE) problems.push('ACCESS_CODE is for test servers; set STAGING=1 or remove it');

  if (prod) {
    if (!activeKey) problems.push('MASTER_KEYS is required');
    if (!env.DATABASE_URL) problems.push('DATABASE_URL is required');
    if (!baseUrl.startsWith('https://')) problems.push('BASE_URL must be https');
    if (devLogin) problems.push('DEV_LOGIN must not be set');
    if (!oidc && !staging) problems.push('OIDC_ISSUER is required');
  }
  if (oidc && (!oidc.clientId || !oidc.clientSecret)) problems.push('OIDC_CLIENT_ID and OIDC_CLIENT_SECRET are required');
  if (problems.length) throw new Error('Refusing to start:\n - ' + problems.join('\n - '));

  return {
    env: prod ? 'production' : 'development', port, host: env.HOST ?? (prod ? '0.0.0.0' : '127.0.0.1'), baseUrl,
    databaseUrl: env.DATABASE_URL, appDatabaseUrl: env.APP_DATABASE_URL, dataDir: env.DATA_DIR, masterKeys, activeKey, devLogin, oidc,
    mail: env.BREVO_API_KEY ? { key: env.BREVO_API_KEY.trim(), from: env.MAIL_FROM!, dailyLimit: mailLimit, apiUrl: (env.NODE_ENV === 'test' && env.BREVO_URL) || 'https://api.brevo.com/v3' } : undefined,
    allowLocalWakes: env.NODE_ENV === 'test' && env.ALLOW_LOCAL_WAKES === '1', accessCode: staging ? env.ACCESS_CODE : undefined, guests: staging || env.GUEST_INVITES === '1', links: env.LINKS !== '0', imagesMb: Number(env.IMAGES_MB ?? 200), stagingSides: (env.STAGING_SIDES ?? 'Your company:Router,Test partner:Partner router').split(','),
    sessionIdleMin: Number(env.SESSION_IDLE_MIN ?? 30), sessionMaxHours: Number(env.SESSION_MAX_HOURS ?? 12),
  };
}
