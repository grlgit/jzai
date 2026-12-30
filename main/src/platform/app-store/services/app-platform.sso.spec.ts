/**
 * MC21 首方门面 platform:sso：门控、免登地址与普通深链、绑定的钉钉账号（审计）。
 */
import { listPlatformMethods } from '../runtime/process/protocol';
import { DingTalkSsoService } from '../../sso/dingtalk-sso.service';
import { AppAuditService } from './app-audit.service';
import { AppPlatformService } from './app-platform.service';
function make(caps: string[], appId = 'io.jzai.esuite') {
  const audit = { log: jest.fn(async () => undefined) };
  const sso = {
    publicStatus: jest.fn(async () => ({
      enabled: true,
      corpId: 'ding1',
      clientId: 'key',
    })),
    getSettings: jest.fn(async () => ({ baseUrl: 'https://ai.example.com' })),
    entryUrl: jest.fn(
      async (p: string | null, r: string | null) =>
        `https://ai.example.com/?dd=1&corpId=$CORPID$${p ? `&panel=${p}` : ''}${r ? `&r=${encodeURIComponent(r)}` : ''}`,
    ),
    externalId: jest.fn(async (u: string) =>
      u === 'u1' ? { corpId: 'ding1', userid: 'dd1', unionid: null } : null,
    ),
  };
  const moduleRef = {
    get: jest.fn((token: unknown) => {
      if (token === AppAuditService) return audit;
      if (token === DingTalkSsoService) return sso;
      throw new Error('unexpected token');
    }),
  };
  const platform = new AppPlatformService(
    moduleRef as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
  return {
    facade: platform.buildFacade({ appId, platformCapabilities: caps } as any),
    audit,
    sso,
  };
}
describe('MC21 platform:sso 门面', () => {
  it('只给声明 platform:sso 的首方应用；方法进入进程隔离的白名单', () => {
    expect(make(['appstore:host']).facade?.sso).toBeUndefined();
    expect(make(['platform:sso'], 'com.acme.x').facade).toBeUndefined();
    expect(
      listPlatformMethods(make(['platform:sso']).facade).filter((m) =>
        m.startsWith('sso.'),
      ),
    ).toEqual(['sso.entryUrl', 'sso.externalId', 'sso.status']);
  });
  it('状态、免登地址与普通深链、绑定的钉钉账号（写审计，不记用户编号以外的信息）', async () => {
    const { facade, audit } = make(['platform:sso']);
    const sso = facade!.sso!;
    expect(await sso.status()).toEqual({
      dingtalk: { enabled: true, corpId: 'ding1' },
    });
    expect(
      await sso.entryUrl('io_jzai_esuite_tasks', '/t/1', { dingtalk: true }),
    ).toBe(
      'https://ai.example.com/?dd=1&corpId=$CORPID$&panel=io_jzai_esuite_tasks&r=%2Ft%2F1',
    );
    expect(await sso.entryUrl('io_jzai_esuite_tasks', '/t/1')).toBe(
      'https://ai.example.com/?panel=io_jzai_esuite_tasks&r=%2Ft%2F1',
    );
    expect(await sso.entryUrl()).toBe('https://ai.example.com/');
    await expect(sso.entryUrl('bad panel')).rejects.toThrow('面板编号');
    expect(await sso.externalId('u1', 'dingtalk')).toEqual({
      corpId: 'ding1',
      userid: 'dd1',
      unionid: null,
    });
    expect(await sso.externalId('u2', 'dingtalk')).toBeNull();
    await expect(sso.externalId('u1', 'wecom' as never)).rejects.toThrow(
      '不支持',
    );
    expect(audit.log).toHaveBeenCalledWith(
      'io.jzai.esuite',
      'host_sso_external_id',
      null,
      { provider: 'dingtalk', found: true },
    );
  });
});
