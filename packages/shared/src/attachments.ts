const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const attachmentPath = `/api/projects/(${uuid})/attachments/(${uuid})/([^\\s)<>"?#]+)`;
export const attachmentPattern = () => new RegExp(attachmentPath, 'gi');
export function attachmentUrl(value: string) {
  return new RegExp(`^${attachmentPath}$`, 'i').exec(value);
}
export const attachmentMaxBytes = 25 * 1024 * 1024;
export function appendAttachments(text: string, source: string) {
  const paths = new Set([...text.matchAll(attachmentPattern())].map((m) => m[0]));
  const links = [...source.matchAll(/!?\[[^\]\r\n]*\]\(\/api\/projects\/[^\s)]+\)/g)].filter(
    ([link]) => {
      const path = link.match(attachmentPattern())?.[0];
      if (!path || paths.has(path)) return false;
      paths.add(path);
      return true;
    },
  );
  return [text.trimEnd(), ...links.map(([link]) => link)].filter(Boolean).join('\n\n');
}
