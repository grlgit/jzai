import { Module } from '@nestjs/common';
import { SkillModule } from '../../capability/skill/skill.module';
import { UserModule } from '../../user/user.module';
import { DingTalkSsoService } from './dingtalk-sso.service';
import { SsoController } from './sso.controller';
/** 钉钉 SSO（MC21）：免登、设置与绑定；DingTalkSsoService 供首方门面（platform:sso）查询 */
@Module({
  imports: [UserModule, SkillModule],
  controllers: [SsoController],
  providers: [DingTalkSsoService],
  exports: [DingTalkSsoService],
})
export class SsoModule {}
