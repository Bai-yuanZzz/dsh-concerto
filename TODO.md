# TODO

> 2026-11-13 的 16 项审计清单已全部处置（1-9、14-16 已修，10/17 够用不做），原文删除。当前仅存：

- [ ] HeroUI 迁移收尾（`web/concerto.css:1` 仍 `@import "@heroui/styles"`；组件仍在迁移中（App.jsx:2-9 尚 import 8 个 @heroui/react 组件），迁完即可从 devDependencies 删 @heroui/react）
- [ ] 台账 #13 是「只读沙箱实测」实验单（结论：内核级拦截有效），确认留档后可删
- [ ] 在真实 Host 会话里人工过一遍 GUI 全链路（监听/收件/PR/切模式/中止，当时只靠探针验证）
