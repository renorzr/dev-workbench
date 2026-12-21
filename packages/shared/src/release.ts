export function isReleaseRepair(text: string) {
  const remote =
    /github\s*(?:actions?|pages|部署|发布)|\.github\/workflows|gitlab\s*ci|\bCI\/CD\b|\bdeploy-oss\b|生产(?:环境)?(?:部署|发布)|(?:线上|远端)(?:部署|发布)|OSS.{0,12}(?:发布|部署)|(?:发布|部署).{0,12}OSS|publish-oss-site/i;
  const change =
    /修复|修理|修正|修好|改动|修改|调整|更改|改造|重写|更新.{0,10}(?:脚本|工作流|配置)|\b(?:fix|repair|modify|patch)\b/i;
  return remote.test(text) && change.test(text);
}
