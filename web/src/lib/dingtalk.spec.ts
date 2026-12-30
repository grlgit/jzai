/** MC21 钉钉免登的地址处理（node:test，`npx tsx --test src/lib/*.spec.ts`） */
import test from 'node:test';
import assert from 'node:assert/strict';
import { corpIdFromSearch, dingTalkEntryUrl, dingTalkFailureText, isDingTalkEntry, stripDingTalkParams } from './dingtalk';
test('免登地址的识别：dd=1 或钉钉的 UA', () => {
  assert.equal(isDingTalkEntry('?dd=1&corpId=ding1', 'Mozilla/5.0'), true);
  assert.equal(isDingTalkEntry('?panel=x', 'Mozilla/5.0 AliApp(DingTalk/7.0.10)'), true);
  assert.equal(isDingTalkEntry('?dd=0', 'Mozilla/5.0'), false);
  assert.equal(isDingTalkEntry('', ''), false);
});
test('CorpId：钉钉替换后的取出，未替换或不合规的为 null', () => {
  assert.equal(corpIdFromSearch('?dd=1&corpId=ding9a1b'), 'ding9a1b');
  assert.equal(corpIdFromSearch('?dd=1&corpId=$CORPID$'), null);
  assert.equal(corpIdFromSearch('?dd=1&corpId=%24CORPID%24'), null);
  assert.equal(corpIdFromSearch('?dd=1&corpId=a%20b'), null);
  assert.equal(corpIdFromSearch('?dd=1'), null);
});
test('去掉 dd 与 corpId，保留深链参数的原始编码', () => {
  assert.equal(stripDingTalkParams('?dd=1&corpId=ding1&panel=io_jzai_esuite_tasks&r=%2Ft%2F1'), '?panel=io_jzai_esuite_tasks&r=%2Ft%2F1');
  assert.equal(stripDingTalkParams('?dd=1&corpId=ding1'), '');
  assert.equal(stripDingTalkParams(''), '');
});
test('免登地址与服务端同一写法；失败的说明', () => {
  assert.equal(dingTalkEntryUrl('https://ai.example.com/', 'io_jzai_esuite_tasks', '/t/1'), 'https://ai.example.com/?dd=1&corpId=$CORPID$&panel=io_jzai_esuite_tasks&r=%2Ft%2F1');
  assert.equal(dingTalkEntryUrl('', null), '/?dd=1&corpId=$CORPID$');
  assert.equal(dingTalkEntryUrl('https://a', 'bad panel'), 'https://a/?dd=1&corpId=$CORPID$');
  assert.equal(dingTalkFailureText('no_match', 'x'), '没有找到对应的见智账号，请联系管理员开通见智账号');
  assert.equal(dingTalkFailureText(undefined, '钉钉免登失败：xx'), '钉钉免登失败：xx');
});
