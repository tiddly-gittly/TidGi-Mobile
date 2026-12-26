import { instanceOverrides } from '../AgentLoopService/persona';
import { sameStoredValue } from './storedJson';

export class ConfirmPersonaSwitch extends Error {
  constructor(public readonly previous: Record<string, unknown>) {
    super('mobile_persona_confirmation_required');
  }
}

/** A new Persona must not silently run the previous one's edited tree. Preserve model and tool policy. */
export function personaSwitchDelta(previous: Record<string, unknown> | undefined, confirmed?: Record<string, unknown>) {
  if (!previous) return;
  const { contributions, ...remaining } = instanceOverrides(previous);
  if (!contributions || !(contributions.prompts || contributions.promptTrees || contributions.settings)) return;
  if (!confirmed) throw new ConfirmPersonaSwitch(previous);
  if (!sameStoredValue(previous, confirmed)) throw new Error('prompt_source_changed');
  return remaining;
}
