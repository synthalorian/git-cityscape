export interface Args {
  positional: string[];
  flags: Map<string, string | true>;
}

const VALUE_FLAGS = new Set(['output', 'max-commits', 'rev', 'port', 'host', 'web-root', 'commits', 'seed']);
const ALIASES: Record<string, string> = { o: 'output', p: 'port', q: 'quiet', h: 'help', v: 'version' };

export function parseArgs(argv: string[]): Args {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('-') && a !== '-') {
      let name = a.replace(/^--?/, '');
      let value: string | undefined;
      const eq = name.indexOf('=');
      if (eq >= 0) {
        value = name.slice(eq + 1);
        name = name.slice(0, eq);
      }
      name = ALIASES[name] ?? name;
      if (VALUE_FLAGS.has(name)) {
        value ??= argv[++i];
        if (value === undefined) throw new Error(`Missing value for --${name}`);
        flags.set(name, value);
      } else {
        flags.set(name, true);
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

export function intFlag(args: Args, name: string): number | undefined {
  const v = args.flags.get(name);
  if (v === undefined) return undefined;
  const s = String(v).trim();
  if (!/^\d+$/.test(s)) throw new Error(`--${name} expects a non-negative integer`);
  const n = Number(s);
  if (!Number.isSafeInteger(n)) throw new Error(`--${name} expects a non-negative integer`);
  return n;
}
