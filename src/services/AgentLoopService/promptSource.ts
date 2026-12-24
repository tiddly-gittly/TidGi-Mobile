import type { PromptNode } from 'memeloop/mobile';

/** Only template IDs are editable. A generated guide or arbitrary plugin field is not a storage path. */
export function promptAtPath(prompts: PromptNode[], path: readonly string[]): PromptNode | undefined {
  if (path[0] !== 'prompts') return undefined;
  let node: PromptNode | undefined;
  for (const id of path.slice(1)) {
    const matches = prompts.filter(candidate => candidate.id === id);
    if (matches.length !== 1 || matches[0].enabled === false) return undefined;
    node = matches[0];
    prompts = node.children ?? [];
  }
  return node;
}
