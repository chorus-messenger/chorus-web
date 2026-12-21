import { useEffect, useState, useSyncExternalStore } from 'react';
import type { Account, Chat } from '../api';
import type { Filter } from '../App';
import type { NavLayout } from '../navLayout';
import { isSnoozed } from '../snooze';
import { Icon } from './Icon';
import { Avatar } from './Rail';
import { NavIcon } from './NavLayoutPage';
import { T } from '../i18n';

/** Schmal (nur Symbole) oder breit: auf jedem Gerät eigene Wahl (nicht synchronisiert) */
const SIDE_KEY = 'inbox:sideCollapsed';
const sideListeners = new Set<() => void>();
const applyCollapsed = () => document.documentElement.classList.toggle('side-collapsed', localStorage.getItem(SIDE_KEY) === '1');
applyCollapsed();
function useCollapsed(): [boolean, (v: boolean) => void] {
  const v = useSyncExternalStore((l) => { sideListeners.add(l); return () => { sideListeners.delete(l); }; }, () => localStorage.getItem(SIDE_KEY) === '1');
  return [v, (next) => { localStorage.setItem(SIDE_KEY, next ? '1' : '0'); applyCollapsed(); sideListeners.forEach((l) => l()); }];
}

/** Dunkle Seitenleiste wie in Photon (iPad und Computer): Bereiche und darunter die Postfächer von „Chats“ */
export function Sidebar({ layout, filter, setFilter, chats, accounts, me, home, mine, settings, onHome, onMine, onSettings, onProfile, leaveSettings }: {
  layout: NavLayout; filter: Filter; setFilter: (f: Filter) => void; chats: Chat[]; accounts: Account[];
  me?: { name: string; avatar?: string | null } | null;
  /** Heute ist zu sehen (kein Chat offen) / Meins offen / Einstellungen offen */
  home: boolean; mine: boolean; settings: boolean;
  onHome: () => void; onMine: () => void; onSettings: () => void; onProfile: () => void;
  /** Einstellungen schließen, danach then() */
  leaveSettings: (then: () => void) => void;
}) {
  const [collapsed, setCollapsed] = useCollapsed();
  // Heute nur hervorheben, wenn es ausdrücklich gewählt wurde (nicht dauerhaft, nur weil kein Chat offen ist)
  const [today, setToday] = useState(false);
  useEffect(() => { if (!home) setToday(false); }, [home]);
  const [open, setOpen] = useState(() => localStorage.getItem('inbox:navChatsOpen') !== '0');
  const toggle = () => setOpen((o) => { localStorage.setItem('inbox:navChatsOpen', o ? '0' : '1'); return !o; });
  const counts = (pred: (c: Chat) => boolean) => chats.reduce((n, c) => n + (pred(c) && !c.muted && !c.archived && !isSnoozed(c) ? c.unread : 0), 0);
  const total = counts(() => true);
  const archived = chats.filter((c) => c.archived && c.lastTs > 0).length;
  const snoozed = chats.filter((c) => isSnoozed(c)).length;
  const todayOn = today && home && !settings && !mine;
  const inList = !filter.archived && !filter.snoozed;
  const leave = (then: () => void) => (settings ? leaveSettings(then) : then());
  const only = (f: Partial<Filter>) => leave(() => { setToday(false); setFilter({ nets: [], unread: false, archived: false, snoozed: false, ...f }); });
  const badState = (n: Chat['network']) => accounts.filter((a) => a.network === n).some((a) => a.status.state !== 'connected' && a.status.state !== 'connecting');
  const num = (n: number) => (n > 999 ? '999+' : String(n));

  return (
    <aside className="sidebar" aria-label={T('Bereiche')}>
      <div className="sb-head">
        <img src="/icon.svg?v=5" alt="" className="sb-logo" />
        <span className="sb-name">Chorus</span>
      </div>
      <nav className="sb-nav">
        {layout.pages.map((e) => {
          if (e.key === 'chats') {
            const lit = inList && !settings && !todayOn && !open;
            return (
              <div key="chats" className="sb-group">
                <button className={`sb-item${lit ? ' on' : ''}${inList && !settings && !todayOn && open ? ' lit' : ''}`} onClick={() => { if (!inList || settings) { only({}); if (!open) toggle(); } else toggle(); }}
                  title={e.label} aria-expanded={open}>
                  <span className="sb-ic"><NavIcon e={e} />{!open && total > 0 && <i className="sb-dot" />}</span>
                  <span className="sb-label">{e.label}</span>
                  {!open && total > 0 && <span className="sb-count">{num(total)}</span>}
                  <span className={`sb-fold${open ? ' open' : ''}`}><Icon name="chevron" size={15} /></span>
                </button>
                <div className={`sb-sub${open ? ' open' : ''}`} inert={!open}>
                  <div className="sb-sub-in">
                    {layout.boxes.map((b) => {
                      const on = inList && !settings && !todayOn && (b.key === 'all' ? !filter.nets.length && !filter.unread : b.unread ? filter.unread && !filter.nets.length : !!b.net && filter.nets.length === 1 && filter.nets[0] === b.net && !filter.unread);
                      const n = b.key === 'all' ? total : b.unread ? total : b.net ? counts((c) => c.network === b.net) : 0;
                      const warn = !!b.net && badState(b.net);
                      return (
                        <button key={b.key} className={`sb-item sb-box${on ? ' on' : ''}`} title={b.label} aria-current={on ? 'true' : undefined}
                          onClick={() => only(b.key === 'all' ? {} : b.unread ? { unread: true } : { nets: [b.net!] })}>
                          <span className="sb-ic"><NavIcon e={b} size={18} />{(warn || n > 0) && <i className={`sb-dot${warn ? ' warn' : ''}`} />}</span>
                          <span className="sb-label">{b.label}</span>
                          {warn ? <span className="sb-warn" title={T('Verbindung prüfen')}><Icon name="alert" size={14} /></span>
                            : n > 0 && b.key !== 'unread' && <span className="sb-count">{num(n)}</span>}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            );
          }
          const on = !settings && (e.key === 'today' ? todayOn && inList : e.key === 'mine' ? mine : e.key === 'archive' ? !!filter.archived : !!filter.snoozed);
          const n = e.key === 'archive' ? archived : e.key === 'snoozed' ? snoozed : 0;
          return (
            <button key={e.key} className={`sb-item${on ? ' on' : ''}`} title={e.label} aria-current={on ? 'page' : undefined}
              onClick={() => {
                if (e.key === 'today') leave(() => { setToday(true); onHome(); if (!inList) setFilter({ ...filter, archived: false, snoozed: false }); });
                else if (e.key === 'mine') leave(() => { setToday(false); onMine(); });
                else only(e.key === 'archive' ? { archived: true } : { snoozed: true });
              }}>
              <span className="sb-ic"><NavIcon e={e} /></span>
              <span className="sb-label">{e.label}</span>
              {n > 0 && <span className="sb-count muted">{num(n)}</span>}
            </button>
          );
        })}
      </nav>
      <div className="sb-foot">
        <button className="sb-item sb-collapse" onClick={() => setCollapsed(!collapsed)} title={collapsed ? T('Seitenleiste aufklappen') : T('Seitenleiste einklappen')}>
          <span className="sb-ic"><Icon name={collapsed ? 'panelopen' : 'panelclose'} size={20} /></span>
          <span className="sb-label">{collapsed ? T('Aufklappen') : T('Einklappen')}</span>
        </button>
        <button className={`sb-item${settings ? ' on' : ''}`} onClick={onSettings} title={T('Einstellungen')}>
          <span className="sb-ic"><Icon name="settings" size={20} /></span>
          <span className="sb-label">{T('Einstellungen')}</span>
        </button>
        {me && (
          <button className="sb-me" onClick={onProfile} title={T('Mein Profil')}>
            <Avatar name={me.name} src={me.avatar} size={36} />
            <span className="sb-label"><b>{me.name}</b><small>{T('Profil')}</small></span>
          </button>
        )}
      </div>
    </aside>
  );
}
