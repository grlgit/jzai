/**
 * MC21 钉钉开放平台接口（不访问钉钉，替换 fetch）：请求的地址与方法、结果的字段、errcode 与网络错误。
 */
import { DingTalkApiError, DingTalkHttpClient } from './dingtalk.client';
type Call = { url: string; method?: string; body?: string };
function client(replies: unknown[], calls: Call[] = []) {
  const fetchFn = async (
    url: string,
    init?: { method?: string; body?: string },
  ) => {
    calls.push({ url, method: init?.method, body: init?.body });
    const r = replies.shift();
    if (r instanceof Error) throw r;
    return { ok: true, status: 200, json: async () => r };
  };
  return { c: new DingTalkHttpClient(fetchFn, 'https://oapi.test/'), calls };
}
describe('DingTalkHttpClient（MC21）', () => {
  it('取访问凭证：GET gettoken，带 appkey 与 appsecret', async () => {
    const { c, calls } = client([
      { errcode: 0, access_token: 'AT', expires_in: 7200 },
    ]);
    expect(await c.accessToken('k 1', 's&2')).toEqual({
      accessToken: 'AT',
      expiresIn: 7200,
    });
    expect(calls).toEqual([
      {
        url: 'https://oapi.test/gettoken?appkey=k+1&appsecret=s%262',
        method: 'GET',
        body: undefined,
      },
    ]);
  });
  it('免登码换用户与用户详情：POST，结果取 result 中的字段', async () => {
    const { c, calls } = client([
      { errcode: 0, result: { userid: 'u1', unionid: 'un1', name: '张三' } },
      {
        errcode: 0,
        result: {
          userid: 'u1',
          name: '张三',
          mobile: '138',
          email: 'a@b',
          org_email: 'o@b',
          job_number: 'J1',
          active: true,
        },
      },
    ]);
    expect(await c.userInfoByCode('AT', 'CODE')).toEqual({
      userid: 'u1',
      unionid: 'un1',
      name: '张三',
    });
    expect(await c.userDetail('AT', 'u1')).toEqual({
      userid: 'u1',
      name: '张三',
      mobile: '138',
      email: 'a@b',
      orgEmail: 'o@b',
      jobNumber: 'J1',
      active: true,
    });
    expect(calls.map((x) => [x.url, x.method, x.body])).toEqual([
      [
        'https://oapi.test/topapi/v2/user/getuserinfo?access_token=AT',
        'POST',
        '{"code":"CODE"}',
      ],
      [
        'https://oapi.test/topapi/v2/user/get?access_token=AT',
        'POST',
        '{"userid":"u1","language":"zh_CN"}',
      ],
    ]);
  });
  it('errcode 不为 0、没有 userid、网络错误时抛 DingTalkApiError', async () => {
    const { c } = client([
      { errcode: 40078, errmsg: '不存在的临时授权码' },
      { errcode: 0, result: {} },
      new Error('ECONNREFUSED'),
    ]);
    await expect(c.userInfoByCode('AT', 'X')).rejects.toMatchObject({
      errcode: 40078,
      errmsg: '不存在的临时授权码',
      step: 'userinfo',
    });
    await expect(c.userInfoByCode('AT', 'X')).rejects.toMatchObject({
      errcode: 'no_user',
    });
    const e = await c.accessToken('k', 's').catch((x) => x);
    expect([e instanceof DingTalkApiError, e.errcode, e.message]).toEqual([
      true,
      'network',
      expect.stringContaining('https://oapi.test'),
    ]);
  });
});
