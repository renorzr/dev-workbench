export const phases: Record<string, string> = {
  CONFIGURING: '检查配置',
  BUILDING: '构建中',
  PREPARING: '准备发布目录',
  PUBLISHING: '发布中',
  VERIFYING: '验证中',
  ROLLING_BACK: '回退中',
  READY: '可验收',
};
export function duration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60
    ? seconds + ' 秒'
    : Math.floor(seconds / 60) + ' 分 ' + (seconds % 60) + ' 秒';
}
