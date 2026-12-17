import { parse, forEachChild, type SyntaxNode } from 'unbash';

const marker = 'WORKBENCH_TEMPORARY=1';
// The runtime stops a whole terminal. Only allow simple foreground setup before
// the marked launch, never a second server, nested shell or background job.
const setup =
  /^(?:cd|mkdir|chmod|cp|mv|cat|printf|echo|sed|date|rg|grep|tail|head|cut|pwd|ls|touch|true)$/;
function nested(node: SyntaxNode): boolean {
  if (['CommandExpansion', 'ProcessSubstitution', 'ArithmeticExpansion'].includes(node.type))
    return true;
  let found = false;
  forEachChild(node, (child) => {
    found ||= nested(child);
  });
  return found;
}

export function temporaryLaunch(source: string): string | undefined {
  if (source.length > 65536 || !source.includes(marker)) return;
  try {
    let tree = parse(source);
    if (tree.errors?.length) return;
    const first = tree.commands[0];
    const wrapper = first?.command;
    if (
      tree.commands.length === 1 &&
      !first?.background &&
      wrapper?.type === 'Command' &&
      /^(?:\/[^\s]+\/)?(?:bash|sh|zsh)$/.test(wrapper.name?.text ?? '') &&
      !wrapper.prefix.length &&
      wrapper.suffix.length === 2
    ) {
      const [flag, body] = wrapper.suffix;
      if (
        flag?.type !== 'Word' ||
        !/^-l?c$/.test(flag.text) ||
        body?.type !== 'Word' ||
        !body.value ||
        body.parts?.some(
          (p) =>
            p.type !== 'SingleQuoted' &&
            !(p.type === 'DoubleQuoted' && p.parts.every((x) => x.type === 'Literal')),
        )
      )
        return;
      source = body.value;
      tree = parse(source);
    }
    if (tree.errors?.length || tree.commands.some((s) => s.background) || nested(tree)) return;
    const commands = tree.commands.flatMap((s) =>
      s.command.type === 'AndOr' && s.command.operators.every((op) => op === '&&')
        ? [...s.command.commands]
        : [s.command],
    );
    const launch = commands.pop();
    if (
      launch?.type !== 'Command' ||
      !launch.name ||
      launch.prefix.length !== 1 ||
      launch.prefix[0]?.type !== 'Assignment' ||
      launch.prefix[0].text !== marker
    )
      return;
    for (const step of commands) {
      const parts = step.type === 'Pipeline' ? step.commands : [step];
      if (!parts.every((c) => c.type === 'Command' && setup.test(c.name?.text ?? ''))) return;
    }
    return source.slice(launch.name.pos, launch.end);
  } catch {
    return;
  }
}
