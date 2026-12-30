/**
 * 钉钉 SSO 的接口（MC21；企业套件 70 §3、§4）：
 * - 公开：GET /api/auth/dingtalk/status（前端判断是否免登：启用、CorpId 与 Client ID）；POST /api/auth/dingtalk { code, corpId }（免登，
 *   每个 IP 每分钟最多 20 次，另有每个 CorpId 每分钟 300 次），成功时返回与口令登录相同的结果；失败为 401（参数、CorpId、匹配不到、停用）、
 *   403（没有启用）或 429（过于频繁），说明写在 message，原因的代码写在 code（no_match、account_disabled 等）；
 * - 设置（sys:admin 或 cfg:sso）：GET、PUT /api/settings/sso/dingtalk，POST …/test（测试连接），GET …/identities（绑定列表），
 *   DELETE …/identities/:userId（解除绑定），GET …/entry-url?panel&r（免登地址），GET …/options（自动创建可选的角色与部门）。
 */
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpException,
  HttpStatus,
  Param,
  Post,
  Put,
  Query,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../auth/public.decorator';
import { RequirePermission } from '../authz/require-permission.decorator';
import {
  DingTalkSsoService,
  SsoLoginError,
  SsoSettingsError,
  type DingTalkSsoSettingsInput,
} from './dingtalk-sso.service';

const reqInfo = (req: any) => ({
  ip: req?.ip,
  ua: req?.headers?.['user-agent'] ?? null,
});
const actorOf = (req: any) => ({
  id: String(req?.user?.id ?? 'unknown'),
  name: req?.user?.username ?? req?.user?.name ?? null,
});
function settingsError(err: unknown): never {
  if (err instanceof SsoSettingsError)
    throw new BadRequestException({
      message: err.message,
      field: err.field ?? null,
    });
  throw err;
}
@Controller('api')
export class SsoController {
  constructor(private readonly dingtalk: DingTalkSsoService) {}
  @Public()
  @Get('auth/dingtalk/status')
  status() {
    return this.dingtalk.publicStatus();
  }
  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @Post('auth/dingtalk')
  async login(
    @Req() req: any,
    @Body() body: { code?: string; corpId?: string },
  ) {
    try {
      return await this.dingtalk.login(
        String(body?.code ?? ''),
        String(body?.corpId ?? ''),
        reqInfo(req),
      );
    } catch (err) {
      if (!(err instanceof SsoLoginError)) throw err;
      // 全局异常过滤器只透出 message 与字符串 code：原因的代码放在 code
      const payload = { message: err.message, code: err.code };
      if (err.code === 'disabled') throw new ForbiddenException(payload);
      if (err.code === 'rate_limited')
        throw new HttpException(payload, HttpStatus.TOO_MANY_REQUESTS);
      if (err.code === 'dingtalk_error' || err.code === 'not_configured')
        throw new HttpException(payload, HttpStatus.BAD_GATEWAY);
      throw new UnauthorizedException(payload);
    }
  }
  @RequirePermission('cfg:sso')
  @Get('settings/sso/dingtalk')
  getSettings() {
    return this.dingtalk.getSettings();
  }
  @RequirePermission('cfg:sso')
  @Put('settings/sso/dingtalk')
  async saveSettings(@Req() req: any, @Body() body: DingTalkSsoSettingsInput) {
    return this.dingtalk
      .saveSettings(body ?? {}, actorOf(req), reqInfo(req))
      .catch(settingsError);
  }
  @RequirePermission('cfg:sso')
  @Get('settings/sso/dingtalk/options')
  options() {
    return this.dingtalk.options();
  }
  @RequirePermission('cfg:sso')
  @Post('settings/sso/dingtalk/test')
  test(@Body() body: { appKey?: string; appSecret?: string }) {
    return this.dingtalk.testConnection(body ?? {});
  }
  @RequirePermission('cfg:sso')
  @Get('settings/sso/dingtalk/identities')
  identities(
    @Query('keyword') keyword?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.dingtalk.listIdentities({
      ...(keyword ? { keyword } : {}),
      ...(limit ? { limit: Number(limit) } : {}),
      ...(offset ? { offset: Number(offset) } : {}),
    });
  }
  @RequirePermission('cfg:sso')
  @Delete('settings/sso/dingtalk/identities/:userId')
  unbind(@Req() req: any, @Param('userId') userId: string) {
    return this.dingtalk.unbind(userId, actorOf(req), reqInfo(req));
  }
  @RequirePermission('cfg:sso')
  @Get('settings/sso/dingtalk/entry-url')
  async entryUrl(@Query('panel') panel?: string, @Query('r') route?: string) {
    try {
      return {
        url: await this.dingtalk.entryUrl(panel || null, route || null),
      };
    } catch (err) {
      settingsError(err);
    }
  }
}
