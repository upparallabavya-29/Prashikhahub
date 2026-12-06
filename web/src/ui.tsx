import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { errorText } from './api';

/**
 * Runs an async action and exposes its busy / error / result state to the screen.
 * `run` is stable, but always calls the latest `fn`: a handler that reads form state must see the current
 * values, not the ones from the first render.
 */
export function useAction<A extends unknown[], R>(fn: (...args: A) => Promise<R>) {
  const latest = useRef(fn);
  useEffect(() => {
    latest.current = fn;
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<R | null>(null);
  const run = useCallback(
    async (...args: A) => {
      setBusy(true);
      setError(null);
      try {
        const r = await latest.current(...args);
        setResult(r);
        return r;
      } catch (e) {
        setError(errorText(e));
        return undefined;
      } finally {
        setBusy(false);
      }
    },
    [],
  );
  return { run, busy, error, result, setResult };
}

/** Loads data on mount and on demand. */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const reload = useCallback(async () => {
    setLoading(true);
    try {
      setData(await fn());
      setError(null);
    } catch (e) {
      setData(null);
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
  }, deps);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { data, error, loading, reload };
}

export const Page = ({ title, children, intro }: { title: string; intro?: string; children: ReactNode }) => (
  <section aria-labelledby="page-title">
    <h1 id="page-title" tabIndex={-1}>{title}</h1>
    {intro && <p className="intro">{intro}</p>}
    {children}
  </section>
);

export const Card = ({ title, children, actions }: { title: string; children: ReactNode; actions?: ReactNode }) => (
  <div className="card">
    <div className="card-head">
      <h2>{title}</h2>
      {actions}
    </div>
    {children}
  </div>
);

export const Field = ({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) => (
  <label className="field">
    <span>{label}</span>
    {children}
    {hint && <small>{hint}</small>}
  </label>
);

export const Status = ({ error, busy, ok }: { error?: string | null; busy?: boolean; ok?: string | null }) => (
  <div aria-live="polite" className="status">
    {busy && <span className="busy">Working…</span>}
    {error && <span role="alert" className="error">{error}</span>}
    {ok && !error && !busy && <span className="ok">{ok}</span>}
  </div>
);

export const Form = ({ onSubmit, children }: { onSubmit: () => void; children: ReactNode }) => (
  <form
    onSubmit={(e: FormEvent) => {
      e.preventDefault();
      onSubmit();
    }}
  >
    {children}
  </form>
);

export const Badge = ({ value }: { value: string | number | boolean | null | undefined }) => {
  const text = String(value ?? '—');
  const tone = /ready|valid|active|ok|success|paid|waived|ingested|published|live|true/i.test(text) ? 'good' : /fail|error|invalid|forged|dead|false|refused|corrupt|replaced/i.test(text) ? 'bad' : 'neutral';
  return <span className={`badge ${tone}`}>{text}</span>;
};

const show = (v: unknown): ReactNode => {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'object') return <code>{JSON.stringify(v)}</code>;
  return String(v);
};

export function Table({ rows, columns }: { rows: Record<string, unknown>[]; columns?: string[] }) {
  if (rows.length === 0) return <p className="muted">Nothing to show yet.</p>;
  const cols = columns ?? Object.keys(rows[0]!);
  return (
    <div className="table-wrap" tabIndex={0} role="region" aria-label="Table, scrollable">
      <table>
        <thead>
          <tr>{cols.map((c) => <th key={c} scope="col">{c}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>{cols.map((c) => <td key={c}>{show(r[c])}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Pairs({ data }: { data: Record<string, unknown> }) {
  return (
    <dl className="pairs">
      {Object.entries(data).map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{show(v)}</dd>
        </div>
      ))}
    </dl>
  );
}

export const Json = ({ value }: { value: unknown }) => <pre className="json">{JSON.stringify(value, null, 2)}</pre>;
