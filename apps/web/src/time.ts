// Resolve in the browser, never from the Backend or a locale's implied region.
export const browserTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const dateOptions: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
};
const clockOptions: Intl.DateTimeFormatOptions = {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
};
export function formatDate(value: number) {
  return new Intl.DateTimeFormat('zh-CN', { ...dateOptions, timeZone: browserTimeZone() }).format(
    value,
  );
}
export function formatTime(value: number, seconds = true) {
  return new Intl.DateTimeFormat('zh-CN', {
    ...clockOptions,
    ...(seconds ? { second: '2-digit' } : {}),
    timeZone: browserTimeZone(),
  }).format(value);
}
export function formatDateTime(value: number) {
  return new Intl.DateTimeFormat('zh-CN', {
    ...dateOptions,
    ...clockOptions,
    second: '2-digit',
    timeZone: browserTimeZone(),
  }).format(value);
}
