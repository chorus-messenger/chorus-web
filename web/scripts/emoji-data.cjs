// Erzeugt web/src/emojiData.json aus emojibase-data (Unicode-CLDR, deutsch + englisch).
// Aufruf (einmalig bei neuer Unicode-Version):  npx -y -p emojibase-data@latest node web/scripts/emoji-data.cjs
// MAX_VERSION: nur Emojis, die iOS/Android sicher darstellen (16.0 = iOS 18.4).
const path = require('path');
const MAX_VERSION = 16;
const req = (p) => require(require.resolve(p, { paths: [process.cwd(), ...module.paths, ...(process.env.NODE_PATH || '').split(':')] }));
const de = req('emojibase-data/de/data.json');
const en = req('emojibase-data/en/data.json');
const msgDe = req('emojibase-data/de/messages.json');
const msgEn = req('emojibase-data/en/messages.json');
const enBy = new Map(en.map((e) => [e.hexcode, e]));
const words = (e) => [e?.label, ...(e?.tags ?? [])].filter(Boolean).join(' ').toLowerCase();
const groups = msgDe.groups.filter((g) => g.key !== 'component').sort((a, b) => a.order - b.order).map((g) => ({
  key: g.key, de: g.message, en: msgEn.groups.find((x) => x.key === g.key).message, order: g.order, items: [],
}));
for (const e of [...de].sort((a, b) => a.order - b.order)) {
  if (e.version > MAX_VERSION) continue;
  const g = groups.find((x) => x.order === e.group);
  if (!g) continue;
  const item = [e.emoji, words(e), words(enBy.get(e.hexcode))];
  const skins = (e.skins ?? []).filter((s) => typeof s.tone === 'number' && s.version <= MAX_VERSION).sort((a, b) => a.tone - b.tone);
  if (skins.length === 5) item.push(skins.map((s) => s.emoji));
  g.items.push(item);
}
const out = { version: MAX_VERSION, groups: groups.map(({ key, de, en, items }) => ({ key, de, en, items })) };
require('fs').writeFileSync(path.join(__dirname, '../src/emojiData.json'), JSON.stringify(out));
console.log(groups.map((g) => g.key + ':' + g.items.length).join(' '));
