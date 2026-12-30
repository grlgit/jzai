import { Module } from '@nestjs/common';
import { OrgController } from './org.controller';
import { OrgService } from './org.service';

/** 组织架构与岗位（docs/组织架构与岗位账户重构-设计方案.md）。DbModule 为全局模块 */
@Module({
  controllers: [OrgController],
  providers: [OrgService],
  exports: [OrgService],
})
export class OrgModule {}
