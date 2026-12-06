export type Service = 'registration' | 'exam' | 'evaluation' | 'cards' | 'public' | 'notifications';

/** Each service is reached at /svc/<name>/ (Vite proxy in development, nginx in production), or at VITE_<NAME>_URL. */
export const baseUrl = (service: Service): string => {
  const override = (import.meta.env as Record<string, string | undefined>)[`VITE_${service.toUpperCase()}_URL`];
  return (override ?? `/svc/${service}`).replace(/\/$/, '');
};

export interface Session {
  token: string;
  role: string;
  subject: string;
}

const KEY = 'parikshahub.session';
export const getSession = (): Session | null => {
  try {
    return JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as Session | null;
  } catch {
    return null;
  }
};
export const setSession = (s: Session | null) => {
  if (s) sessionStorage.setItem(KEY, JSON.stringify(s));
  else sessionStorage.removeItem(KEY);
  window.dispatchEvent(new Event('session'));
};

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface Options {
  method?: 'GET' | 'POST' | 'PUT';
  body?: unknown;
  /** Raw bytes (a photo) instead of JSON. */
  bytes?: ArrayBuffer;
  /** Send the signed-in token. Default true when signed in. */
  auth?: boolean;
}

function headers(opts: Options): Record<string, string> {
  const h: Record<string, string> = {};
  const session = getSession();
  if (opts.auth !== false && session) h.authorization = `Bearer ${session.token}`;
  if (opts.bytes) h['content-type'] = 'application/octet-stream';
  else if (opts.body !== undefined) h['content-type'] = 'application/json';
  return h;
}

async function send(service: Service, path: string, opts: Options): Promise<Response> {
  try {
    return await fetch(baseUrl(service) + path, {
      method: opts.method ?? 'GET',
      headers: headers(opts),
      body: opts.bytes ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
    });
  } catch {
    throw new ApiError(0, `The ${service} service could not be reached.`);
  }
}

async function failure(res: Response): Promise<ApiError> {
  const text = await res.text();
  let message = text;
  try {
    const parsed = JSON.parse(text) as { error?: unknown; message?: unknown };
    message = String(parsed.error ?? parsed.message ?? text);
  } catch {
    /* plain text */
  }
  return new ApiError(res.status, message || `Request failed (${res.status})`);
}

export async function api<T = unknown>(service: Service, path: string, opts: Options = {}): Promise<T> {
  const res = await send(service, path, opts);
  if (!res.ok) throw await failure(res);
  const text = await res.text();
  return (text ? JSON.parse(text) : {}) as T;
}

/** For downloads: returns the bytes, or the JSON body when the server answers 202 (not ready yet). */
export async function download(service: Service, path: string): Promise<{ blob?: Blob; pending?: unknown; filename: string }> {
  const res = await send(service, path, {});
  if (res.status === 202) return { pending: await res.json(), filename: '' };
  if (!res.ok) throw await failure(res);
  const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'download';
  return { blob: await res.blob(), filename: name };
}

export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
