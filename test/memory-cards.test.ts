import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CARD_BACKS, CARD_FACES, CardStore } from '../src/plugins/memory/cards.ts';

function tempRoot(): string {
  return mkdtempSync(join(process.cwd(), '.harness', 'cards-'));
}

test('卡册：卡面/卡背目录、强制掉落与持久化', () => {
  const root = tempRoot();
  let tick = 0;
  const store = new CardStore({
    root,
    random: () => {
      tick += 1;
      return [0.1, 0.2, 0.3, 0.4, 0.5][tick % 5];
    },
    now: () => new Date('2026-11-30T00:00:00.000Z'),
  });
  assert.equal(CARD_FACES.length, 12);
  assert.equal(CARD_BACKS.length, 3);
  const card = store.draw('easter', 1, true);
  assert.ok(card);
  assert.ok(card.cardId.startsWith('card_'));
  assert.ok(CARD_FACES.some((face) => face.id === card.faceId));
  assert.ok(CARD_BACKS.some((back) => back.id === card.backId));

  const reopened = new CardStore({ root });
  assert.equal(reopened.list().length, 1);
  assert.equal(reopened.list()[0].cardId, card.cardId);
});

test('卡册：归档标记幂等', () => {
  const root = tempRoot();
  const store = new CardStore({ root });
  assert.equal(store.archive('ep_demo'), true);
  assert.equal(store.archive('ep_demo'), false);
  assert.equal(store.isArchived('ep_demo'), true);
  assert.deepEqual(new CardStore({ root }).archived(), ['ep_demo']);
});

test('卡册：未命中概率时不掉落', () => {
  const root = tempRoot();
  const store = new CardStore({ root, random: () => 0.99 });
  assert.equal(store.draw('learn', 0.2), null);
  assert.equal(store.list().length, 0);
});
