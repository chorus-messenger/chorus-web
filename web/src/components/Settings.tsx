import { AwaySection } from './AwaySettings';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { EmailConfig } from '../api';
import { clearSnapshot } from '../snapshot';
import { api, serverText, type Account, type ServerState } from '../api';
import { deriveKey, keyStore, newSalt } from '../keys';
import { NETWORKS } from '../util';
import { Icon } from './Icon';
import { LinkStatus } from './AccountWizard';
import { AiSettingsSection } from './AiSettings';
import { TwoFactor } from './TwoFactor';
import { ProfilesSection } from './Profiles';
import { MyProfile } from './MyProfile';
import { BackupSection } from './Backup';
import { ConnectionsList, ConnectionPage, CONN_TITLES, type ConnKind } from './Connections';
import { BubbleSection } from './BubbleSettings';
import { AdminSection } from './AdminSection';
import { PushSection } from './PushSection';
import { WatchSection } from './WatchSettings';
import { Avatar } from './Rail';
import { NavLayoutPage } from './NavLayoutPage';
import { loadAccent } from '../bubbles';
import { T, LANGS, lang, langChoice, locale, setLangChoice } from '../i18n';
import { GifSetup } from './GifPicker';
import { disableFaceId, enableFaceId, faceIdEnabled, faceIdSupported } from '../faceid';
import { addPasskey, passkeySupported } from '../passkey';
import type { PasskeyInfo } from '../api';
import { LABS, labOn, setLab, type Lab } from '../labs';
import type { GifSettings } from '../api';

const STATE_TEXT: Record<Account['status']['state'], string> = {
  connected: T('Verbunden'), connecting: T('Verbinde …'), disconnected: T('Getrennt'), need_input: T('Anmeldung offen'), qr: T('QR-Code scannen'), error: T('Fehler'),
};

type Page = 'me' | 'konten' | 'nav' | 'lang' | 'ai' | 'away' | 'push' | 'watch' | 'look' | 'gif' | 'security' | 'labs' | 'profiles' | 'server' | 'about' | `acc:${string}` | `conn:${ConnKind}`;

const TITLES: Record<string, string> = {
  me: T('Mein Profil'), konten: T('Konten & Dienste'), lang: T('Sprache'), ai: T('KI-Assistent'), away: T('Abwesenheit'), push: T('Benachrichtigungen'), watch: T('Garmin-Uhr'), look: T('Aussehen'), nav: T('Seitenleiste & Tableiste'), gif: T('GIFs'),
  security: T('Sicherheit & Daten'), labs: T('Labor'), profiles: T('Profile'), server: T('Server'), about: T('Über Chorus'),
};

/** Farbiges, abgerundetes Quadrat wie in den iOS-Einstellungen */
function Tile({ color, icon, letter }: { color: string; icon?: string; letter?: string }) {
  return <span className="ios-icon" style={{ background: color }}>{icon ? <Icon name={icon} size={17} /> : <b>{letter}</b>}</span>;
}

function Row({ tile, title, sub, value, onClick, chevron = true, danger }: {
  tile?: ReactNode; title: ReactNode; sub?: ReactNode; value?: ReactNode; onClick?: () => void; chevron?: boolean; danger?: boolean;
}) {
  return (
    <button className={`ios-row${danger ? ' danger' : ''}`} onClick={onClick}>
      {tile}
      <span className="ios-row-main">
        <span className="ios-row-text"><span className="ios-title">{title}</span>{sub && <small>{sub}</small>}</span>
        {value != null && <span className="ios-value">{value}</span>}
        {chevron && <Icon name="chevron" size={18} />}
      </span>
    </button>
  );
}

/** Navigation der Einstellungsseite: Gruppen mit farbigen Kacheln (wie Photon/Intersphere) */
type NavItem = { id: Page; title: string; icon: string; color: string };
function navGroups(admin: boolean): { title: string; items: NavItem[] }[] {
  const g = [
    { title: T('Konto'), items: [
      { id: 'me', title: T('Mein Profil'), icon: 'user', color: '#2563eb' },
      { id: 'konten', title: T('Konten & Dienste'), icon: 'key', color: '#17a673' },
      { id: 'look', title: T('Aussehen'), icon: 'palette', color: '#0ea5e9' },
      { id: 'nav', title: T('Seitenleiste & Tableiste'), icon: 'select', color: '#0f172a' },
      { id: 'lang', title: T('Sprache'), icon: 'globe', color: '#4f46e5' },
      { id: 'push', title: T('Benachrichtigungen'), icon: 'bell', color: '#e5484d' },
      { id: 'ai', title: T('KI-Assistent'), icon: 'sparkle', color: '#9333ea' },
      { id: 'away', title: T('Abwesenheit'), icon: 'timer', color: '#7c3aed' },
      { id: 'security', title: T('Sicherheit & Daten'), icon: 'shield', color: '#475569' },
      { id: 'labs', title: T('Labor'), icon: 'settings', color: '#d68a00' },
    ] as NavItem[] },
  ];
  if (admin) g.push({ title: T('Verwaltung'), items: [
    { id: 'profiles', title: T('Profile'), icon: 'users', color: '#ea580c' },
    { id: 'server', title: T('Server'), icon: 'server', color: '#0891b2' },
  ] });
  g.push({ title: T('Info'), items: [{ id: 'about', title: T('Über Chorus'), icon: 'info', color: '#64748b' }] });
  return g;
}
/** Unterseiten gehören in der Navigation zu ihrer Hauptseite */
const parentOf = (p: Page): Page => (p.startsWith('acc:') || p.startsWith('conn:') || p === 'gif' || p === 'watch' ? 'konten' : p);
const SUBTITLES: Partial<Record<string, string>> = {
  me: T('Name und Profilbild, so sehen dich andere in Chorus.'),
  konten: T('Messenger, Nextcloud, KI und weitere Zugänge.'),
  look: T('App-Farbe, Blasen, Hintergrund und Schrift.'),
  nav: T('Reihenfolge und Auswahl, auf allen Geräten gleich.'),
  lang: T('Sprache der Oberfläche.'),
  push: T('Mitteilungen auf diesem Gerät.'),
  ai: T('Zusammenfassungen, Antwortvorschläge, Transkription.'),
  away: T('Die KI antwortet automatisch, z. B. auf Neujahrsgrüße oder im Urlaub.'),
  security: T('Face ID, Zwei-Faktor, Passwort und Sicherung.'),
  labs: T('Funktionen ein- und ausblenden.'),
  profiles: T('Wer Chorus auf diesem Server benutzt.'),
  server: T('Version, Speicher und Wartung.'),
};

/** Einstellungen als eigene Seite (kein Fenster mehr). Groß: Navigation links, Inhalt rechts. Handy: Liste → Unterseite.
 *  Die Seite steht in der Adresse (#settings/…), so funktionieren Zurück-Taste und iOS-Zurückwischen. */
export function Settings({ server, accounts, page: rawPage, wide, onGo, onBack, onClose, onAdd, onLocked, onProfileChanged, onReload, more, onMore }: {
  /** Handy: Bereiche, die nicht in die Tableiste passen („Mehr“) */
  more?: { key: string; icon: string; label: string }[]; onMore?: (key: string) => void;
  page: string | null; wide: boolean; onGo: (p: string, replace?: boolean) => void; onBack: () => void;
  server: ServerState; accounts: Account[]; onOpenChat: (id: string) => void; onClose: () => void; onAdd: () => void; onLocked: () => void; onProfileChanged: () => void; onReload: () => Promise<void>;
}) {
  const me = server.profile!;
  const [comfort, setComfort] = useState(me.comfort);
  const pid = me.id;
  const [pw, setPw] = useState({ old: '', a: '', b: '', msg: '' });
  // Groß ohne gewählte Seite: erste Seite zeigen
  const shown = (rawPage || (wide ? 'me' : null)) as Page | null;
  const [sync, setSync] = useState<'idle' | 'busy' | 'fail'>('idle');
  const [lastSync, setLastSync] = useState(() => Number(localStorage.getItem('inbox:lastSync')) || 0);
  const runSync = async () => {
    if (sync === 'busy') return; setSync('busy');
    try { await onReload(); const t = Date.now(); localStorage.setItem('inbox:lastSync', String(t)); setLastSync(t); setSync('idle'); } catch { setSync('fail'); }
  };
  const mainRef = useRef<HTMLDivElement>(null);
  useEffect(() => { mainRef.current?.scrollTo(0, 0); }, [shown]);
  // Unterseiten (Konto, Dienst, GIFs …) kommen in den Verlauf; Hauptseiten am großen Bildschirm ersetzen nur
  const go = (p: Page) => onGo(p, wide && parentOf(p) === p);
  const back = onBack;

  const changePw = async (e: React.FormEvent) => {
    e.preventDefault();
    if (pw.a.length < 8) return setPw({ ...pw, msg: T('Mindestens 8 Zeichen.') });
    if (pw.a !== pw.b) return setPw({ ...pw, msg: T('Passwörter stimmen nicht überein.') });
    try {
      // Aktuelles Passwort mit den gespeicherten Parametern ableiten, der Server prüft es
      const kdf = (await api.state()).profiles.find((p) => p.id === pid)?.kdf;
      if (!kdf) throw new Error(T('Profil nicht gefunden'));
      const oldKey = await deriveKey(pw.old, kdf.salt, kdf.iterations);
      const salt = newSalt();
      const key = await deriveKey(pw.a, salt, 600_000);
      await api.changePassword(salt, key, oldKey);
      if (await keyStore.get(pid)) await keyStore.set(pid, key);
      if (await faceIdEnabled(pid)) await enableFaceId(pid, me.name, key).catch(() => disableFaceId(pid)); // mit dem neuen Schlüssel neu versiegeln
      setPw({ old: '', a: '', b: '', msg: T('Passwort geändert. Andere Geräte müssen sich neu anmelden.') });
    } catch (err: any) {
      setPw((x) => ({ ...x, msg: err?.message || String(err) }));
    }
  };
  const logout = async () => { clearSnapshot(); window.caches?.delete('chorus-media-v2').catch(() => {}); await keyStore.clear(pid); await api.logout(); onLocked(); };

  const pushOn = localStorage.getItem('inbox:push') === '1';
  const bubbleMode = loadAccent().name;
  const acc = shown?.startsWith('acc:') ? accounts.find((a) => a.id === shown.slice(4)) : undefined;
  const conn = shown?.startsWith('conn:') ? shown.slice(5) as ConnKind : undefined;
  const title = acc ? acc.label : conn ? T(CONN_TITLES[conn]) : shown ? TITLES[shown as keyof typeof TITLES] : '';

  const renderPage = () => {
    if (!shown) return null;
    if (acc) return <AccountPage acc={acc} onBack={back} />;
    if (conn) return <ConnectionPage kind={conn} />;
    switch (shown) {
      case 'lang': return (
        <>
          <div className="ios-card">
            {([['auto', T('Automatisch (Gerätesprache)')], ...LANGS.map((l) => [l.id, l.name])] as [string, string][]).map(([id, name]) => (
              <Row key={id} title={name} chevron={false} value={langChoice() === id ? <Icon name="check" size={18} /> : undefined}
                onClick={() => langChoice() !== id && setLangChoice(id as any)} />
            ))}
          </div>
          <p className="ios-foot">{T('Automatisch: Deutsch auf deutschen Geräten, sonst Englisch.')}</p>
        </>
      );
      case 'konten': return (<>
        <AccountsPage accounts={accounts} sync={sync} lastSync={lastSync} onSync={() => void runSync()} onOpen={(id) => go(`acc:${id}`)} onAdd={onAdd} />
        <p className="ios-caption">{T('Dienste')}</p>
        <ConnectionsList onOpen={(k) => go(`conn:${k}`)} />
        <p className="ios-caption">{T('Weitere Zugänge')}</p>
        <div className="ios-card">
          <Row tile={<Tile color="#af52de" icon="sparkle" />} title={T('KI-Anbieter')} sub={T('Claude, OpenAI, eigener Dienst, ElevenLabs')} onClick={() => go('ai')} />
          <Row tile={<Tile color="#111827" letter="GIF" />} title={T('GIFs')} sub={T('GIPHY oder KLIPY')} onClick={() => go('gif')} />
          <Row tile={<Tile color="#1c1c1e" icon="timer" />} title={T('Garmin-Uhr')} sub={T('Chats lesen und antworten')} onClick={() => go('watch')} />
        </div>
        <p className="ios-foot">{T('Alle Zugangsdaten liegen verschlüsselt in deinem Tresor auf deinem Server.')}</p>
      </>);
      case 'gif': return <GifPage />;
      case 'labs': return <LabsPage />;
      case 'me': return <div className="ios-card pad"><MyProfile server={server} onChanged={onProfileChanged} /></div>;
      case 'ai': return <AiSettingsSection />;
      case 'away': return <AwaySection />;
      case 'push': return <div className="ios-card pad"><PushSection /></div>;
      case 'watch': return <WatchSection />;
      case 'nav': return <NavLayoutPage nets={[...new Set(accounts.map((a) => a.network))]} />;
      case 'look': return <BubbleSection nets={[...new Set(accounts.map((a) => a.network))]} />;
      case 'profiles': return <div className="ios-card pad"><ProfilesSection key={`${me.name}:${me.avatar}`} server={server} onRenamed={onProfileChanged} /></div>;
      case 'server': return <div className="ios-card pad"><AdminSection /></div>;
      case 'about': return (
        <>
          <div className="ios-hero"><img src="/icon.svg?v=5" alt="" width={72} height={72} style={{ borderRadius: 16 }} /><h3>{T('Chorus')}</h3><small className="muted">{T('Version')}{' '}{server.version}</small></div>
          <div className="ios-card pad"><p className="muted">{T('Deine Messenger in einer App. Deine Daten liegen verschlüsselt auf deinem eigenen Server.')}</p></div>
          <div className="ios-card">
            <a className="ios-row" href="https://github.com/chorus-messenger/chorus-web" target="_blank" rel="noreferrer"><span className="ios-row-main"><span className="ios-row-text"><span className="ios-title">{T('Quellcode auf GitHub')}</span></span><Icon name="chevron" size={18} /></span></a>
            <a className="ios-row" href={`https://github.com/chorus-messenger/chorus-web/releases`} target="_blank" rel="noreferrer"><span className="ios-row-main"><span className="ios-row-text"><span className="ios-title">{T('Neuigkeiten')}</span></span><Icon name="chevron" size={18} /></span></a>
          </div>
          <p className="ios-foot" style={{ marginTop: -14 }}>{T('Freie Software unter der AGPL-3.0.')}</p>
          <p className="ios-caption">{T('Tastaturkürzel')}</p>
          <div className="ios-card pad keys-help">
            <span><kbd>⌘</kbd> <kbd>K</kbd></span><span>{T('Suchen')}</span>
            <span><kbd>⌘</kbd> <kbd>↑</kbd> / <kbd>↓</kbd></span><span>{T('Voriger / nächster Chat')}</span>
            <span><kbd>↑</kbd></span><span>{T('Im leeren Eingabefeld: letzte eigene Nachricht bearbeiten')}</span>
            <span><kbd>↵</kbd> / <kbd>⇧</kbd> <kbd>↵</kbd></span><span>{T('Senden / neue Zeile')}</span>
            <span><kbd>Esc</kbd></span><span>{T('Schließen, Antworten abbrechen')}</span>
          </div>
        </>
      );
      case 'security': return (
        <>
          <PasskeySection pid={pid} name={me.name} />
          <FaceIdSection pid={pid} name={me.name} />
          <p className="ios-caption">{T('Zwei-Faktor')}</p>
          <div className="ios-card pad"><TwoFactor enabled={me.totp} profileId={pid} /></div>
          <p className="ios-caption">{T('Neustart des Servers')}</p>
          <div className="ios-card pad">
            <label className="toggle">
              <input type="checkbox" checked={comfort} onChange={async (e) => setComfort((await api.setComfort(e.target.checked)).comfort)} />
              <span><b>{T('Komfort-Modus')}</b><small>{T('Nach einem Neustart des Servers sofort wieder Nachrichten empfangen, ohne die App zu öffnen. Dafür liegt ein Schlüssel auf dem Server. Aus = mehr Sicherheit (Tresor-Modus).')}</small></span>
            </label>
          </div>
          <p className="ios-caption">{T('Privatsphäre')}</p>
          <div className="ios-card pad"><StealthToggle /></div>
          <p className="ios-caption">{T('Sicherung')}</p>
          <div className="ios-card pad"><BackupSection /></div>
          <p className="ios-caption">{T('Passwort ändern')}</p>
          <form className="ios-card pad stack" onSubmit={changePw}>
            <input className="input" type="password" placeholder={T('Aktuelles Passwort')} value={pw.old} onChange={(e) => setPw({ ...pw, old: e.target.value })} autoComplete="current-password" />
            <input className="input" type="password" placeholder={T('Neues Passwort')} value={pw.a} onChange={(e) => setPw({ ...pw, a: e.target.value })} autoComplete="new-password" />
            <input className="input" type="password" placeholder={T('Wiederholen')} value={pw.b} onChange={(e) => setPw({ ...pw, b: e.target.value })} autoComplete="new-password" />
            {pw.msg && <small>{pw.msg}</small>}
            <button className="btn" disabled={!pw.a || !pw.old}>{T('Ändern')}</button>
          </form>
        </>
      );
    }
    return null;
  };

  const groups = navGroups(!!me.admin);
  const active = shown ? parentOf(shown) : null;
  const isSub = !!shown && parentOf(shown) !== shown;
  const nav = (
    <nav className="sp-nav" aria-label={T('Einstellungen')}>
      <div className="sp-nav-head">
        <button className="sp-back" onClick={onClose}><Icon name="back" size={20} /><span>{T('Chats')}</span></button>
        <h1>{T('Einstellungen')}</h1>
      </div>
      <button className="sp-me" onClick={() => go('me')}>
        <Avatar name={me.name} size={wide ? 40 : 56} src={me.avatar} />
        <span><b>{me.name}</b><small>{me.admin ? T('Admin · ') : ''}{T('Profilbild und Name')}</small></span>
        <Icon name="chevron" size={18} />
      </button>
      {!wide && !!more?.length && (
        <div className="sp-group">
          <p className="sp-label">{T('Mehr')}</p>
          <div className="sp-items">
            {more.map((it) => (
              <button key={it.key} className="sp-item" onClick={() => onMore?.(it.key)}>
                <Tile color="var(--accent)" icon={it.icon} />
                <span className="sp-item-title">{it.label}</span>
                <Icon name="chevron" size={18} />
              </button>
            ))}
          </div>
        </div>
      )}
      {groups.map((g) => (
        <div key={g.title} className="sp-group">
          <p className="sp-label">{g.title}</p>
          <div className="sp-items">
            {g.items.map((it) => (
              <button key={it.id} className={`sp-item${active === it.id ? ' on' : ''}`} onClick={() => go(it.id)} aria-current={active === it.id ? 'page' : undefined}>
                <Tile color={it.color} icon={it.icon} />
                <span className="sp-item-title">{it.title}</span>
                {it.id === 'konten' && accounts.length > 0 && <AccountsBadge accounts={accounts} />}
                {it.id === 'security' && <small className="sp-val">{me.totp ? T('2FA an') : T('2FA aus')}</small>}
                {it.id === 'about' && <small className="sp-val">{server.version}</small>}
                <Icon name="chevron" size={18} />
              </button>
            ))}
          </div>
        </div>
      ))}
      <button className="sp-logout" onClick={logout}><Icon name="power" size={18} />{T('Auf diesem Gerät abmelden')}</button>
    </nav>
  );
  return (
    <div className={`settings-page${shown ? ' has-page' : ''}`} role="region" aria-label={T('Einstellungen')}>
      {nav}
      {shown && (
        <div className="sp-main" ref={mainRef} key={wide ? 'main' : shown}>
          <div className="sp-inner">
            {(isSub || !wide) && <button className="sp-back" onClick={back}><Icon name="back" size={20} /><span>{isSub ? TITLES[parentOf(shown)] : T('Einstellungen')}</span></button>}
            <header className="sp-header">
              <i className="sp-bar" />
              <h1>{title}</h1>
              {!isSub && SUBTITLES[shown] && <p>{SUBTITLES[shown]}</p>}
            </header>
            {renderPage()}
          </div>
        </div>
      )}
    </div>
  );
}

/** Kurzstatus aller Messenger für die Hauptliste */
function AccountsBadge({ accounts }: { accounts: Account[] }) {
  const bad = accounts.filter((a) => a.status.state !== 'connected').length;
  if (!bad) return <span className="state connected">{accounts.length === 1 ? T('Verbunden') : T('{0} verbunden', accounts.length)}</span>;
  return <span className="state error">{bad === 1 ? T('1 braucht dich') : T('{0} brauchen dich', bad)}</span>;
}

function ago(t: number): string {
  if (!t) return T('noch nie');
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return T('gerade eben');
  const m = Math.round(s / 60); if (m < 60) return T('vor {0} Min.', m);
  const h = Math.round(m / 60); if (h < 24) return T('vor {0} Std.', h);
  return new Date(t).toLocaleDateString(locale);
}

/** Messenger-Übersicht: Status, Abgleich, Konten */
function AccountsPage({ accounts, sync, lastSync, onSync, onOpen, onAdd }: {
  accounts: Account[]; sync: 'idle' | 'busy' | 'fail'; lastSync: number; onSync: () => void; onOpen: (id: string) => void; onAdd: () => void;
}) {
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((x) => x + 1), 30_000); return () => clearInterval(t); }, []);
  const bad = accounts.filter((a) => a.status.state !== 'connected');
  const ok = accounts.length > 0 && !bad.length;
  return (
    <>
      <div className="ios-card sync-card">
        <span className={`sync-dot${ok ? ' ok' : accounts.length ? ' warn' : ''}`}><Icon name={ok ? 'check' : 'alert'} size={18} /></span>
        <span className="sync-text">
          <b>{!accounts.length ? T('Noch kein Messenger verbunden') : ok ? T('Alles verbunden') : bad.length === 1 ? T('{0} braucht dich', bad[0].label) : T('{0} Messenger brauchen dich', bad.length)}</b>
          <small>{sync === 'busy' ? T('Gleiche ab …') : sync === 'fail' ? T('Abgleich fehlgeschlagen') : T('Abgeglichen {0}', ago(lastSync))}</small>
        </span>
        {accounts.length > 0 && (
          <button className={`btn sync-btn${sync === 'busy' ? ' busy' : ''}`} onClick={onSync} disabled={sync === 'busy'} title={T('Holt verpasste Nachrichten von allen Messengern')}>
            <Icon name="refresh" size={16} /><span>{T('Abgleichen')}</span>
          </button>
        )}
      </div>
      <p className="ios-foot" style={{ marginTop: -18 }}>{T('Chorus empfängt laufend. Abgleichen holt zusätzlich alles nach, was unterwegs verpasst wurde.')}</p>

      <p className="ios-caption">{T('Verbunden')}</p>
      <div className="ios-card">
        {accounts.map((a) => (
          <Row key={a.id} tile={<Tile color={NETWORKS[a.network].color} letter={NETWORKS[a.network].short} />}
            title={a.label} sub={a.status.self && a.status.state === 'connected' ? a.status.self : a.label !== NETWORKS[a.network].name ? NETWORKS[a.network].name : undefined}
            value={<span className={`state ${a.status.state}`}>{STATE_TEXT[a.status.state]}</span>} onClick={() => onOpen(a.id)} />
        ))}
        <Row tile={<Tile color="#34c759" icon="plus" />} title={T('Messenger hinzufügen')} onClick={onAdd} />
      </div>
    </>
  );
}

/** Unterseite für einen verbundenen Messenger */
function AccountPage({ acc, onBack }: { acc: Account; onBack: () => void }) {
  const [fix, setFix] = useState(acc.status.state !== 'connected');
  const n = NETWORKS[acc.network];
  return (
    <>
      <div className="ios-hero">
        <span className="ios-icon xl" style={{ background: n.color }}><b>{n.short}</b></span>
        <h3>{acc.label}</h3>
        <small className={`state ${acc.status.state}`}>{acc.status.self ? `${acc.status.self} · ` : ''}{STATE_TEXT[acc.status.state]}{acc.status.state === 'error' && acc.status.message ? `: ${serverText(acc.status.message)}` : ''}</small>
      </div>
      {fix && acc.status.state !== 'connected' && <div className="ios-card pad"><LinkStatus acc={acc} onClose={() => setFix(false)} /></div>}
      <div className="ios-card">
        {acc.status.state !== 'connected' && !fix && <Row tile={<Tile color="#ff9500" icon="key" />} title={T('Anmeldung beheben')} onClick={() => setFix(true)} />}
        <Row tile={<Tile color="#007aff" icon="refresh" />} title={T('Neu verbinden')} chevron={false} onClick={() => api.restartAccount(acc.id)} />
      </div>
      {acc.network === 'email' && <div className="ios-card pad"><EmailSettings id={acc.id} /></div>}
      {acc.network === 'signal' && <div className="ios-card pad"><SignalChallenge acc={acc} /></div>}
      <div className="ios-card">
        <Row title={T('Messenger trennen')} danger chevron={false}
          onClick={async () => { if (confirm(T('{0} wirklich trennen? Die Chats werden aus Chorus gelöscht (nicht auf dem Handy).', acc.label))) { await api.removeAccount(acc.id); onBack(); } }} />
      </div>
      <p className="ios-foot">{T('Beim Trennen werden nur die Daten in Chorus gelöscht. Auf deinem Handy bleibt alles, wie es ist.')}</p>
    </>
  );
}

/** Signal: Spam-Bestätigung (Captcha) einreichen, wenn Signal das Senden sperrt */
function SignalChallenge({ acc }: { acc: Account }) {
  const [v, setV] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [open, setOpen] = useState(false);
  const need = !!acc.status.challenge;
  if (!need && !open && !msg) return <button className="link-btn" onClick={() => setOpen(true)}>{T('Spam-Bestätigung')}</button>;
  const send = async () => {
    setBusy(true); setMsg('');
    try { await api.input(acc.id, 'captcha', v); setV(''); setMsg(T('Bestätigt. Senden sollte jetzt wieder gehen.')); }
    catch (e: any) { setMsg(serverText(e?.message ?? String(e))); }
    setBusy(false);
  };
  return (
    <div className="sig-challenge">
      <b>{T('Spam-Bestätigung')}</b>
      {need ? <p>{T('Signal hat das Senden für Chorus gesperrt, bis du ein kurzes Rätsel löst.')}</p>
        : <p>{T('Signal verlangt das nur, wenn Senden mit „Bestätigung gegen Spam“ scheitert. Dann hier lösen. Wird gerade keine verlangt, schick zuerst eine Nachricht, damit Signal sie anfordert.')}</p>}
      <ol>
        <li>{T('Rätsel öffnen und lösen (am besten im selben WLAN wie der Chorus-Server):')} <a href="https://signalcaptchas.org/challenge/generate.html" target="_blank" rel="noreferrer">signalcaptchas.org</a></li>
        <li>{T('Danach erscheint „Open Signal“. Den Link dahinter kopieren (lange drücken bzw. Rechtsklick → Link kopieren), er beginnt mit signalcaptcha://')}</li>
        <li>{T('Hier einfügen und bestätigen:')}</li>
      </ol>
      <input value={v} onChange={(e) => setV(e.target.value)} placeholder="signalcaptcha://…" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
      <button className="btn primary wide" disabled={busy || !v.trim() || !need} onClick={send}>{busy ? T('Einen Moment …') : T('Bestätigen')}</button>
      {msg && <small>{msg}</small>}
    </div>
  );
}

/** E-Mail: Signaturen, Newsletter, Zugangsdaten */
function EmailSettings({ id }: { id: string }) {
  const [c, setC] = useState<(EmailConfig & { password?: string }) | null>(null);
  const [others, setOthers] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { api.emailConfig(id).then((x) => { setC(x); setOthers((x.hideSignatures ?? []).join('\n\n---\n\n')); }).catch((e) => setMsg(e.message)); }, [id]);
  if (!c) return <small className="muted">{msg || T('Lade …')}</small>;
  const set = (k: keyof EmailConfig | 'password') => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setC({ ...c, [k]: e.target.value });
  const save = async () => {
    setBusy(true); setMsg('');
    try {
      await api.setEmailConfig(id, { ...c, imapPort: Number(c.imapPort) || 993, smtpPort: Number(c.smtpPort) || 465, hideSignatures: others.split(/\n\s*---\s*\n/).map((x) => x.trim()).filter(Boolean) });
      setC({ ...c, password: '' }); setMsg(T('Gespeichert. Das Postfach wird neu verbunden.'));
    } catch (e: any) { setMsg(e.message); } finally { setBusy(false); }
  };
  return (
    <div className="stack">
      <label className="field"><span>{T('Meine Signatur')}</span>
        <textarea className="input" rows={4} value={c.signature ?? ''} onChange={set('signature')} placeholder={T('Viele Grüße\nWayne')} />
      </label>
      <small className="muted">{T('Wird an jede gesendete Mail angehängt und in den Blasen nicht angezeigt.')}</small>
      <label className="field"><span>{T('Signaturen anderer ausblenden')}</span>
        <textarea className="input" rows={5} value={others} onChange={(e) => setOthers(e.target.value)} placeholder={T('Anna Berger\nMusterfirma GmbH\nTel. 0170 …\n---\nnächste Signatur')} />
      </label>
      <small className="muted">{T('Signaturen einfach hineinkopieren, mehrere durch eine Zeile mit „---“ trennen. Ab der ersten Zeile einer Signatur wird der Rest der Mail ausgeblendet. Signaturen nach „-- “, „Von meinem iPhone gesendet“ und zitierte Verläufe blendet Chorus ohnehin aus.')}</small>
      <label className="toggle">
        <input type="checkbox" checked={c.hideBulk !== false} onChange={(e) => setC({ ...c, hideBulk: e.target.checked })} />
        <span><b>{T('Newsletter ausblenden')}</b><small>{T('Mails mit Abmelde-Link und automatische Mails erscheinen nicht als Chat (gilt für neue Mails).')}</small></span>
      </label>
      <label className="field"><span>{T('Absendername')}</span><input className="input" value={c.name ?? ''} onChange={set('name')} /></label>
      <label className="field"><span>{T('Neues (App-)Passwort')}</span><input className="input" type="password" autoComplete="off" value={c.password ?? ''} onChange={set('password')} placeholder={T('leer lassen = unverändert')} /></label>
      <label className="field"><span>{T('Benutzername')}</span><input className="input" value={c.user ?? ''} onChange={set('user')} placeholder={c.address} /></label>
      <div className="row" style={{ gap: 8, alignItems: 'flex-end' }}>
        <label className="field grow"><span>{T('IMAP-Server')}</span><input className="input" value={c.imapHost} onChange={set('imapHost')} /></label>
        <label className="field" style={{ width: 90 }}><span>{T('Port')}</span><input className="input" inputMode="numeric" value={c.imapPort ?? 993} onChange={set('imapPort')} /></label>
      </div>
      <div className="row" style={{ gap: 8, alignItems: 'flex-end' }}>
        <label className="field grow"><span>{T('SMTP-Server')}</span><input className="input" value={c.smtpHost} onChange={set('smtpHost')} /></label>
        <label className="field" style={{ width: 90 }}><span>{T('Port')}</span><input className="input" inputMode="numeric" value={c.smtpPort ?? 465} onChange={set('smtpPort')} /></label>
      </div>
      {msg && <small className="muted">{msg}</small>}
      <button className="btn primary wide" disabled={busy} onClick={save}>{busy ? T('Speichere …') : T('Speichern')}</button>
    </div>
  );
}

/** GIF-Schlüssel (vorher nur über das Zahnrad im GIF-Fenster erreichbar) */
function GifPage() {
  const [cfg, setCfg] = useState<GifSettings | null>(null);
  const [msg, setMsg] = useState('');
  useEffect(() => { api.gifSettings().then(setCfg).catch((e) => setMsg(e.message)); }, []);
  if (!cfg) return <div className="ios-card pad"><small className="muted">{msg || T('Lade …')}</small></div>;
  return (<>
    {cfg.enabled && <div className="ios-card pad"><span className="key-ok"><Icon name="check" size={16} />{T('GIF-Suche ist eingerichtet ({0})', cfg.provider === 'klipy' ? 'KLIPY' : 'GIPHY')}</span></div>}
    <div className="ios-card pad"><GifSetup cfg={cfg} onSaved={(c) => { setCfg(c); setMsg(T('Gespeichert.')); }} /></div>
    {msg && <p className="ios-foot">{msg}</p>}
  </>);
}

/** Labor: selten gebrauchte Funktionen ausblenden (nichts wird gelöscht) */
function LabsPage() {
  const [, tick] = useState(0);
  return (<>
    <div className="ios-card">
      {LABS.map((l) => (
        <label key={l.id} className="ios-row toggle-row">
          <span className="ios-row-main">
            <span className="ios-row-text"><span className="ios-title">{l.title}</span><small>{l.hint}</small></span>
            <input type="checkbox" className="switch" checked={labOn(l.id as Lab)} onChange={(e) => { setLab(l.id as Lab, e.target.checked); tick((n) => n + 1); }} />
          </span>
        </label>
      ))}
    </div>
    <p className="ios-foot">{T('Ausgeschaltet verschwindet die Funktion nur aus Menüs und Knöpfen. Einstellungen und Daten bleiben erhalten, Einschalten bringt alles zurück.')}</p>
  </>);
}

/** Unsichtbar lesen: Chorus schickt keine Lesebestätigungen (einzelne Chats: Chat-Menü) */
function StealthToggle() {
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => { api.stealth().then((r) => setOn(r.on)).catch(() => setOn(false)); }, []);
  return (
    <label className="toggle">
      <input type="checkbox" checked={!!on} disabled={on === null} onChange={async (e) => setOn((await api.setStealth(e.target.checked)).on)} />
      <span><b>{T('Unsichtbar lesen')}</b><small>{T('Chorus schickt keine Lesebestätigungen (blaue Haken). Gilt für alle Chats; für einzelne Chats geht es im Chat-Menü. Was du am Handy liest, meldet das Handy weiterhin.')}</small></span>
    </label>
  );
}

/** Passkeys: Anmelden mit Face ID / Touch ID auf allen Geräten, auf denen der Passkey synchronisiert ist */
function PasskeySection({ pid, name }: { pid: string; name: string }) {
  const [list, setList] = useState<PasskeyInfo[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  useEffect(() => { if (passkeySupported()) void api.passkeys().then((r) => setList(r.passkeys)).catch(() => setList([])); }, [pid]);
  if (!list) return null;
  const add = async () => {
    setBusy(true); setMsg('');
    try {
      await addPasskey(pid, name, list.map((k) => k.id));
      setList((await api.passkeys()).passkeys);
      await disableFaceId(pid); // die alte Variante „nur dieses Gerät“ wird damit überflüssig
      setMsg(T('Passkey angelegt. Auf dem Anmeldebildschirm jetzt „Mit Passkey anmelden“ tippen.'));
    } catch (e: any) {
      const m = e?.message;
      setMsg(m === 'kein-prf' ? T('Dieser Passwort-Manager kann mit dem Passkey keine Daten entschlüsseln (z. B. Bitwarden bisher nicht). Bitte beim Anlegen „Passwörter“ (iCloud-Schlüsselbund) wählen. Auf dem iPhone: Einstellungen › Allgemein › AutoFill & Passwörter › „Passwörter“ einschalten.')
        : m === 'bestaetigen' ? T('Passkey angelegt. Tippe noch einmal auf „Passkey hinzufügen“, um Face ID zu bestätigen.')
        : m === 'schon-da' ? T('Auf diesem Gerät bzw. in diesem Passwort-Manager gibt es schon einen Passkey für Chorus.')
        : m === 'abgebrochen' ? T('Abgebrochen.') : m ?? String(e));
    } finally { setBusy(false); }
  };
  const remove = async (k: PasskeyInfo) => {
    if (!confirm(T('Passkey „{0}“ entfernen? Damit kann man sich nicht mehr anmelden. Im Passwort-Manager kannst du ihn danach auch löschen.', k.label))) return;
    setList((await api.removePasskey(k.id)).passkeys);
  };
  return (<>
    <p className="ios-caption">{T('Passkeys (Face ID / Touch ID)')}</p>
    <div className="ios-card pad stack">
      <small className="muted">{T('Anmelden ohne Passwort, wie bei anderen Apps. Der Passkey wird im iCloud-Schlüsselbund gespeichert und gilt auf allen deinen Apple-Geräten. Dein Passwort bleibt zusätzlich gültig.')}</small>
      {list.map((k) => (
        <div key={k.id} className="row gap" style={{ alignItems: 'center' }}>
          <span className="grow">🔐 {k.label}{k.lastUsed && <small className="muted"> · {T('zuletzt {0}', new Date(k.lastUsed).toLocaleDateString())}</small>}</span>
          <button type="button" className="btn ghost" onClick={() => void remove(k)}>{T('Entfernen')}</button>
        </div>
      ))}
      <button type="button" className="btn primary" disabled={busy} onClick={() => void add()}>{busy ? T('Einen Moment …') : T('Passkey hinzufügen')}</button>
      {msg && <small className="muted">{msg}</small>}
    </div>
  </>);
}

/** Face ID / Touch ID statt Passwort (Passkey mit PRF, nur dieses Gerät) – alte Variante, nur noch zum Ausschalten sichtbar */
function FaceIdSection({ pid, name }: { pid: string; name: string }) {
  const [ok, setOk] = useState<boolean | null>(null);
  const [on, setOn] = useState(false);
  const [pw, setPw] = useState('');
  const [needPw, setNeedPw] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  useEffect(() => { void faceIdSupported().then(setOk); void faceIdEnabled(pid).then(setOn); }, [pid]);
  if (!ok || !on) return null;
  const turnOn = async () => {
    setBusy(true); setMsg('');
    try {
      let key = await keyStore.get(pid);
      if (!key) {
        if (!pw) { setNeedPw(true); return; }
        const kdf = (await api.state()).profiles.find((p) => p.id === pid)?.kdf;
        if (!kdf) throw new Error(T('Profil nicht gefunden'));
        key = await deriveKey(pw, kdf.salt, kdf.iterations);
        await api.unlock(pid, key, undefined, true).catch((e: any) => { if (e.status === 401 && !e.data?.need2fa) throw new Error(T('Passwort stimmt nicht.')); });
      }
      await enableFaceId(pid, name, key);
      await keyStore.clear(pid); // ab jetzt nur noch mit Face ID (oder Passwort)
      clearSnapshot();
      setOn(true); setNeedPw(false); setPw('');
      setMsg(T('Eingeschaltet. Beim nächsten Öffnen entsperrst du Chorus mit Face ID bzw. Touch ID.'));
    } catch (e: any) {
      setMsg(e.message === 'kein-prf' ? T('Der Passkey wurde bei einem Anbieter gespeichert, der das nicht kann. Auf dem iPhone: Einstellungen › Allgemein › AutoFill & Passwörter › „Passwörter“ einschalten und beim Speichern des Passkeys „Passwörter“ (iCloud-Schlüsselbund) wählen.')
        : e.message === 'bestaetigen' ? T('Passkey angelegt. Tippe den Schalter noch einmal an, um Face ID zu bestätigen.')
        : e.message === 'abgebrochen' ? T('Abgebrochen.') : e.message ?? String(e));
    } finally { setBusy(false); }
  };
  const turnOff = async () => { await disableFaceId(pid); setOn(false); setMsg(T('Ausgeschaltet. Beim nächsten Öffnen brauchst du wieder dein Passwort.')); };
  return (<>
    <p className="ios-caption">{T('Face ID / Touch ID')}</p>
    <div className="ios-card pad stack">
      <label className="toggle">
        <input type="checkbox" checked={on} disabled={busy} onChange={(e) => void (e.target.checked ? turnOn() : turnOff())} />
        <span><b>{T('Mit Face ID / Touch ID entsperren')}</b><small>{T('Statt des Passworts. Der Schlüssel liegt dann nur versiegelt auf diesem Gerät, „angemeldet bleiben“ ohne Abfrage entfällt hier.')}</small></span>
      </label>
      {needPw && !on && <form className="row gap" onSubmit={(e) => { e.preventDefault(); void turnOn(); }}>
        <input className="input grow" type="password" autoComplete="current-password" placeholder={T('Passwort zur Bestätigung')} value={pw} onChange={(e) => setPw(e.target.value)} autoFocus />
        <button className="btn primary" disabled={busy || !pw}>{T('Weiter')}</button>
      </form>}
      {msg && <small className="muted">{msg}</small>}
    </div>
  </>);
}
