import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export type Bump = 'major' | 'minor' | 'patch';

const NO_RELEASE = new Set(['chore', 'docs', 'ci', 'test', 'refactor', 'build', 'style']);
const PATCH = new Set(['fix', 'perf', 'revert', 'deps']);
const CONVENTIONAL = /^([a-z]+)(\([^)]*\))?(!)?:/;
const BREAKING = /^BREAKING[ -]CHANGE:/m;
const RANK: Record<Bump, number> = { patch: 1, minor: 2, major: 3 };

/** Bump implied by one commit message (subject, optionally blank line and body); null = no release. */
export function bumpType(message: string): Bump | null {
  const subject = message.split('\n', 1)[0].trim();
  if (subject.startsWith('Merge ')) return null;
  if (BREAKING.test(message.replace(/^[^\n]*\n?/, ''))) return 'major';
  const match = CONVENTIONAL.exec(subject);
  if (!match) return 'patch';
  const [, type, , breaking] = match;
  if (breaking) return 'major';
  if (type === 'feat') return 'minor';
  if (PATCH.has(type)) return 'patch';
  if (NO_RELEASE.has(type)) return null;
  return 'patch';
}

/** Next version (without "v") from the last tag and the commit messages since then; null = nothing to release. */
export function nextVersion(lastTag: string | undefined, messages: string[]): string | null {
  if (lastTag === undefined) return messages.length > 0 ? '1.0.0' : null;
  const match = /^v(\d+)\.(\d+)\.(\d+)$/.exec(lastTag);
  if (!match) throw new Error(`Invalid version tag: ${lastTag}`);
  let [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
  let highest: Bump | null = null;
  for (const message of messages) {
    const bump = bumpType(message);
    if (bump && (!highest || RANK[bump] > RANK[highest])) highest = bump;
  }
  if (!highest) return null;
  if (highest === 'major') [major, minor, patch] = [major + 1, 0, 0];
  else if (highest === 'minor') [minor, patch] = [minor + 1, 0];
  else patch += 1;
  return `${major}.${minor}.${patch}`;
}

function git(...args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
}

function lastTag(): string | undefined {
  try {
    return git('describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*').trim() || undefined;
  } catch {
    return undefined;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const tag = lastTag();
  const log = git('log', '--format=%B%x00', ...(tag ? [`${tag}..HEAD`] : []));
  const messages = log.split('\0').map((m) => m.trim()).filter(Boolean);
  const version = nextVersion(tag, messages);
  if (version) console.log(version);
}
