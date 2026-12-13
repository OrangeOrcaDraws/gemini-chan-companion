import { CompanionEngine } from '../../dist/core/companionEngine.js';
import { loadCharacter } from '../../dist/core/promptAssembler.js';
import { ProfileStore } from '../../dist/state/profileStore.js';

export const character = loadCharacter();
export const now = () => new Date(2026, 11, 9, 20, 0);
export const turn = (turnId, text = 'Please save this for later.') => ({ turnId, text });

export function store(dataDir) {
  return new ProfileStore({ dataDir, characterId: character.id, seedDiary: character.seedDiary,
    defaultMood: character.defaultMood, moods: character.moods });
}

export function harness(dataDir, generate, options = {}) {
  const profile = options.profile ?? store(dataDir);
  const calls = [];
  const model = options.model ?? 'offline-fixture';
  const backend = {
    model,
    countTokens: options.countTokens,
    async generate(request) {
      calls.push(request);
      const text = await generate(request);
      return typeof text === 'string' ? { text, finish: 'complete' } : text;
    },
  };
  const engine = new CompanionEngine(profile, character, backend, { backendId: 'fixture', now, secrets: options.secrets });
  return { engine, profile, calls };
}
