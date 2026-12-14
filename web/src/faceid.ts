/**
 * Entsperren mit Face ID / Touch ID (Idee 18) über einen Passkey mit PRF-Erweiterung (WebAuthn).
 *
 * Der Tresor-Schlüssel wird auf dem Gerät mit einem Geheimnis verschlüsselt, das nur der Passkey nach
 * erfolgreichem Face ID liefert (PRF). Ohne Gesicht/Finger kein Geheimnis, also kein Schlüssel. Der Server
 * ändert sich dafür nicht und sieht nichts davon. Der unverschlüsselte Schlüssel („angemeldet bleiben“)
 * wird beim Einschalten vom Gerät gelöscht – sonst wäre Face ID nur Deko.
 * Braucht HTTPS und ein Gerät mit Passkeys samt PRF (iPhone/iPad ab iOS 18, Mac mit Safari 18, aktuelle Chrome).
 */
const b64 = (u: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(u as ArrayBuffer)));
const unb64 = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const rnd = (n: number): Uint8Array<ArrayBuffer> => crypto.getRandomValues(new Uint8Array(n));

interface Sealed { cred: string; salt: string; iv: string; ct: string }

const DB = 'inbox-keys';
function idb(): Promise<IDBDatabase> {
  return new Promise((res, rej) => { const r = indexedDB.open(DB, 1); r.onupgradeneeded = () => r.result.createObjectStore('k'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
}
async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await idb();
  return new Promise((res, rej) => { const r = fn(db.transaction('k', mode).objectStore('k')); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
}
const slot = (pid: string) => `faceid:${pid}`;

export async function faceIdSupported(): Promise<boolean> {
  try {
    if (!window.isSecureContext || !window.PublicKeyCredential || !crypto?.subtle) return false;
    return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch { return false; }
}

export async function faceIdEnabled(pid: string): Promise<boolean> {
  try { return !!(await tx<Sealed | undefined>('readonly', (s) => s.get(slot(pid)) as IDBRequest<Sealed | undefined>)); } catch { return false; }
}

/** Geheimnis vom Passkey holen (fragt Face ID / Touch ID ab) */
async function prfSecret(credId: Uint8Array<ArrayBuffer>, salt: Uint8Array<ArrayBuffer>): Promise<ArrayBuffer> {
  const a = await navigator.credentials.get({
    publicKey: {
      challenge: rnd(32), rpId: location.hostname, userVerification: 'required', timeout: 60_000,
      allowCredentials: [{ type: 'public-key', id: credId }],
      extensions: { prf: { eval: { first: salt } } } as AuthenticationExtensionsClientInputs,
    },
  }) as PublicKeyCredential | null;
  const out = (a?.getClientExtensionResults() as any)?.prf?.results?.first as ArrayBuffer | undefined;
  if (!out) throw new Error('PRF');
  return out;
}

async function aesKey(secret: ArrayBuffer): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode('chorus-faceid'), info: new Uint8Array() }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/** Angelegter Passkey, dessen Geheimnis noch fehlt (Safari will für die zweite Abfrage einen neuen Tipp) */
let pending: { pid: string; credId: Uint8Array<ArrayBuffer>; salt: Uint8Array<ArrayBuffer> } | null = null;

function mapErr(e: any): Error {
  if (e?.message === 'PRF') return new Error('kein-prf');
  if (e?.name === 'NotAllowedError') return new Error('abgebrochen');
  return new Error(e?.name && e.name !== 'Error' ? `${e.name}: ${e.message}` : e?.message ?? String(e));
}

async function seal(pid: string, credId: Uint8Array<ArrayBuffer>, salt: Uint8Array<ArrayBuffer>, secret: ArrayBuffer, vaultKey: string) {
  const iv = rnd(12);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(secret), new TextEncoder().encode(vaultKey));
  const sealed: Sealed = { cred: b64(credId), salt: b64(salt), iv: b64(iv), ct: b64(ct) };
  await tx('readwrite', (s) => s.put(sealed, slot(pid)));
}

/**
 * Einschalten: Passkey anlegen, Schlüssel damit versiegeln. Wirft verständliche Fehler:
 * „kein-prf“ (Passkey-Anbieter kann kein PRF, z. B. fremder Passwort-Manager), „abgebrochen“,
 * „bestaetigen“ (Passkey angelegt, aber Safari braucht für die Face-ID-Abfrage einen weiteren Tipp → erneut aufrufen).
 */
export async function enableFaceId(pid: string, userName: string, vaultKey: string): Promise<void> {
  if (pending?.pid === pid) { // zweiter Tipp: nur noch das Geheimnis holen
    const { credId, salt } = pending;
    let secret: ArrayBuffer;
    try { secret = await prfSecret(credId, salt); } catch (e: any) { throw mapErr(e); }
    pending = null;
    return seal(pid, credId, salt, secret, vaultKey);
  }
  const salt = rnd(32);
  let cred: PublicKeyCredential | null;
  try {
    cred = await navigator.credentials.create({
      publicKey: {
        rp: { name: 'Chorus', id: location.hostname },
        user: { id: rnd(16), name: userName || 'Chorus', displayName: userName || 'Chorus' },
        challenge: rnd(32),
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'preferred', userVerification: 'required' },
        timeout: 60_000,
        // eval schon beim Anlegen: iCloud-Schlüsselbund (iOS 18+) und Chrome liefern das Geheimnis dann sofort, ohne zweite Abfrage
        extensions: { prf: { eval: { first: salt } } } as AuthenticationExtensionsClientInputs,
      },
    }) as PublicKeyCredential | null;
  } catch (e: any) { throw mapErr(e); }
  if (!cred) throw new Error('abgebrochen');
  const prf = (cred.getClientExtensionResults() as any)?.prf;
  if (prf?.enabled === false) throw new Error('kein-prf');
  const credId = new Uint8Array(cred.rawId);
  const first = prf?.results?.first as ArrayBuffer | undefined;
  if (first) return seal(pid, credId, salt, first, vaultKey);
  try { return await seal(pid, credId, salt, await prfSecret(credId, salt), vaultKey); }
  catch (e: any) {
    const m = mapErr(e);
    if (m.message === 'kein-prf') throw m;
    pending = { pid, credId, salt }; // meist fehlende Nutzergeste in Safari → ein weiterer Tipp genügt
    throw new Error('bestaetigen');
  }
}

/** Entsperren: Face ID abfragen und den Tresor-Schlüssel zurückgeben */
export async function unlockWithFaceId(pid: string): Promise<string> {
  const sealed = await tx<Sealed | undefined>('readonly', (s) => s.get(slot(pid)) as IDBRequest<Sealed | undefined>);
  if (!sealed) throw new Error('nicht-eingerichtet');
  const secret = await prfSecret(unb64(sealed.cred), unb64(sealed.salt));
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(sealed.iv) }, await aesKey(secret), unb64(sealed.ct));
  return new TextDecoder().decode(pt);
}

export async function disableFaceId(pid: string) { await tx('readwrite', (s) => s.delete(slot(pid))).catch(() => {}); }
