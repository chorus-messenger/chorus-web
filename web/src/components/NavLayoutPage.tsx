import { useState } from 'react';
import type { Network } from '../api';
import { NETWORKS } from '../util';
import { NET_LOGOS } from '../netLogos';
import { TAB_COUNT, canHide, useNavLayout, type NavEntry } from '../navLayout';
import { Icon } from './Icon';
import { T } from '../i18n';

/** Symbol eines Eintrags: Messenger als farbiger Buchstabe, sonst das Symbol */
export function NavIcon({ e, size = 20 }: { e: Pick<NavEntry, 'icon'> & { net?: Network }; size?: number }) {
  const logo = e.net && NET_LOGOS[e.net];
  if (logo) return <svg className="nav-logo" width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden><path d={logo} /></svg>;
  if (e.net) return <span className="nav-net" style={{ background: NETWORKS[e.net].color, width: size, height: size, fontSize: size * 0.55 }}>{NETWORKS[e.net].short}</span>;
  return <Icon name={e.icon} size={size} />;
}

/** Einstellungen → Seitenleiste & Tableiste: Reihenfolge (Ziehen oder Pfeile) und Ein-/Ausblenden, wie in Photon */
export function NavLayoutPage({ nets }: { nets: Network[] }) {
  const layout = useNavLayout(nets);
  const [drag, setDrag] = useState<string | null>(null);
  const pages = layout.entries.filter((e) => e.kind === 'page');
  const boxes = layout.entries.filter((e) => e.kind === 'box');
  const tabKeys = new Set<string>(layout.tabs.map((e) => e.key));

  const list = (items: NavEntry[]) => (
    <div className="ios-card nav-edit">
      {items.map((e) => {
        const sib = layout.siblings(e.key);
        const i = sib.indexOf(e.key);
        return (
          <div key={e.key} className={`nav-edit-row${e.hidden ? ' off' : ''}${drag === e.key ? ' dragging' : ''}`}
            draggable={!e.hidden} onDragStart={(ev) => { setDrag(e.key); ev.dataTransfer.effectAllowed = 'move'; }} onDragEnd={() => setDrag(null)}
            onDragOver={(ev) => { if (drag && drag !== e.key && layout.siblings(drag).includes(e.key)) ev.preventDefault(); }}
            onDrop={(ev) => { ev.preventDefault(); if (drag) layout.moveBefore(drag, e.key); setDrag(null); }}>
            <span className="nav-edit-grip" aria-hidden><Icon name="more" size={16} /></span>
            <span className="nav-edit-ic"><NavIcon e={e} /></span>
            <span className="nav-edit-label">{e.label}{tabKeys.has(e.key) && <small className="nav-edit-tag">{T('Tableiste')}</small>}</span>
            <button className="icon-btn small nav-up" disabled={e.hidden || i <= 0} onClick={() => layout.move(e.key, -1)} aria-label={T('Nach oben')} title={T('Nach oben')}><Icon name="chevron" size={16} /></button>
            <button className="icon-btn small nav-down" disabled={e.hidden || i < 0 || i >= sib.length - 1} onClick={() => layout.move(e.key, 1)} aria-label={T('Nach unten')} title={T('Nach unten')}><Icon name="chevron" size={16} /></button>
            <input type="checkbox" className="switch" checked={!e.hidden} disabled={!canHide(e.key)} onChange={(ev) => layout.setHidden(e.key, !ev.target.checked)}
              title={canHide(e.key) ? (e.hidden ? T('Einblenden') : T('Ausblenden')) : T('Immer sichtbar')} aria-label={e.label} />
          </div>
        );
      })}
    </div>
  );

  return (
    <>
      <p className="ios-caption">{T('VORSCHAU TABLEISTE (IPHONE)')}</p>
      <div className="ios-card nav-preview" aria-hidden>
        {layout.tabs.map((e) => <span key={e.key}><NavIcon e={e} size={22} /><small>{e.label}</small></span>)}
        <span><Icon name="more" size={22} /><small>{T('Mehr')}</small></span>
      </div>
      <p className="ios-caption">{T('BEREICHE')}</p>
      {list(pages)}
      <p className="ios-foot muted small">{T('Die ersten {0} sichtbaren Bereiche stehen am iPhone unten in der Tableiste, dazu „Mehr“ mit den übrigen Bereichen und den Einstellungen. Am iPad und Computer stehen alle in der Seitenleiste.', TAB_COUNT)}</p>
      <p className="ios-caption">{T('UNTER „CHATS“')}</p>
      {list(boxes)}
      <p className="ios-foot muted small">{T('Alle Chats, Ungelesen und jeder Messenger einzeln, wie die Postfächer in Photon. Am iPhone über die Filter in der Chatliste.')}</p>
      {layout.customised && <button className="btn ghost" onClick={layout.reset}>{T('Zurücksetzen')}</button>}
    </>
  );
}
