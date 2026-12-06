/** Drives the running platform through its public HTTP interfaces only. */
export interface PlatformConfig {
  registrationUrl: string;
  examUrl: string;
  evaluationUrl: string;
  cardsUrl: string;
  publicUrl: string;
  gatewayUrl: string;
  hubUrl: string;
  notificationsUrl: string;
  smsUrl: string;
  whatsappUrl: string;
  departmentsUrl: string;
  operatorToken: string;
  password: string;
  /** Lets the runner compute the QR text of a card, as a scanner would read it. */
  qrSecret: string;
  /** Overall time allowed for each wait. */
  timeoutMs: number;
  log: (message: string) => void;
}

export const configFromEnv = (): PlatformConfig => ({
  registrationUrl: process.env.REGISTRATION_URL ?? 'http://localhost:3001',
  examUrl: process.env.EXAM_URL ?? 'http://localhost:3002',
  evaluationUrl: process.env.EVALUATION_URL ?? 'http://localhost:3003',
  cardsUrl: process.env.CARDS_URL ?? 'http://localhost:3004',
  publicUrl: process.env.PUBLIC_URL ?? 'http://localhost:3005',
  gatewayUrl: process.env.GATEWAY_URL ?? 'http://localhost:4001',
  hubUrl: process.env.HUB_URL ?? 'http://localhost:4002',
  notificationsUrl: process.env.NOTIFICATIONS_URL ?? 'http://localhost:3006',
  smsUrl: process.env.SMS_URL ?? 'http://localhost:4003',
  whatsappUrl: process.env.WHATSAPP_URL ?? 'http://localhost:4004',
  departmentsUrl: process.env.DEPARTMENTS_URL ?? 'http://localhost:4005',
  operatorToken: process.env.OPERATOR_TOKEN ?? 'local-demo-operator',
  password: process.env.DEMO_PASSWORD ?? 'local-demo-password',
  qrSecret: process.env.QR_SECRET ?? 'local-demo-qr-secret',
  timeoutMs: Number(process.env.WAIT_TIMEOUT_MS ?? 30 * 60_000),
  log: (message) => console.log(`${new Date().toISOString()}  ${message}`),
});

type Method = 'GET' | 'POST' | 'PUT';

export class HttpFailure extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function connectPlatform(config: PlatformConfig) {
  async function call<T>(
    base: string,
    method: Method,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<T> {
    // A connection the server closed while idle fails on first use; reads are safe to repeat.
    let response!: Response;
    let text = '';
    for (let attempt = 1; ; attempt += 1) {
      try {
        response = await fetch(base + path, {
          method,
          headers: { 'content-type': 'application/json', ...headers },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        text = await response.text();
        break;
      } catch (error) {
        if (method !== 'GET' || attempt >= 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
      }
    }
    if (!response.ok) throw new HttpFailure(response.status, `${method} ${path} -> ${response.status} ${text}`);
    return (text ? JSON.parse(text) : {}) as T;
  }

  async function until<T>(what: string, poll: () => Promise<T | undefined>): Promise<T> {
    const deadline = Date.now() + config.timeoutMs;
    let pause = 100;
    for (;;) {
      const value = await poll();
      if (value !== undefined) return value;
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, pause));
      pause = Math.min(pause * 2, 3000);
    }
  }

  const tokens = new Map<string, string>();
  async function login(role: string) {
    const cached = tokens.get(role);
    if (cached) return cached;
    const { token } = await call<{ token: string }>(config.registrationUrl, 'POST', '/api/auth/login', { role, password: config.password });
    tokens.set(role, token);
    return token;
  }
  const bearer = (value: string) => ({ authorization: `Bearer ${value}` });
  const controller = await login('controller');

  /** A caller for one service with one staff role. */
  const staff = (base: string) => async <T>(role: string, method: Method, path: string, body?: unknown) =>
    call<T>(base, method, path, body, bearer(await login(role)));

  return {
    config,
    until,
    login,
    registration: <T>(method: Method, path: string, body?: unknown) =>
      call<T>(config.registrationUrl, method, path, body, bearer(controller)),
    candidate: <T>(candidateToken: string, method: Method, path: string, body?: unknown) =>
      call<T>(config.registrationUrl, method, path, body, bearer(candidateToken)),
    exam: <T>(method: Method, path: string, body?: unknown) => call<T>(config.examUrl, method, path, body, bearer(controller)),
    evaluation: staff(config.evaluationUrl),
    cards: staff(config.cardsUrl),
    public: <T>(method: Method, path: string, body?: unknown, headers: Record<string, string> = {}) =>
      call<T>(config.publicUrl, method, path, body, headers),
    publicStaff: staff(config.publicUrl),
    gateway: <T>(method: Method, path: string, body?: unknown) =>
      call<T>(config.gatewayUrl, method, path, body, { 'x-operator-token': config.operatorToken }),
    hub: <T>(method: Method, path: string, body?: unknown) =>
      call<T>(config.hubUrl, method, path, body, { 'x-operator-token': config.operatorToken }),
    notifications: staff(config.notificationsUrl),
    sms: <T>(method: Method, path: string, body?: unknown) =>
      call<T>(config.smsUrl, method, path, body, { 'x-operator-token': config.operatorToken }),
    whatsapp: <T>(method: Method, path: string, body?: unknown) =>
      call<T>(config.whatsappUrl, method, path, body, { 'x-operator-token': config.operatorToken }),
    departments: <T>(method: Method, path: string, body?: unknown) =>
      call<T>(config.departmentsUrl, method, path, body, { 'x-operator-token': config.operatorToken }),
  };
}

export type Platform = Awaited<ReturnType<typeof connectPlatform>>;
