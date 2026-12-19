import { BUILD, forceUpdate } from '@/lib/updater';
import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { Navigate, NavLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { store, useAuth, useBoot } from '@/lib/store';
import { CLOUD, changeMyPassword } from '@/lib/cloud';
import { ROLE_LABEL, ROUTE_ACCESS } from '@/lib/rbac';
import { runAutomations } from '@/lib/actions';
import { Icon, Overlays, Badge, Field, Modal, attempt, toast } from '@/components/ui';
import { SyncBadge } from '@/components/touch';
import { InstallPrompt, InstallButton, UpdateBanner } from '@/components/InstallPrompt';
import { confirmLeave } from '@/lib/sync';
import { getTheme, setTheme } from '@/lib/theme';
import { Logo } from '@/components/Logo';
import { AvailabilityPrompt } from '@/components/AvailabilityPrompt';
import { AnnouncementPopup } from '@/components/AnnouncementPopup';
import { PayrollAutoFill } from '@/components/PayrollAutoFill';
import { useAnnouncements } from '@/lib/announcements';
import { fmtStamp } from '@/lib/util';
import Login from '@/pages/Login';
const Dashboard = lazy(() => import('@/pages/Dashboard'));   // loaded when needed: it brings the whole charting library, which every phone used to download first
const Receipts = lazy(() => import('@/pages/Receipts'));
const Today = lazy(() => import('@/pages/Today'));
const AiRulebook = lazy(() => import('@/pages/AiRulebook'));
const AiChat = lazy(() => import('@/pages/AiChat'));
const Maintenance = lazy(() => import('@/pages/Maintenance'));
const Clients = lazy(() => import('@/pages/Clients'));
const ClientDetail = lazy(() => import('@/pages/ClientDetail'));
const Sales = lazy(() => import('@/pages/Sales'));
const QuoteEditor = lazy(() => import('@/pages/QuoteEditor'));
import Jobs from '@/pages/Jobs';
const JobDetail = lazy(() => import('@/pages/JobDetail'));
const Attendance = lazy(() => import('@/pages/Attendance'));
const Employees = lazy(() => import('@/pages/Employees'));
const EmployeeDetail = lazy(() => import('@/pages/EmployeeDetail'));
const Payroll = lazy(() => import('@/pages/Payroll'));
const PayrollDetail = lazy(() => import('@/pages/PayrollDetail'));
const Inventory = lazy(() => import('@/pages/Inventory'));
const Assets = lazy(() => import('@/pages/Assets'));
const Finance = lazy(() => import('@/pages/Finance'));
const Reports = lazy(() => import('@/pages/Reports'));
const Executive = lazy(() => import('@/pages/Executive'));
const Jarvis = lazy(() => import('@/pages/Jarvis'));
const Headquarters = lazy(() => import('@/pages/Headquarters'));
const LeadFlow = lazy(() => import('@/pages/LeadFlow'));
const Announcements = lazy(() => import('@/pages/Announcements'));
const Sms = lazy(() => import('@/pages/Sms'));
const Telegram = lazy(() => import('@/pages/Telegram'));
const Admin = lazy(() => import('@/pages/Admin'));
const Notifications = lazy(() => import('@/pages/Notifications'));
const Portal = lazy(() => import('@/pages/Portal'));
const JobOrderPublic = lazy(() => import('@/pages/JobOrderPublic'));
const QuotePublic = lazy(() => import('@/pages/QuotePublic'));
const JobOrderPage = lazy(() => import('@/pages/JobOrderPage'));
const CrewJobOrderPage = lazy(() => import('@/pages/CrewJobOrderPage'));
const QuotePreviewPage = lazy(() => import('@/pages/QuotePreviewPage'));
const Inbox = lazy(() => import('@/pages/Inbox'));
const Marketing = lazy(() => import('@/pages/Marketing'));
const PhotoLibrary = lazy(() => import('@/pages/PhotoLibrary'));
const ServiceReports = lazy(() => import('@/pages/ServiceReports'));

/** After the first screen is up, quietly fetch the other pages' code in the background so the first tap on each menu item is instant. */
const PRELOAD = [() => import('@/pages/Clients'), () => import('@/pages/Sales'), () => import('@/pages/QuoteEditor'), () => import('@/pages/JobDetail'), () => import('@/pages/Employees'), () => import('@/pages/ServiceReports'), () => import('@/pages/PhotoLibrary'), () => import('@/pages/Inventory'), () => import('@/pages/Finance'), () => import('@/pages/Payroll'), () => import('@/pages/Reports'), () => import('@/pages/Admin'), () => import('@/pages/Marketing'), () => import('@/pages/Inbox'), () => import('@/pages/Maintenance'), () => import('@/pages/Assets')];
function preloadPages() { const ric = (window as unknown as { requestIdleCallback?: (f: () => void) => void }).requestIdleCallback ?? ((f: () => void) => setTimeout(f, 300)); PRELOAD.forEach((load, i) => setTimeout(() => ric(() => { load().catch(() => undefined); }), 2500 + i * 250)); }

const NAV: { to: string; key: keyof typeof ROUTE_ACCESS; label: string; icon: string; group?: string }[] = [
  { to: '/dashboard', key: 'dashboard', label: 'Dashboard', icon: 'dashboard', group: 'Overview' },
  { to: '/today', key: 'today', label: 'Happening Today', icon: 'dispatch' },
  { to: '/executive', key: 'executive', label: 'Executive', icon: 'finance' },
  { to: '/jarvis', key: 'jarvis', label: 'Jarvis', icon: 'dispatch' },
  { to: '/hq', key: 'hq', label: 'AI Headquarters', icon: 'dashboard' },
  { to: '/announcements', key: 'announcements', label: 'Announcements', icon: 'bell' },
  { to: '/jobs', key: 'jobs', label: 'Jobs & Calendar', icon: 'calendar', group: 'Operations' },
  { to: '/service-reports', key: 'servicereports', label: 'Service Reports', icon: 'reports' },
  { to: '/photos', key: 'photos', label: 'Photo Library', icon: 'camera' },
  { to: '/attendance', key: 'attendance', label: 'Attendance', icon: 'attendance' },
  { to: '/assets', key: 'assets', label: 'Equipment Out/In', icon: 'assets' },
  { to: '/inventory', key: 'inventory', label: 'Inventory', icon: 'inventory' },
  { to: '/maintenance', key: 'maintenance', label: 'Maintenance', icon: 'maintenance' },
  { to: '/clients', key: 'clients', label: 'Clients', icon: 'clients', group: 'Sales' },
  { to: '/sales', key: 'sales', label: 'Quotations', icon: 'sales' },
  { to: '/flow', key: 'leadflow', label: 'Lead Flow', icon: 'dispatch' },
  { to: '/inbox', key: 'inbox', label: 'Facebook Inbox', icon: 'clients' },
  { to: '/ai-chat', key: 'inbox', label: 'AI Chat', icon: 'clients' },
  { to: '/marketing', key: 'marketing', label: 'Marketing AI', icon: 'reports' },
  { to: '/sms', key: 'sms', label: 'SMS', icon: 'bell' },
  { to: '/telegram', key: 'telegram', label: 'Telegram', icon: 'camera' },
  { to: '/receipts', key: 'receipts', label: 'Receipts', icon: 'camera', group: 'Finance & People' },
  { to: '/finance', key: 'finance', label: 'Finance', icon: 'finance', group: 'Finance & People' },
  { to: '/payroll', key: 'payroll', label: 'Payroll', icon: 'payroll' },
  { to: '/employees', key: 'employees', label: 'Employees', icon: 'employees' },
  { to: '/reports', key: 'reports', label: 'Reports', icon: 'reports', group: 'Insights' },
  { to: '/admin', key: 'admin', label: 'Admin', icon: 'admin', group: 'System' },
  { to: '/rulebook', key: 'admin', label: 'AI Rulebook', icon: 'admin', group: 'System' },
];

function homeFor(any: (p: string[]) => boolean): string {
  if (!any(ROUTE_ACCESS.dashboard) && any(ROUTE_ACCESS.attendance)) return '/attendance'; // field crews land on the clock
  const first = NAV.find((n) => any(ROUTE_ACCESS[n.key]));
  return first?.to ?? '/login';
}

function Guard({ area, children }: { area: keyof typeof ROUTE_ACCESS; children: React.ReactNode }) {
  const { user, any } = useAuth();
  if (!user) return <Navigate to="/login" replace />;
  if (!any(ROUTE_ACCESS[area])) return <div className="content"><div className="alert warn">Your role does not have access to this area. Contact the Owner / Admin if you need it.</div></div>;
  return <>{children}</>;
}

function Shell() {
  const { user, any, db } = useAuth();
  const nav = useNavigate();
  const loc = useLocation();
  const [open, setOpen] = useState(false);
  const [pw, setPw] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const ann = useAnnouncements();
  const refreshNow = async () => {
    setRefreshing(true);
    try { const r = await store.pullNow(); toast(r === 'busy' ? 'Some changes are still being sent — try again in a moment.' : r === 'offline' ? 'No connection right now.' : 'Up to date', r === 'updated' ? 'ok' : 'err'); } finally { setRefreshing(false); }
  };
  const [, setTick] = useState(0);
  useEffect(() => { if (!CLOUD) return; const t = setInterval(() => setTick((x) => x + 1), 20000); return () => clearInterval(t); }, []); // keeps the 'x minutes old' warning current
  const [bell, setBell] = useState(false);
  useEffect(() => { preloadPages(); }, []);
  const bellRef = useRef<HTMLDivElement>(null);
  useEffect(() => setOpen(false), [loc.pathname]);
  useEffect(() => {
    store.whenFresh(runAutomations);
    const t = setInterval(() => { if (store.isFresh()) runAutomations(); }, 60000);
    return () => clearInterval(t);
  }, [user?.id]);
  useEffect(() => {
    const h = (e: MouseEvent) => bellRef.current && !bellRef.current.contains(e.target as Node) && setBell(false);
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);
  if (!user) return <Navigate to="/login" replace />;
  const items = NAV.filter((n) => any(ROUTE_ACCESS[n.key]));
  const mine = db.notifications.filter((n) => !n.deleted_at && n.for_roles.includes(user.role));
  const unread = mine.filter((n) => !n.read_by.includes(user.id));
  const bottom = items.slice(0, 5);
  let lastGroup = '';

  return (
    <div className="app">
      <aside className={open ? 'sidebar open' : 'sidebar'} aria-label="Main navigation">
        <div className="brand"><div className="logo"><Logo size={34} /></div><div className="lbl"><b>TOPMOP</b><span>Operations System</span></div></div>
        <nav className="nav">
          {items.map((n) => {
            const g = n.group && n.group !== lastGroup ? n.group : null; if (g) lastGroup = g;
            return (
              <div key={n.to} style={{ display: 'contents' }}>
                {g && <div className="sep">{g}</div>}
                <NavLink to={n.to} title={n.label} aria-label={n.label} className={({ isActive }) => (isActive ? 'active' : '')}><Icon name={n.icon} /><span className="lbl">{n.label}</span>{n.key === 'announcements' && ann.unread.length > 0 && <span className="dot nav-dot">{ann.unread.length}</span>}</NavLink>
              </div>
            );
          })}
        </nav>
        <div className="side-foot">
          <div className="lbl"><div style={{ color: '#fff', fontWeight: 600 }}>{user.name}</div>
          <div>{ROLE_LABEL[user.role]}</div></div>
          <InstallButton />
          <button className="btn sm block" title="Change my password" aria-label="Change my password" style={{ marginTop: 10 }} onClick={() => setPw(true)}><Icon name="lock" /><span className="lbl">Change password</span></button>
          <button className="btn sm block" title="Sign out" aria-label="Sign out" style={{ marginTop: 10 }} onClick={() => { if (!confirmLeave()) return; store.logout(); nav('/login'); }}><Icon name="logout" /><span className="lbl">Sign out</span></button>
        </div>
      </aside>
      {pw && <PasswordModal onClose={() => setPw(false)} />}
      <AnnouncementPopup />
      <PayrollAutoFill />
      <div className={open ? 'scrim open' : 'scrim'} onClick={() => setOpen(false)} />
      <div className="main">
        <header className="topbar">
          <button className="icon-btn burger" onClick={() => setOpen(true)} aria-label="Open menu"><Icon name="menu" /></button>
          <div className="title grow">{items.find((n) => loc.pathname.startsWith(n.to))?.label ?? 'TopMop'}</div>
          <button className="icon-btn" onClick={() => { setTheme(getTheme() === 'dark' ? 'light' : 'dark'); setTick((x) => x + 1); }} aria-label="Switch dark / light appearance" title={getTheme() === 'dark' ? 'Switch to light' : 'Switch to dark'}>{getTheme() === 'dark' ? '☀' : '☾'}</button>
          <SyncBadge />
          {CLOUD && <button className="icon-btn" disabled={refreshing} onClick={() => void refreshNow()} aria-label="Refresh now" title={`Refresh now${store.lastPull ? ` · updated ${new Date(store.lastPull).toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit' })}` : ''}`}><span className={refreshing ? 'spin' : ''} style={{ display: 'inline-block' }}>↻</span></button>}
          {CLOUD && store.lastPull > 0 && Date.now() - store.lastPull > 120000 && <button className="small" onClick={() => void refreshNow()} title={`This screen has not received anything new for a while — tap to refresh.${store.lastSyncNote ? ` Reason: ${store.lastSyncNote}.` : ''}`} style={{ background: 'none', border: 0, color: 'var(--amber)', fontWeight: 700, padding: '0 4px' }}>⚠ {Math.floor((Date.now() - store.lastPull) / 60000)}m old</button>}
          {CLOUD && store.lastPull > 0 && <span className="muted small hide-sm" title="When this screen last got the latest data">Updated {new Date(store.lastPull).toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit' })}</span>}
          <span className="muted small hide-sm">Asia/Manila</span>
          <div className="rel" ref={bellRef}>
            <button className="icon-btn" onClick={() => setBell((b) => !b)} aria-label={`Notifications (${unread.length} unread)`}><Icon name="bell" />{unread.length > 0 && <span className="dot">{unread.length > 99 ? '99+' : unread.length}</span>}</button>
            {bell && (
              <div className="dd">
                <div className="card-h"><b>Notifications</b><button className="btn sm" onClick={() => store.markRead(unread.map((n) => n.id))}>Mark all read</button></div>
                <ul className="list">
                  {mine.slice(0, 8).map((n) => (
                    <li key={n.id} className={`sev-${n.severity}`} style={{ cursor: 'pointer', opacity: n.read_by.includes(user.id) ? 0.6 : 1 }} onClick={() => { store.markRead([n.id]); setBell(false); if (n.link) nav(n.link.replace(/\?.*/, '')); }}>
                      <div><b style={{ fontSize: 13 }}>{n.title}</b><div className="small muted">{n.body}</div></div>
                    </li>
                  ))}
                  {!mine.length && <li className="muted">You're all caught up.</li>}
                </ul>
                <div style={{ padding: 10 }}><button className="btn sm block" onClick={() => { setBell(false); nav('/notifications'); }}>View all</button></div>
              </div>
            )}
          </div>
          <div className="avatar" title={user.name}>{user.name.split(' ').map((s) => s[0]).slice(0, 2).join('')}</div>
        </header>
        <main className="content">
          <AvailabilityPrompt />
          <Suspense fallback={<div className="page-loading" role="status">Loading…</div>}>
          <Routes>
            <Route path="/dashboard" element={<Guard area="dashboard"><Dashboard /></Guard>} />
            <Route path="/today" element={<Guard area="today"><Today /></Guard>} />
            <Route path="/receipts" element={<Guard area="receipts"><Receipts /></Guard>} />
            <Route path="/maintenance" element={<Guard area="maintenance"><Maintenance /></Guard>} />
            <Route path="/clients" element={<Guard area="clients"><Clients /></Guard>} />
            <Route path="/clients/:id" element={<Guard area="clients"><ClientDetail /></Guard>} />
            <Route path="/service-reports" element={<Guard area="servicereports"><ServiceReports /></Guard>} />
            <Route path="/service-reports/:id" element={<Guard area="servicereports"><ServiceReports /></Guard>} />
            <Route path="/photos" element={<Guard area="photos"><PhotoLibrary /></Guard>} />
            <Route path="/inbox" element={<Guard area="inbox"><Inbox /></Guard>} />
            <Route path="/marketing" element={<Guard area="marketing"><Marketing /></Guard>} />
            <Route path="/sales" element={<Guard area="sales"><Sales /></Guard>} />
            <Route path="/flow" element={<Guard area="leadflow"><LeadFlow /></Guard>} />
            <Route path="/sales/quote/:id" element={<Guard area="sales"><QuoteEditor /></Guard>} />
            <Route path="/sales/quote/:id/preview" element={<Guard area="sales"><QuotePreviewPage /></Guard>} />
            <Route path="/jobs" element={<Guard area="jobs"><Jobs /></Guard>} />
            <Route path="/jobs/:id" element={<Guard area="jobs"><JobDetail /></Guard>} />
            <Route path="/job-order/crew/:jobId" element={<Guard area="jobs"><CrewJobOrderPage /></Guard>} />
            <Route path="/job-order/:id" element={<Guard area="jobs"><JobOrderPage /></Guard>} />
            <Route path="/dispatch/*" element={<Navigate to="/jobs" replace />} />
            <Route path="/attendance" element={<Guard area="attendance"><Attendance /></Guard>} />
            <Route path="/employees" element={<Guard area="employees"><Employees /></Guard>} />
            <Route path="/employees/:id" element={<Guard area="employees"><EmployeeDetail /></Guard>} />
            <Route path="/payroll" element={<Guard area="payroll"><Payroll /></Guard>} />
            <Route path="/payroll/:id" element={<Guard area="payroll"><PayrollDetail /></Guard>} />
            <Route path="/inventory" element={<Guard area="inventory"><Inventory /></Guard>} />
            <Route path="/assets" element={<Guard area="assets"><Assets /></Guard>} />
            <Route path="/finance" element={<Guard area="finance"><Finance /></Guard>} />
            <Route path="/reports" element={<Guard area="reports"><Reports /></Guard>} />
            <Route path="/executive" element={<Guard area="executive"><Executive /></Guard>} />
            <Route path="/jarvis" element={<Guard area="jarvis"><Jarvis /></Guard>} />
            <Route path="/hq" element={<Guard area="hq"><Headquarters /></Guard>} />
            <Route path="/announcements" element={<Guard area="announcements"><Announcements /></Guard>} />
            <Route path="/sms" element={<Guard area="sms"><Sms /></Guard>} />
            <Route path="/telegram" element={<Guard area="telegram"><Telegram /></Guard>} />
            <Route path="/notifications" element={<Notifications />} />
            <Route path="/admin" element={<Guard area="admin"><Admin /></Guard>} />
            <Route path="/ai-chat" element={<Guard area="inbox"><AiChat /></Guard>} />
            <Route path="/rulebook" element={<Guard area="admin"><AiRulebook /></Guard>} />
            <Route path="*" element={<Navigate to={homeFor(any)} replace />} />
          </Routes>
          </Suspense>
          <div className="small muted" style={{ marginTop: 24, textAlign: 'center' }}>TopMop Operations • {CLOUD ? 'Connected to Supabase' : 'Demo data stored in this browser'} • Last sync {fmtStamp(new Date().toISOString())} <Badge tone="teal">{CLOUD ? 'live' : 'demo mode'}</Badge> • Build {BUILD} • <a href="#" onClick={(e) => { e.preventDefault(); void forceUpdate(); }}>Update now</a></div>
        </main>
      </div>
      <nav className="bottomnav" aria-label="Quick navigation">
        {bottom.map((n) => <NavLink key={n.to} to={n.to} className={({ isActive }) => (isActive ? 'active' : '')}><Icon name={n.icon} />{n.label.split(' ')[0]}</NavLink>)}
        <a href="#menu" onClick={(e) => { e.preventDefault(); setOpen(true); }}><Icon name="menu" />More</a>
      </nav>
    </div>
  );
}

function PasswordModal({ onClose }: { onClose: () => void }) {
  const [a, setA] = useState(''); const [b, setB] = useState(''); const [busy, setBusy] = useState(false);
  const save = async () => {
    if (!CLOUD) return attempt(() => { throw new Error('Demo accounts all use the password topmop123.'); });
    if (a.length < 8) return attempt(() => { throw new Error('Use at least 8 characters.'); });
    if (a !== b) return attempt(() => { throw new Error('The two passwords do not match.'); });
    setBusy(true);
    try { await changeMyPassword(a); toast('Password changed', 'ok'); onClose(); } catch (e) { toast(e instanceof Error ? e.message : 'Could not change the password', 'err'); } finally { setBusy(false); }
  };
  return (
    <Modal title="Change my password" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy || !a || !b} onClick={() => void save()}>{busy ? 'Saving…' : 'Change password'}</button></>}>
      <div className="stack">
        <Field label="New password" hint="At least 8 characters."><input type="password" autoComplete="new-password" value={a} onChange={(e) => setA(e.target.value)} /></Field>
        <Field label="Type it again"><input type="password" autoComplete="new-password" value={b} onChange={(e) => setB(e.target.value)} /></Field>
      </div>
    </Modal>
  );
}

export default function App() {
  const { user } = useAuth();
  const boot = useBoot();
  const { pathname } = useLocation();
  const clientPage = /^\/(q|jo|portal)(\/|$)/.test(pathname);   // pages a CLIENT opens from a link: no "Install TopMop" card (it covered the signature box on an iPhone)
  useEffect(() => {
    const h = (e: Event) => toast((e as CustomEvent<string>).detail, 'err');
    window.addEventListener('topmop:cloud-error', h);
    return () => window.removeEventListener('topmop:cloud-error', h);
  }, []);
  if (boot === 'booting') return <div style={{ display: 'grid', placeItems: 'center', height: '100vh', font: '15px system-ui', color: '#0B2545' }}>Loading TopMop…</div>;
  return (
    <>
      <Suspense fallback={<div className="page-loading" role="status">Loading…</div>}>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/portal/*" element={<Portal />} />
        <Route path="/jo/:token" element={<JobOrderPublic />} />
        <Route path="/q/:token" element={<QuotePublic />} />
        <Route path="/*" element={user ? <Shell /> : <Navigate to="/login" replace />} />
      </Routes>
      </Suspense>
      {user && !clientPage && <InstallPrompt />}
      {!clientPage && <UpdateBanner />}
      <Overlays />
    </>
  );
}
