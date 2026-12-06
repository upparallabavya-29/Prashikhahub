import { useState } from 'react';
import { api, baseUrl, setSession, type Service } from './api';
import { go } from './router';
import { Badge, Card, Field, Form, Json, Page, Pairs, Status, Table, useAction, useLoad } from './ui';

export const staffRoles = ['controller', 'board', 'finance', 'expert', 'hub', 'helpdesk', 'department'] as const;

export function StaffLogin() {
  const [role, setRole] = useState<string>('controller');
  const [password, setPassword] = useState('');
  const login = useAction(async () => {
    const r = await api<{ token: string }>('registration', '/api/auth/login', { method: 'POST', auth: false, body: { role, password } });
    setSession({ token: r.token, role, subject: `demo-${role}` });
    go('/');
  });
  return (
    <Page title="Staff sign-in">
      <Card title="Sign in with a role">
        <Form onSubmit={() => void login.run()}>
          <Field label="Role"><select value={role} onChange={(e) => setRole(e.target.value)}>{staffRoles.map((r) => <option key={r}>{r}</option>)}</select></Field>
          <Field label="Password" hint="Local demo setups use the DEMO_PASSWORD value from the environment. See the Demo page."><input required type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" /></Field>
          <div className="row"><button disabled={login.busy}>Sign in</button></div>
          <Status busy={login.busy} error={login.error} />
        </Form>
      </Card>
    </Page>
  );
}

export function Demo() {
  return (
    <Page title="Demo logins" intro="This is a demonstration system with made-up people and data. One account exists per role.">
      <Card title="Staff roles">
        <Table rows={[
          { role: 'controller', can: 'allocation, capacity, keys, releases, monitoring, audit' },
          { role: 'board', can: 'publish results, merit list, audit' },
          { role: 'expert', can: 'answer keys, releases, normalisation, review queue' },
          { role: 'finance', can: 'payment evidence and reconciliation' },
          { role: 'hub', can: 'scanning hub uploads (used by the hub simulator)' },
          { role: 'helpdesk', can: 'read-only lookups and monitoring' },
          { role: 'department', can: 'department integration endpoints' },
        ]} />
        <p>Password: the value of <code>DEMO_PASSWORD</code>. With Docker Compose it is <code>local-demo-password</code>; with the single-process demo (<code>npx tsx tools/dev-platform.ts</code>) it is <code>test-password</code>. Change it for any shared deployment.</p>
      </Card>
      <Card title="Candidates">
        <p>Apply on the <a href="#/apply">application page</a> to get a candidate ID, or sign in with an ID and date of birth created by the demo data loader (see the README).</p>
      </Card>
    </Page>
  );
}

const asRows = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? (v as Record<string, unknown>[]) : []);

export function Allocation() {
  const [seed, setSeed] = useState('1');
  const [centres, setCentres] = useState('450');
  const [capacityId, setCapacityId] = useState('');
  const [policy, setPolicy] = useState('balanced');
  const [runId, setRunId] = useState('');
  const active = useLoad(() => api<{ run: Record<string, unknown> | null }>('exam', '/api/admin/allocations/active'));
  const count = useLoad(() => api<{ count: number }>('exam', '/api/admin/eligibility/count'));
  const makeCap = useAction(async () => {
    const r = await api<{ capacityVersionId: number }>('exam', '/api/admin/capacity', { method: 'POST', body: { label: `capacity seed ${seed}`, generate: { seed: Number(seed), centres: Number(centres) } } });
    setCapacityId(String(r.capacityVersionId));
    return r;
  });
  const start = useAction(async () => {
    const r = await api<{ runId: string }>('exam', '/api/admin/allocations', { method: 'POST', body: { capacityVersionId: Number(capacityId), shiftPolicy: policy } });
    setRunId(r.runId);
    return r;
  });
  const runInfo = useAction(() => api<Record<string, unknown>>('exam', `/api/admin/allocations/${runId}`));
  const verify = useAction(() => api<Record<string, unknown>>('exam', `/api/admin/allocations/${runId}/verify`));
  return (
    <Page title="Seat allocation" intro="Candidates are placed by district preference, then by application time. Ground-floor and scribe needs are handled as separate constraints.">
      <Card title="Applicants known to the exam service" actions={<button className="secondary" onClick={() => { void count.reload(); void active.reload(); }}>Refresh</button>}>
        <Status error={count.error ?? active.error} />
        {count.data && <p>Eligible applicants received: <strong>{count.data.count.toLocaleString()}</strong></p>}
        <h3>Allocation in force</h3>
        {active.data?.run ? <Pairs data={active.data.run} /> : <p className="muted">No allocation has been made yet.</p>}
      </Card>
      <Card title="1. Centre capacity">
        <Form onSubmit={() => void makeCap.run()}>
          <div className="grid">
            <Field label="Random seed"><input type="number" min={0} value={seed} onChange={(e) => setSeed(e.target.value)} /></Field>
            <Field label="Centres" hint="The brief has 450"><input type="number" min={1} max={450} value={centres} onChange={(e) => setCentres(e.target.value)} /></Field>
          </div>
          <button disabled={makeCap.busy}>Generate capacity</button>
          <Status busy={makeCap.busy} error={makeCap.error} ok={makeCap.result ? `Capacity version ${makeCap.result.capacityVersionId} created.` : null} />
        </Form>
      </Card>
      <Card title="2. Run the allocation">
        <Form onSubmit={() => void start.run()}>
          <div className="grid">
            <Field label="Capacity version"><input required type="number" value={capacityId} onChange={(e) => setCapacityId(e.target.value)} /></Field>
            <Field label="Shift policy"><select value={policy} onChange={(e) => setPolicy(e.target.value)}><option value="balanced">balanced</option><option value="in-order">in-order</option></select></Field>
          </div>
          <button disabled={start.busy}>Start allocation</button>
          <Status busy={start.busy} error={start.error} ok={start.result ? `Run ${start.result.runId} queued.` : null} />
        </Form>
      </Card>
      <Card title="3. Check a run">
        <Field label="Run ID"><input value={runId} onChange={(e) => setRunId(e.target.value)} /></Field>
        <div className="row">
          <button disabled={!runId || runInfo.busy} onClick={() => void runInfo.run()}>Show run</button>
          <button className="secondary" disabled={!runId || verify.busy} onClick={() => void verify.run()}>Verify (no overfill, one seat each)</button>
        </div>
        <Status busy={runInfo.busy || verify.busy} error={runInfo.error ?? verify.error} />
        {runInfo.result && <Pairs data={runInfo.result} />}
        {verify.result && <><h3>Verification</h3><Json value={verify.result} /></>}
      </Card>
    </Page>
  );
}

interface Seat { applicantId: string; centre: string; shift: number; seatNo: number }

export function Capacity() {
  const seats = useLoad(async () => {
    const all: Seat[] = [];
    let after = '';
    for (let page = 0; page < 5; page += 1) {
      const r = await api<{ seats: Seat[]; next: string | null }>('exam', `/api/admin/seats?after=${encodeURIComponent(after)}&limit=1000`);
      all.push(...r.seats);
      if (!r.next) break;
      after = r.next;
    }
    return all;
  });
  const grouped = new Map<string, number>();
  for (const s of seats.data ?? []) grouped.set(`${s.centre}|${s.shift}`, (grouped.get(`${s.centre}|${s.shift}`) ?? 0) + 1);
  const rows = [...grouped.entries()].sort().map(([k, n]) => {
    const [centre, shift] = k.split('|');
    return { centre, shift, 'seats used': n };
  });
  return (
    <Page title="Centre and shift usage" intro="Seats in use per centre and shift, counted from the seats of the allocation in force (the first 5,000 seats are loaded here).">
      <Card title="Seats" actions={<button className="secondary" onClick={() => void seats.reload()}>Refresh</button>}>
        <Status error={seats.error} busy={seats.loading} />
        {seats.data && <p>{seats.data.length.toLocaleString()} seats loaded across {new Set(seats.data.map((s) => s.centre)).size} centres.</p>}
        <Table rows={rows} />
      </Card>
    </Page>
  );
}

export function Ingestion() {
  const overview = useLoad(() => api<Record<string, unknown>>('evaluation', '/api/admin/overview'));
  const [batch, setBatch] = useState('');
  const status = useAction(() => api<Record<string, unknown>>('evaluation', `/api/hub/batches/${encodeURIComponent(batch)}`));
  const review = useLoad(() => api<{ sheets: Record<string, unknown>[] }>('evaluation', '/api/review/sheets?status=unreadable'));
  return (
    <Page title="Answer-sheet ingestion" intro="Scanning hubs upload sheets in batches. Each file is checked, stored once, and scored once.">
      <Card title="Overview" actions={<button className="secondary" onClick={() => void overview.reload()}>Refresh</button>}>
        <Status error={overview.error} busy={overview.loading} />
        {overview.data && <Pairs data={overview.data} />}
      </Card>
      <Card title="Batch status">
        <Form onSubmit={() => void status.run()}>
          <Field label="Batch ID"><input required value={batch} onChange={(e) => setBatch(e.target.value)} /></Field>
          <button disabled={status.busy}>Look up</button>
          <Status busy={status.busy} error={status.error} />
        </Form>
        {status.result && <Pairs data={status.result} />}
      </Card>
      <Card title="Unreadable sheets waiting for a person">
        <Status error={review.error} />
        <Table rows={review.data?.sheets ?? []} />
      </Card>
    </Page>
  );
}

const QUESTIONS = 150;

export function Keys() {
  const keys = useLoad(() => api<{ keys: Record<string, unknown>[] }>('evaluation', '/api/admin/keys'));
  const releases = useLoad(() => api<{ releases: Record<string, unknown>[] }>('evaluation', '/api/admin/releases'));
  const [shift, setShift] = useState('1');
  const [answers, setAnswers] = useState('');
  const [reason, setReason] = useState('');
  const add = useAction(async () => {
    const list = answers.split(/[\s,]+/).filter(Boolean);
    if (list.length !== QUESTIONS) throw new Error(`A key needs ${QUESTIONS} entries (letters A-D, "AC" when two answers are accepted, "!" for a dropped question). You entered ${list.length}.`);
    const r = await api<{ id: number; version: number }>('evaluation', '/api/admin/keys', { method: 'POST', body: { shift: Number(shift), answers: list, reason } });
    await keys.reload();
    return r;
  });
  const [label, setLabel] = useState('');
  const [relReason, setRelReason] = useState('');
  const [ids, setIds] = useState({ 1: '', 2: '', 3: '' });
  const release = useAction(async () => {
    const r = await api<{ releaseId: number }>('evaluation', '/api/admin/releases', { method: 'POST', body: { label, reason: relReason, keys: { 1: Number(ids[1]), 2: Number(ids[2]), 3: Number(ids[3]) } } });
    await releases.reload();
    return r;
  });
  return (
    <Page title="Answer keys and releases" intro="Each shift has its own paper and key. A key is never edited: a correction is a new version. A release names one key version per shift and starts rescoring.">
      <Card title="Key versions" actions={<button className="secondary" onClick={() => void keys.reload()}>Refresh</button>}>
        <Status error={keys.error} busy={keys.loading} />
        <Table rows={keys.data?.keys ?? []} />
      </Card>
      <Card title="Add a key version">
        <Form onSubmit={() => void add.run()}>
          <Field label="Shift"><select value={shift} onChange={(e) => setShift(e.target.value)}><option>1</option><option>2</option><option>3</option></select></Field>
          <Field label="150 answers, separated by spaces, commas or lines" hint="Example entries: B, AC (either accepted), ! (question dropped, everyone gets the mark)"><textarea required value={answers} onChange={(e) => setAnswers(e.target.value)} /></Field>
          <Field label="Reason"><input required maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
          <button disabled={add.busy}>Add key version</button>
          <Status busy={add.busy} error={add.error} ok={add.result ? `Key ${add.result.id} saved as version ${add.result.version}.` : null} />
        </Form>
      </Card>
      <Card title="Create a release">
        <Form onSubmit={() => void release.run()}>
          <div className="grid">
            <Field label="Label"><input required value={label} onChange={(e) => setLabel(e.target.value)} /></Field>
            <Field label="Reason"><input required value={relReason} onChange={(e) => setRelReason(e.target.value)} /></Field>
          </div>
          <div className="grid">
            {([1, 2, 3] as const).map((s) => (
              <Field key={s} label={`Key ID for shift ${s}`}><input required type="number" value={ids[s]} onChange={(e) => setIds({ ...ids, [s]: e.target.value })} /></Field>
            ))}
          </div>
          <button disabled={release.busy}>Create release and rescore</button>
          <Status busy={release.busy} error={release.error} ok={release.result ? `Release ${release.result.releaseId} created; scoring has started.` : null} />
        </Form>
      </Card>
      <Card title="Releases"><Status error={releases.error} /><Table rows={releases.data?.releases ?? []} /></Card>
    </Page>
  );
}

export function Scoring() {
  const [id, setId] = useState('');
  const [publishAt, setPublishAt] = useState('');
  const [reason, setReason] = useState('');
  const detail = useAction(() => api<{ release: Record<string, unknown>; progress: Record<string, unknown>; stats: Record<string, unknown>[] }>('evaluation', `/api/admin/releases/${id}`));
  const normalise = useAction(async () => {
    const r = await api<Record<string, unknown>>('evaluation', `/api/admin/releases/${id}/normalise`, { method: 'POST' });
    await detail.run();
    return r;
  });
  const publish = useAction(() => api<{ revision: number; publishAt: string }>('evaluation', `/api/admin/releases/${id}/publish`, { method: 'POST', body: { publishAt: new Date(publishAt).toISOString(), reason } }));
  const revisions = useLoad(() => api<{ revisions: Record<string, unknown>[] }>('evaluation', '/api/admin/revisions'));
  return (
    <Page title="Scoring, normalisation and publication" intro="Normalised = (raw − shift mean) ÷ shift SD × overall SD + overall mean, rounded to two decimals. Results can only be published from the latest release once every sheet is scored, and stay hidden until the chosen minute.">
      <Card title="Release">
        <Field label="Release ID"><input type="number" value={id} onChange={(e) => setId(e.target.value)} /></Field>
        <div className="row">
          <button disabled={!id || detail.busy} onClick={() => void detail.run()}>Show progress</button>
          <button className="secondary" disabled={!id || normalise.busy} onClick={() => void normalise.run()}>Normalise</button>
        </div>
        <Status busy={detail.busy || normalise.busy} error={detail.error ?? normalise.error} />
        {detail.result && (
          <>
            <h3>Progress</h3>
            <Pairs data={detail.result.progress} />
            <h3>Shift statistics</h3>
            <Table rows={detail.result.stats} />
          </>
        )}
      </Card>
      <Card title="Publish this release as a numbered revision">
        <Form onSubmit={() => void publish.run()}>
          <div className="grid">
            <Field label="Visible from"><input required type="datetime-local" value={publishAt} onChange={(e) => setPublishAt(e.target.value)} /></Field>
            <Field label="Reason shown to candidates"><input required maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
          </div>
          <button disabled={!id || publish.busy}>Schedule revision</button>
          <Status busy={publish.busy} error={publish.error} ok={publish.result ? `Revision ${publish.result.revision} scheduled for ${new Date(publish.result.publishAt).toLocaleString()}.` : null} />
        </Form>
      </Card>
      <Card title="Revisions" actions={<button className="secondary" onClick={() => void revisions.reload()}>Refresh</button>}>
        <Status error={revisions.error} />
        <Table rows={revisions.data?.revisions ?? []} />
      </Card>
    </Page>
  );
}

export function Merit() {
  const [releaseId, setReleaseId] = useState('');
  const [limit, setLimit] = useState('50');
  const merit = useAction(() => api<{ rows: Record<string, unknown>[] }>('evaluation', `/api/admin/merit?releaseId=${releaseId}&limit=${limit}`));
  return (
    <Page title="Merit list" intro="Ordered by normalised marks, then fewer wrong answers, then earlier date of birth.">
      <Card title="Show ranks">
        <Form onSubmit={() => void merit.run()}>
          <div className="grid">
            <Field label="Release ID"><input required type="number" value={releaseId} onChange={(e) => setReleaseId(e.target.value)} /></Field>
            <Field label="How many"><input type="number" min={1} max={1000} value={limit} onChange={(e) => setLimit(e.target.value)} /></Field>
          </div>
          <button disabled={merit.busy}>Show</button>
          <Status busy={merit.busy} error={merit.error} />
        </Form>
        {merit.result && <Table rows={merit.result.rows} />}
      </Card>
    </Page>
  );
}

export function Notifications() {
  const summary = useLoad(() => api<Record<string, unknown>>('notifications', '/api/admin/notifications/summary'));
  const departments = useLoad(() => api<Record<string, unknown>>('notifications', '/api/admin/departments'));
  const unavailable = (e: string | null) => e && <p className="muted">Not available yet: {e}</p>;
  return (
    <Page title="Notifications and departments" intro="Delivery of result notifications by SMS and WhatsApp, and signed notices to departments.">
      <Card title="Notification delivery" actions={<button className="secondary" onClick={() => void summary.reload()}>Refresh</button>}>
        {unavailable(summary.error)}
        {summary.data && <Pairs data={summary.data} />}
      </Card>
      <Card title="Departments" actions={<button className="secondary" onClick={() => void departments.reload()}>Refresh</button>}>
        {unavailable(departments.error)}
        {departments.data && (Array.isArray((departments.data as { departments?: unknown }).departments) ? <Table rows={asRows((departments.data as { departments: unknown }).departments)} /> : <Json value={departments.data} />)}
      </Card>
    </Page>
  );
}

const services: { name: Service; label: string }[] = [
  { name: 'registration', label: 'Registration' },
  { name: 'exam', label: 'Exam / allocation' },
  { name: 'evaluation', label: 'Evaluation' },
  { name: 'cards', label: 'Admit cards' },
  { name: 'public', label: 'Public read models' },
  { name: 'notifications', label: 'Notifications' },
];

async function health(name: Service): Promise<string> {
  try {
    const r = await fetch(`${baseUrl(name)}/health/ready`);
    return r.ok ? 'ready' : `not ready (${r.status})`;
  } catch {
    return 'unreachable';
  }
}

export function Monitoring() {
  const h = useLoad(() => Promise.all(services.map(async (s) => ({ service: s.label, health: await health(s.name) }))));
  const cards = useLoad(() => api<Record<string, unknown>>('cards', '/api/admin/cards/progress'));
  const publication = useLoad(() => api<Record<string, unknown>>('public', '/api/admin/publication'));
  const overview = useLoad(() => api<Record<string, unknown>>('evaluation', '/api/admin/overview'));
  const [paused, setPaused] = useState(false);
  const lane = useAction(async (p: boolean) => {
    await api('cards', '/api/admin/cards/lanes/bulk', { method: 'POST', body: { paused: p } });
    setPaused(p);
    return p;
  });
  const refresh = () => {
    void h.reload();
    void cards.reload();
    void publication.reload();
    void overview.reload();
  };
  return (
    <Page title="Workers and queues" intro="Service health and the progress of background work. Each worker takes its own queue; the urgent card lane keeps running when the bulk lane is paused.">
      <Card title="Service health" actions={<button className="secondary" onClick={refresh}>Refresh all</button>}>
        <div className="row">{(h.data ?? []).map((r) => <span key={r.service}>{r.service}: <Badge value={r.health} /></span>)}</div>
      </Card>
      <Card title="Admit card generation">
        <Status error={cards.error} />
        {cards.data && <Pairs data={cards.data} />}
        <div className="row">
          <button className="secondary" disabled={lane.busy} onClick={() => void lane.run(!paused)}>{paused ? 'Resume bulk lane' : 'Pause bulk lane'}</button>
        </div>
        <Status busy={lane.busy} error={lane.error} ok={lane.result == null ? null : lane.result ? 'Bulk lane paused.' : 'Bulk lane running.'} />
      </Card>
      <Card title="Scoring and sheets">
        <Status error={overview.error} />
        {overview.data && <Pairs data={overview.data} />}
      </Card>
      <Card title="Public read models">
        <Status error={publication.error} />
        {publication.data && <Json value={publication.data} />}
      </Card>
    </Page>
  );
}

export function Audit() {
  const [level, setLevel] = useState('');
  const audit = useLoad(() => api<{ entries: Record<string, unknown>[] }>('evaluation', `/api/admin/audit${level ? `?level=${level}` : ''}`), [level]);
  return (
    <Page title="Audit history" intro="Every key, release, normalisation and publication is recorded with who did it and why.">
      <Card title="Entries (latest 200)" actions={<button className="secondary" onClick={() => void audit.reload()}>Refresh</button>}>
        <Field label="Level"><select value={level} onChange={(e) => setLevel(e.target.value)}><option value="">all</option><option value="info">info</option><option value="alert">alert</option></select></Field>
        <Status error={audit.error} busy={audit.loading} />
        <Table rows={audit.data?.entries ?? []} />
      </Card>
    </Page>
  );
}
