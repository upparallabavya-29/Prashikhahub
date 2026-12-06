import { useEffect, useState, type ReactNode } from 'react';
import { getSession, setSession, type Session } from './api';
import { Dashboard, Register, Results, SignIn, Verify } from './candidate';
import { go, usePath } from './router';
import { Allocation, Audit, Capacity, Demo, Ingestion, Keys, Merit, Monitoring, Notifications, Scoring, StaffLogin } from './staff';
import { Card, Page } from './ui';

interface Route {
  path: string;
  label: string;
  element: ReactNode;
  /** Roles allowed; undefined means anyone. */
  roles?: string[];
  /** Hide from the menu once someone is signed in. */
  guestOnly?: boolean;
}

const routes: Route[] = [
  { path: '/apply', label: 'Apply', element: <Register />, guestOnly: true },
  { path: '/signin', label: 'Candidate sign-in', element: <SignIn />, guestOnly: true },
  { path: '/results', label: 'Results', element: <Results /> },
  { path: '/verify', label: 'Check a card', element: <Verify /> },
  { path: '/candidate', label: 'My application', element: <Dashboard />, roles: ['candidate'] },
  { path: '/staff-login', label: 'Staff sign-in', element: <StaffLogin />, guestOnly: true },
  { path: '/demo', label: 'Demo logins', element: <Demo /> },
  { path: '/allocation', label: 'Allocation', element: <Allocation />, roles: ['controller'] },
  { path: '/capacity', label: 'Capacity', element: <Capacity />, roles: ['controller', 'helpdesk'] },
  { path: '/ingestion', label: 'Ingestion', element: <Ingestion />, roles: ['controller', 'board', 'expert', 'helpdesk', 'hub'] },
  { path: '/keys', label: 'Keys', element: <Keys />, roles: ['controller', 'board', 'expert'] },
  { path: '/scoring', label: 'Scoring', element: <Scoring />, roles: ['controller', 'board', 'expert'] },
  { path: '/merit', label: 'Merit list', element: <Merit />, roles: ['controller', 'board'] },
  { path: '/notifications', label: 'Notifications', element: <Notifications />, roles: ['controller', 'board', 'helpdesk'] },
  { path: '/monitoring', label: 'Monitoring', element: <Monitoring />, roles: ['controller', 'board', 'helpdesk'] },
  { path: '/audit', label: 'Audit', element: <Audit />, roles: ['controller', 'board'] },
];

function Home({ session }: { session: Session | null }) {
  return (
    <Page title="ParikshaHub" intro="Online applications, seating, admit cards and results for the state recruitment examination.">
      <div className="grid">
        <Card title="Candidates">
          <p><a href="#/apply">Apply</a> · <a href="#/signin">Sign in</a> · <a href="#/results">Check results</a> · <a href="#/verify">Check an admit card</a></p>
        </Card>
        <Card title="Staff">
          <p>{session && session.role !== 'candidate' ? <>Signed in as {session.role}. Use the menu above.</> : <><a href="#/staff-login">Staff sign-in</a> · <a href="#/demo">Demo logins</a></>}</p>
        </Card>
      </div>
    </Page>
  );
}

export function App() {
  const path = usePath();
  const [session, setSess] = useState<Session | null>(getSession);
  useEffect(() => {
    const on = () => setSess(getSession());
    window.addEventListener('session', on);
    return () => window.removeEventListener('session', on);
  }, []);
  const role = session?.role ?? '';
  const visible = routes.filter((r) => (r.roles ? r.roles.includes(role) : !(r.guestOnly && session)));
  const route = routes.find((r) => r.path === path);
  let body: ReactNode;
  if (path === '/') body = <Home session={session} />;
  else if (!route) body = <Page title="Page not found"><p><a href="#/">Go to the home page</a></p></Page>;
  else if (route.roles && !route.roles.includes(role)) {
    body = (
      <Page title="Sign in required">
        <p>This page is for: {route.roles.join(', ')}. {route.roles.includes('candidate') ? <a href="#/signin">Candidate sign-in</a> : <a href="#/staff-login">Staff sign-in</a>}</p>
      </Page>
    );
  } else body = route.element;
  return (
    <>
      <a className="skip" href="#main" onClick={(e) => { e.preventDefault(); document.getElementById('main')?.focus(); }}>Skip to content</a>
      <header className="top">
        <a className="brand" href="#/">ParikshaHub</a>
        <nav aria-label="Main">
          {visible.map((r) => <a key={r.path} href={`#${r.path}`} aria-current={path === r.path ? 'page' : undefined}>{r.label}</a>)}
        </nav>
        {session && (
          <span className="who">
            {session.role === 'candidate' ? `Candidate ${session.subject}` : `Signed in: ${session.role}`}{' '}
            <button className="link" onClick={() => { setSession(null); go('/'); }}>Sign out</button>
          </span>
        )}
      </header>
      <main id="main" tabIndex={-1}>{body}</main>
    </>
  );
}
