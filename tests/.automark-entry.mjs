// 测试入口：把 automark 与它同源的 writingSettings 一起导出，
// 保证单测里改设置与 automark 内部读到的是同一份模块实例。
// （automark.ts 本身不导出 writingSettings，直接 import 会得到另一份副本。）
export * from '../src/automark';
export { getWritingSettings, setWritingSettings, resetWritingSettings } from '../src/writingSettings';