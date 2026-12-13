import { lazy, type ComponentType } from 'react';

/**
 * Selten gebrauchte Teile erst laden, wenn sie gebraucht werden (eigene Dateien im Build).
 * Die App startet dadurch schneller; Einstellungen, Editoren usw. kommen beim ersten Öffnen nach.
 */
export function lazyNamed<M extends Record<string, unknown>, K extends keyof M>(load: () => Promise<M>, name: K) {
  return lazy(async () => ({ default: (await load())[name] as ComponentType<any> })) as unknown as M[K];
}
