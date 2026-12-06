import { useState } from 'react';
import { api, download, getSession, setSession } from './api';
import { go } from './router';
import { Badge, Card, Field, Form, Json, Page, Pairs, Status, useAction, useLoad } from './ui';

const districts = Array.from({ length: 30 }, (_, i) => `D${String(i + 1).padStart(2, '0')}`);

export function Register() {
  const [name, setName] = useState('');
  const [dob, setDob] = useState('');
  const [prefs, setPrefs] = useState(['D01', 'D02', 'D03']);
  const [ground, setGround] = useState(false);
  const [scribe, setScribe] = useState(false);
  const submit = useAction(async () => {
    const r = await api<{ applicantId: string; token: string }>('registration', '/api/applications', {
      method: 'POST',
      auth: false,
      body: { fullName: name, dateOfBirth: dob, preferences: prefs, needsGroundFloor: ground, needsScribe: scribe },
    });
    setSession({ token: r.token, role: 'candidate', subject: r.applicantId });
    return r;
  });
  return (
    <Page title="Apply for the examination" intro="Choose three districts in order of preference. Ground-floor seating and a scribe are separate needs; tick each one that applies to you.">
      <Card title="Application">
        <Form onSubmit={() => void submit.run()}>
          <div className="grid">
            <Field label="Full name"><input required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" /></Field>
            <Field label="Date of birth"><input required type="date" value={dob} onChange={(e) => setDob(e.target.value)} autoComplete="bday" /></Field>
          </div>
          <div className="grid">
            {[0, 1, 2].map((i) => (
              <Field key={i} label={`District preference ${i + 1}`}>
                <select value={prefs[i]} onChange={(e) => setPrefs(prefs.map((p, j) => (j === i ? e.target.value : p)))}>
                  {districts.map((d) => <option key={d}>{d}</option>)}
                </select>
              </Field>
            ))}
          </div>
          <label className="check"><input type="checkbox" checked={ground} onChange={(e) => setGround(e.target.checked)} /> I need a ground-floor seat</label>
          <label className="check"><input type="checkbox" checked={scribe} onChange={(e) => setScribe(e.target.checked)} /> I need a scribe</label>
          <div className="row"><button disabled={submit.busy}>Submit application</button></div>
          <Status busy={submit.busy} error={submit.error} />
        </Form>
        {submit.result && (
          <div role="status">
            <p className="ok">Application received. Your candidate ID is <strong>{submit.result.applicantId}</strong>. Keep it with your date of birth to sign in again.</p>
            <button onClick={() => go('/candidate')}>Continue to my dashboard</button>
          </div>
        )}
      </Card>
    </Page>
  );
}

export function SignIn() {
  const [id, setId] = useState('');
  const [dob, setDob] = useState('');
  const login = useAction(async () => {
    const r = await api<{ token: string }>('registration', '/api/auth/candidate', { method: 'POST', auth: false, body: { applicantId: id.trim(), dateOfBirth: dob } });
    setSession({ token: r.token, role: 'candidate', subject: id.trim() });
    go('/candidate');
  });
  return (
    <Page title="Candidate sign-in">
      <Card title="Sign in with your candidate ID and date of birth">
        <Form onSubmit={() => void login.run()}>
          <Field label="Candidate ID"><input required value={id} onChange={(e) => setId(e.target.value)} autoComplete="username" /></Field>
          <Field label="Date of birth"><input required type="date" value={dob} onChange={(e) => setDob(e.target.value)} /></Field>
          <div className="row"><button disabled={login.busy}>Sign in</button> <a href="#/apply">New application</a></div>
          <Status busy={login.busy} error={login.error} />
        </Form>
      </Card>
    </Page>
  );
}

interface PaymentView { feeStatus: string; payment: Record<string, unknown> | null }
interface CardView { state: string; version: number | null; position: number | null; pendingTotal: number | null }

export function Dashboard() {
  const session = getSession();
  const pay = useLoad(() => api<PaymentView>('registration', '/api/payments/me'));
  const card = useLoad(() => api<CardView>('cards', '/api/cards/me'));
  const start = useAction(async () => {
    const r = await api<Record<string, unknown>>('registration', '/api/payments', { method: 'POST' });
    await pay.reload();
    return r;
  });
  const photo = useAction(async (file: File) => {
    if (file.type !== 'image/png') throw new Error('Please choose a PNG image.');
    const r = await api<{ photoVersion: number }>('registration', '/api/photo', { method: 'PUT', bytes: await file.arrayBuffer() });
    await card.reload();
    return r;
  });
  const dl = useAction(async () => {
    const r = await download('cards', '/api/cards/me/download');
    if (r.pending) { await card.reload(); return 'Your admit card is not ready yet. Its position is shown above.'; }
    const url = URL.createObjectURL(r.blob!);
    const a = document.createElement('a');
    a.href = url;
    a.download = r.filename;
    a.click();
    URL.revokeObjectURL(url);
    return 'Downloaded.';
  });
  if (!session || session.role !== 'candidate') return <Page title="My application"><p>Please <a href="#/signin">sign in</a> first.</p></Page>;
  const pending = pay.data?.feeStatus === 'pending' || pay.data?.payment?.status === 'pending';
  return (
    <Page title="My application" intro={`Candidate ${session.subject}`}>
      <Card title="Fee payment" actions={<button className="secondary" onClick={() => void pay.reload()}>Refresh</button>}>
        <Status error={pay.error} busy={pay.loading} />
        {pay.data && <p>Fee status: <Badge value={pay.data.feeStatus} /></p>}
        {pay.data?.payment && <Pairs data={pay.data.payment} />}
        {pending && <p className="muted">The gateway has not confirmed yet. It is safe to check again; you will not be charged twice.</p>}
        <div className="row">
          <button disabled={start.busy || pay.data?.feeStatus === 'paid' || pay.data?.feeStatus === 'waived'} onClick={() => void start.run()}>
            {pay.data?.payment ? 'Retry payment' : 'Pay the fee'}
          </button>
        </div>
        <Status busy={start.busy} error={start.error} ok={start.result ? 'Payment started. Refresh to see the outcome.' : null} />
      </Card>

      <Card title="Photo">
        <p className="muted">Upload a PNG. If you change it after your admit card is made, a new card is made and the old one stops being valid.</p>
        <Field label="Photo (PNG)"><input type="file" accept="image/png" onChange={(e) => { const f = e.target.files?.[0]; if (f) void photo.run(f); }} /></Field>
        <Status busy={photo.busy} error={photo.error} ok={photo.result ? `Photo saved (version ${photo.result.photoVersion}).` : null} />
      </Card>

      <Card title="Admit card" actions={<button className="secondary" onClick={() => void card.reload()}>Refresh</button>}>
        <Status error={card.error} busy={card.loading} />
        {card.data && <Pairs data={{ state: card.data.state, version: card.data.version, 'place in queue': card.data.position, 'cards waiting': card.data.pendingTotal }} />}
        <div className="row"><button disabled={dl.busy || card.data?.state === 'not-started'} onClick={() => void dl.run()}>Download admit card (PDF)</button></div>
        <Status busy={dl.busy} error={dl.error} ok={dl.result} />
      </Card>
    </Page>
  );
}

export function Verify() {
  const [token, setToken] = useState(() => new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('token') ?? '');
  const check = useAction(() => api<Record<string, unknown>>('public', `/api/public/cards/verify?token=${encodeURIComponent(token.trim())}`, { auth: false }));
  return (
    <Page title="Check an admit card" intro="Paste the text read from the card's QR code. Anyone can check a card; only its validity, shift, centre and initials are shown.">
      <Card title="QR code text">
        <Form onSubmit={() => void check.run()}>
          <Field label="QR text"><input required value={token} onChange={(e) => setToken(e.target.value)} spellCheck={false} /></Field>
          <div className="row"><button disabled={check.busy}>Check card</button></div>
          <Status busy={check.busy} error={check.error} />
        </Form>
        {check.result && (
          <div role="status">
            <p>Result: <Badge value={String(check.result.status ?? (check.result.valid ? 'valid' : 'invalid'))} /></p>
            <Pairs data={check.result} />
          </div>
        )}
      </Card>
    </Page>
  );
}

interface RevisionView {
  revision: number; publishedAt: string; reason: string; shift: number; rawMarks: number; normalisedMarks: number; rank: number;
  correct: number; wrong: number; blank: number;
  explanation: { summary?: string; changes?: { question: number; answer: string; before: string; after: string; deltaQuarters: number; why: string }[] } | null;
}

export function Results() {
  const [id, setId] = useState(getSession()?.role === 'candidate' ? getSession()!.subject : '');
  const [dob, setDob] = useState('');
  const look = useAction(() => api<{ found?: boolean; published?: boolean; message?: string; latest?: number; revisions?: RevisionView[] }>('public', `/api/public/results?applicantId=${encodeURIComponent(id.trim())}&dob=${dob}`, { auth: false }));
  return (
    <Page title="Results" intro="Look up your result with your candidate ID and date of birth. If the answer key is corrected, each revision is listed with the reason and what changed for you.">
      <Card title="Look up my result">
        <Form onSubmit={() => void look.run()}>
          <div className="grid">
            <Field label="Candidate ID"><input required value={id} onChange={(e) => setId(e.target.value)} /></Field>
            <Field label="Date of birth"><input required type="date" value={dob} onChange={(e) => setDob(e.target.value)} /></Field>
          </div>
          <div className="row"><button disabled={look.busy}>Show my result</button></div>
          <Status busy={look.busy} error={look.error} />
        </Form>
        {look.result && look.result.published === false && <p role="status">{look.result.message ?? 'Results have not been published yet.'}</p>}
        {look.result?.revisions?.map((r) => (
          <div key={r.revision} className="revision">
            <h3>Revision {r.revision}{r.revision === look.result!.latest ? ' (current)' : ''}</h3>
            <p className="muted">Published {new Date(r.publishedAt).toLocaleString()} · {r.reason}</p>
            <Pairs data={{ shift: r.shift, 'raw marks': r.rawMarks, 'normalised marks': r.normalisedMarks, rank: r.rank, correct: r.correct, wrong: r.wrong, blank: r.blank }} />
            {r.explanation?.summary && <p><strong>What changed:</strong> {r.explanation.summary}</p>}
            {!!r.explanation?.changes?.length && (
              <ul>{r.explanation.changes.map((c) => <li key={c.question}>Question {c.question} (you answered {c.answer}): {c.why}; key {c.before} → {c.after}; {c.deltaQuarters > 0 ? '+' : ''}{c.deltaQuarters / 4} marks.</li>)}</ul>
            )}
          </div>
        ))}
        {look.result && look.result.found === undefined && look.result.published === undefined && <Json value={look.result} />}
      </Card>
    </Page>
  );
}
