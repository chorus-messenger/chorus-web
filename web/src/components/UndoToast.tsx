import { undo, useUndo } from '../undo';
import { T } from '../i18n';

/** Hinweis unten mit „Rückgängig“ (gehört zu undo.ts) */
export function UndoToast() {
  const items = useUndo();
  const it = items[items.length - 1];
  if (!it) return null;
  return (
    <div className="undo-toast" key={it.id} role="status">
      <span>{it.label}</span>
      {!it.notice && <><button onClick={() => undo(it.id)}>{T('Rückgängig')}</button><i className="undo-bar" /></>}
    </div>
  );
}
