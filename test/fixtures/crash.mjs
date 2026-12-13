import { block, diary, mood } from './actions.mjs';
import { harness, store, turn } from './profile.mjs';

const profile = store(process.argv[2]);
const write = profile.apply.bind(profile);
profile.apply = (changes, recovering) => {
  write(changes, recovering, () => process.exit(73));
};
const { engine } = harness(process.argv[2], () => block([diary, mood]), { profile });
await engine.turn(turn('interrupted'));
await engine.close();
