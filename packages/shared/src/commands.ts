/**
 * Commands of Claude Code that app never sends (DESIGN.md "เลือก model ได้อิสระ", decision 58). A message that
 * begins with one would change the model, the effort or the speed of a session, or what the user pays, past
 * everything that checks those, or write what nobody else may read to a file. Claude Code reads a command only at
 * the very start of a message, so one that merely mentions a command is fine. What each command does was measured
 * with SDK 0.3.358; the contract test fails when Claude Code offers a command that nobody has looked at.
 */
const REFUSED: readonly string[] = [
  'model',
  'effort',
  // "Fast mode is not available in the Agent SDK" so far.
  'fast',
  // `/config model=haiku`, which Claude Code also takes under its other name.
  'config',
  'settings',
  // Runs its own turn at effort `low`.
  'team-onboarding',
  'heapdump',
];

/** What a command does when that is not about the model, the effort, the speed or the cost. */
const OTHER_REASON: Record<string, string> = {
  // In the home folder of the runner, where the Bash of every agent can read it: on the plan, that is the user's token.
  '/heapdump': 'writes its memory to a file, with the whole conversation and the credentials',
};

/** These run one turn at the level that stands first. `ultra` is a review in the cloud, which is billed. */
const REVIEWS: readonly string[] = ['code-review', 'review'];
const REVIEW_LEVELS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

/** A name right behind a slash. Wider than what Claude Code takes: it wants no space in front and small letters. */
const COMMAND = /^\s*\/([a-z][a-z-]*)(?:\s+([^]*))?$/i;

/** The command that a text begins with, such as `/model`, when app does not send it. Null for every other text. */
export function refusedCommand(text: string): string | null {
  const [, name = '', args = ''] = COMMAND.exec(text) ?? [];
  const command = name.toLowerCase();
  return REFUSED.includes(command) || (REVIEWS.includes(command) && namesLevel(args)) ? `/${command}` : null;
}

/** Whether a level is the first word that is no option. Behind another word Claude Code takes it for a part of the target. */
function namesLevel(args: string): boolean {
  const words = args.toLowerCase().split(/\s+/).filter(Boolean);
  const first = words.find((word, i) => !word.startsWith('--') && !(words[i - 1] === '--max-findings' && /^(\d+|all|default)$/.test(word)));
  return first !== undefined && REVIEW_LEVELS.includes(first);
}

/** Why it is not sent, for whoever wrote it. `text`: what it is, such as "The message". */
export const commandRefusal = (text: string, command: string) =>
  `${text} begins with ${command}, a command of Claude Code that ${OTHER_REASON[command] ?? 'can change the model, the effort, the speed or what a session costs'}, so it is not sent. Begin with other words.`;
