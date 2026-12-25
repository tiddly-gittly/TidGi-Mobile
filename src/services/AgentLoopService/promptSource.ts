import type { PersonaContributions, PromptNode } from 'memeloop/mobile';

export function promptTreeAtPath(config: PersonaContributions | undefined, path: readonly string[]) {
  if (path[0] === 'prompts') return config?.prompts;
  if (path[0] !== 'promptTrees' || path.length < 3 || !config?.promptTrees || !Object.hasOwn(config.promptTrees, path[1])) return;
  return config.promptTrees[path[1]];
}

/** Only template IDs are editable. A generated guide or arbitrary plugin field is not a storage path. */
export function promptAtPath(prompts: PromptNode[], path: readonly string[]): PromptNode | undefined {
  if (path[0] !== 'prompts' && path[0] !== 'promptTrees') return undefined;
  let node: PromptNode | undefined;
  for (const id of path.slice(path[0] === 'prompts' ? 1 : 2)) {
    const matches = prompts.filter(candidate => candidate.id === id);
    if (matches.length !== 1 || matches[0].enabled === false) return undefined;
    node = matches[0];
    prompts = node.children ?? [];
  }
  return node;
}
