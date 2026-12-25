import type { PersonaContributions } from 'memeloop/mobile';

export class ConfirmPersonaSwitch extends Error {
  constructor(public readonly previous: Record<string, unknown>) {
    super('mobile_persona_confirmation_required');
  }
}

/** A new Persona must not silently run the previous one's edited tree. Preserve model and tool policy. */
export function personaSwitchDelta(previous: Record<string, unknown> | undefined, confirmed?: Record<string, unknown>) {
  const config = previous?.agentFrameworkConfig as PersonaContributions | undefined;
  if (!previous || !config || !(config.prompts || config.promptTrees || config.settings)) return;
  if (!confirmed) throw new ConfirmPersonaSwitch(previous);
  if (JSON.stringify(previous) !== JSON.stringify(confirmed)) throw new Error('prompt_source_changed');
  const remaining = { ...config };
  delete remaining.prompts;
  delete remaining.promptTrees;
  delete remaining.settings;
  return { ...previous, agentFrameworkConfig: remaining };
}
