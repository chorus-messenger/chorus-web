import type { ReactNode } from 'react';
import { Icon } from './Icon';

/** Farbiges, abgerundetes Quadrat wie in den iOS-Einstellungen */
export function Tile({ color, icon, letter }: { color: string; icon?: string; letter?: string }) {
  return <span className="ios-icon" style={{ background: color }} aria-hidden="true">{icon ? <Icon name={icon} size={17} /> : <b>{letter}</b>}</span>;
}

/** Zeile einer iOS-Liste; `id` erlaubt es, sie beim Zurückgehen wieder zu fokussieren */
export function Row({ id, tile, title, sub, value, onClick, chevron = true, danger }: {
  id?: string; tile?: ReactNode; title: ReactNode; sub?: ReactNode; value?: ReactNode; onClick?: () => void; chevron?: boolean; danger?: boolean;
}) {
  return (
    <button id={id} className={`ios-row${danger ? ' danger' : ''}`} onClick={onClick}>
      {tile}
      <span className="ios-row-main">
        <span className="ios-row-text"><span className="ios-title">{title}</span>{sub && <small>{sub}</small>}</span>
        {value != null && <span className="ios-value">{value}</span>}
        {chevron && <Icon name="chevron" size={18} />}
      </span>
    </button>
  );
}
