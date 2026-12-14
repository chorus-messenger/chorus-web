/** Dateien an einen Chat übergeben, der vielleicht noch nicht offen ist (z. B. Datei auf einen Chat in der Liste gezogen).
 *  Die Eingabeleiste des Chats holt sie beim Öffnen ab bzw. sofort, wenn er schon offen ist. */
const pending = new Map<string, File[]>();

export function handoffFiles(chatId: string, files: File[]) {
  if (!files.length) return;
  pending.set(chatId, [...(pending.get(chatId) ?? []), ...files]);
  window.dispatchEvent(new CustomEvent('chorus:files', { detail: chatId }));
}

export function takeFiles(chatId: string): File[] {
  const f = pending.get(chatId) ?? [];
  pending.delete(chatId);
  return f;
}
