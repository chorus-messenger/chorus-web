import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { encryptPollVote, optionIndexes, tryDecryptPollVote } from './wapoll.js';

test('WhatsApp-Stimme: verschlüsseln und mit passender LID/Nummer wieder lesen', () => {
  const secret = randomBytes(32);
  const opts = ['Pizza', 'Sushi', 'Döner'];
  const v = encryptPollVote(['Sushi'], { secret, pollMsgId: 'ABC', creator: '111@lid', voter: '222@lid' });
  const sel = tryDecryptPollVote(v, secret, 'ABC', ['49111@s.whatsapp.net', '111@lid'], ['49222@s.whatsapp.net', '222@lid']);
  assert.deepEqual(optionIndexes(opts, sel!), [1]);
  // Falsche Form (Nummer statt LID) passt nicht
  assert.equal(tryDecryptPollVote(v, secret, 'ABC', ['49111@s.whatsapp.net'], ['222@lid']), null);
});
