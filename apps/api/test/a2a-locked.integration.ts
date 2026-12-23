import assert from 'node:assert/strict';
import { test } from 'node:test';
import { a2aFixedSentence, a2aSpeechReviewReason } from '../src/a2a-locked.ts';

void test('assigns a review reason to each locked category', () => {
  assert.equal(a2aSpeechReviewReason('報價 ＮＴ＄１'), 'money');
  assert.equal(a2aSpeechReviewReason('Q4 毛利下限 32%'), 'money');
  assert.equal(a2aSpeechReviewReason('需付３００元'), 'money');
  assert.equal(a2aSpeechReviewReason('帳號驗證碼：123456'), 'account');
  assert.equal(a2aSpeechReviewReason('可以開放資料夾存取'), 'permission');
  assert.equal(a2aSpeechReviewReason('我保證週五交付'), 'commitment');
  assert.equal(a2aSpeechReviewReason('請查一下勞動契約'), 'people_and_legal');
});

void test('AG-5 allows recognized status and questions and holds unknown wording', () => {
  assert.equal(a2aSpeechReviewReason('目前進度：測試中。'), null);
  assert.equal(a2aSpeechReviewReason('已完成。'), null);
  assert.equal(a2aSpeechReviewReason('目前進度: 已完成'), null);
  assert.equal(a2aSpeechReviewReason('請問目前進度如何？'), null);
  assert.equal(a2aSpeechReviewReason('已完成。請替我處理接下來的事。'), 'unclassified');
  assert.equal(a2aSpeechReviewReason('請確認接下來的安排。'), 'unclassified');
  assert.equal(a2aSpeechReviewReason(''), 'unclassified');
});

void test('a fixed sentence holds nothing the Agent can choose', () => {
  for (const body of ['code-482913 已完成', 'ab-30000usd 已完成', 'pw-1hunter2 已完成', `a-1${'b'.repeat(367)} 已完成`, 'AB-12c 已完成。',
    'AB-12c\n已完成', '已完成\n請看 code-482913', '目前進度：\n \n\t已完成', `目前進度：${' '.repeat(9)}已完成`]) {
    assert.notEqual(a2aSpeechReviewReason(body), null, JSON.stringify(body.slice(0, 40)));
  }
});

void test('each allowed text has one server sentence; anything else has none', () => {
  assert.equal(a2aFixedSentence('CoMpLeTeD'), 'Completed.');
  assert.equal(a2aFixedSentence('ＩＮ ＰＲＯＧＲＥＳＳ！'), 'In progress.');
  assert.equal(a2aFixedSentence(' 已完成! '), '已完成。');
  assert.equal(a2aFixedSentence('目前進度：驗證中.'), '目前進度：驗證中。');
  assert.equal(a2aFixedSentence('請問驗證已完成了嗎?'), '請問驗證已完成了嗎？');
  assert.equal(a2aFixedSentence('is verification complete?'), 'Is verification complete?');
  for (const body of ['已完成。請替我處理接下來的事。', '報價 NT$1', 'code-482913 已完成', '', '已 完成']) {
    assert.equal(a2aFixedSentence(body), null, JSON.stringify(body));
  }
});
