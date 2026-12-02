/**
 * A surface's scope grows as it plateaus. Every project's fuzz suite starts at its methods and is built outward, one level
 * at a time, by the same loop that writes and improves targets (src/fuzzer.ts):
 *   method    one way in and what it reaches: the surfaces discovery finds (src/surface.ts)
 *   group     the methods that share state with it (its type's methods, or its module's public functions): one target drives
 *             them in call sequences, threading what each returns into later calls, against a model of the state
 *   feature   the public code that drives the group, the way the project's integration tests run it: the app, server or
 *             command in the target's own process, its routes or commands called in sequences
 *   security  the feature again, with the input an attacker's and the weakness catalog's invariants asserted over the whole
 *             sequence: isolation between users, authorization, scope of ids and paths, limits across calls
 * A surface whose coverage has plateaued and whose promises are all checked grows into the next level; the grown surface is
 * kept in the store (levels.json) and fuzzed in later sessions like any other.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { shipped, surfaceOf, type Surface } from './surface.ts';
import { plainName, type Project } from './syntax.ts';
import type { Runtime, Target } from './types.ts';
import type { Weakness } from './weaknesses.ts';

export type Level = 'method' | 'group' | 'feature' | 'security';
export const LEVELS: Level[] = ['method', 'group', 'feature', 'security'];

/** A grown surface as levels.json keeps it: its level, the surface it grew from, and its entry points by id. */
export interface Grown { level: Level; from: string; entries: string[] }

export const levelOf = (s: Surface): Level => s.level ?? 'method';
export const nextLevel = (l: Level): Level | undefined => LEVELS[LEVELS.indexOf(l) + 1];

const MAX_GROUP = 12;
const MAX_FEATURE = 8;

/** The type a method belongs to (`Store.put` → `Store`), or its file for a free function. */
function ownerOf(t: Target): string {
  const name = plainName(t.qualifiedName);
  const cut = Math.max(name.lastIndexOf('.'), name.lastIndexOf('::'));
  return cut > 0 ? `${t.path}#${name.slice(0, cut)}` : t.path;
}

/** A grown surface: built like any other, with its own id so it never shares a folder with the surface it grew from. */
export function grownSurface(p: Project, rt: Runtime, level: Level, from: string, entries: Target[]): Surface {
  const s = surfaceOf(p, rt, entries);
  const ids = entries.map((e) => e.id).sort().join('|');
  const name = plainName(entries[0].qualifiedName).replace(/[^\w.-]+/g, '_').slice(0, 50);
  return { ...s, id: `${level}-${name}-${createHash('sha1').update(`${level}|${ids}`).digest('hex').slice(0, 8)}`, level, grownFrom: from };
}

/**
 * The surface one level up from `s`, or undefined when there is none worth fuzzing (a method with nothing sharing its state
 * goes straight to its feature; security is the last level).
 */
export function grow(p: Project, rt: Runtime, s: Surface): Surface | undefined {
  const ok = shipped(p, rt);
  const pub = (t: Target) => ok(t) && rt.isPublic(t, p.read(t.path));
  let level = nextLevel(levelOf(s));
  if (level === 'group') {
    const owners = new Set(s.entries.map(ownerOf));
    const members = p.targets.filter((t) => t.language === s.language && owners.has(ownerOf(t)) && pub(t));
    // Constructors first (they make the state the rest share), then the methods with the most code behind them.
    const ranked = members.sort((a, b) => Number(/^(new|create|open|init|__init__|constructor)$/i.test(b.name)) - Number(/^(new|create|open|init|__init__|constructor)$/i.test(a.name)) || b.complexity - a.complexity);
    const entries = [...new Map([...s.entries, ...ranked].map((t) => [t.id, t])).values()].slice(0, MAX_GROUP);
    // A group no larger than the surface itself adds nothing a sequence of its own entry points does not: on to its feature.
    if (entries.length > s.entries.length) return grownSurface(p, rt, 'group', s.id, entries);
    level = 'feature';
  }
  if (level === 'feature') {
    // Up the call graph from the group to the public code nothing else in the project calls: its handlers, commands and
    // top-level API, ranked by how many of the group's methods each one reaches.
    const reaches = new Map<string, number>();
    for (const e of s.entries) {
      const seen = new Set([e.id]);
      let frontier = [e.id];
      for (let depth = 0; depth < 8 && frontier.length; depth++) {
        const next: string[] = [];
        for (const id of frontier) for (const c of p.callers(id)) if (!seen.has(c)) { seen.add(c); next.push(c); }
        frontier = next;
      }
      for (const id of seen) {
        const t = p.byId.get(id);
        if (!t || !pub(t) || id === e.id) continue;
        const top = !p.callers(id).some((c) => { const x = p.byId.get(c); return x && !x.test && ok(x); });
        if (top) reaches.set(id, (reaches.get(id) ?? 0) + 1);
      }
    }
    const roots = [...reaches].sort((a, b) => b[1] - a[1]).map(([id]) => p.byId.get(id)!).slice(0, MAX_FEATURE);
    // A library's group has no callers above it: its feature is the group's methods with the public API that hands data to them.
    const entries = roots.length ? roots : [...new Map([...s.via, ...s.entries].filter(pub).map((t) => [t.id, t])).values()].slice(0, MAX_FEATURE);
    // The same entry points again would be the same target: a feature is worth a surface when it is a different way in.
    const same = entries.length === s.entries.length && entries.every((e) => s.entries.some((x) => x.id === e.id));
    if (entries.length && !same) return grownSurface(p, rt, 'feature', s.id, entries);
    level = 'security';
  }
  if (level === 'security') return grownSurface(p, rt, 'security', s.id, s.entries);
  return undefined;
}

/** Grown surfaces from earlier sessions whose entry points still exist. */
export function restoreGrown(p: Project, rt: Runtime, list: Grown[]): Surface[] {
  return list.flatMap((g) => {
    const entries = g.entries.map((id) => p.byId.get(id)).filter((t): t is Target => !!t);
    return entries.length ? [grownSurface(p, rt, g.level, g.from, entries)] : [];
  });
}

/**
 * The operations an OpenAPI description in the repository documents, one line each, for a feature-level target to drive:
 * JSON is read whole; YAML is read by its indentation, enough for the method, path and operation id.
 */
export function openApiOperations(dir: string): string {
  const found: string[] = [];
  const walk = (at: string, depth: number) => {
    if (depth > 5 || found.length >= 3) return;
    let names: string[] = [];
    try { names = readdirSync(at); } catch { return; }
    for (const n of names) {
      if (/^(\.|node_modules$|vendor$|target$|dist$|build$|third_party$)/.test(n)) continue;
      const path = join(at, n);
      let st; try { st = statSync(path); } catch { continue; }
      if (st.isDirectory()) walk(path, depth + 1);
      else if (/^(openapi|swagger)[\w.-]*\.(json|ya?ml)$/i.test(n) && st.size < 5_000_000) found.push(path);
    }
  };
  walk(dir, 0);
  const ops: string[] = [];
  for (const file of found) {
    const text = readFileSync(file, 'utf8');
    if (file.endsWith('.json')) {
      try {
        const doc = JSON.parse(text);
        for (const [path, item] of Object.entries<any>(doc.paths ?? {})) for (const m of ['get', 'post', 'put', 'patch', 'delete']) {
          const o = item?.[m];
          if (o) ops.push(`${m.toUpperCase()} ${path}${o.operationId ? ` (${o.operationId})` : ''}${o.summary ? `: ${String(o.summary).slice(0, 100)}` : ''}`);
        }
      } catch {}
    } else {
      let inPaths = false, path = '', method = '';
      for (const line of text.split('\n')) {
        if (/^paths:\s*$/.test(line)) { inPaths = true; continue; }
        if (inPaths && /^\S/.test(line)) inPaths = false;
        if (!inPaths) continue;
        let m;
        if ((m = /^ {2}(['"]?)(\/\S*?)\1:\s*$/.exec(line))) { path = m[2]; continue; }
        if ((m = /^ {4}(get|post|put|patch|delete):\s*$/.exec(line))) { method = m[1].toUpperCase(); ops.push(`${method} ${path}`); continue; }
        if ((m = /^ {6}operationId:\s*['"]?([\w.-]+)/.exec(line)) && method) ops[ops.length - 1] += ` (${m[1]})`;
      }
    }
    if (ops.length) return `OPERATIONS THE PROJECT'S OPENAPI DESCRIPTION DOCUMENTS (${relative(dir, file)}):\n${ops.slice(0, 120).join('\n')}`;
  }
  return '';
}

/** What a target at the surface's level is, for the writer: the shape of the harness and what it asserts. */
export function levelGuide(s: Surface, o: { api?: string; weaknesses?: Weakness[]; service?: boolean }): string {
  const names = s.entries.map((e) => e.qualifiedName).join(', ');
  switch (levelOf(s)) {
    case 'method': return '';
    case 'group': return `THIS SURFACE IS A GROUP OF METHODS THAT SHARE STATE: ${names}. Single calls to them have stopped finding new code; what is left is in the orderings. Write a call-sequence target: set the state up the way the project's tests do (construct the object, open the store, create the context), then read the input as a sequence of steps, each step a few bytes choosing which method to call and the bytes after it its arguments, until the input runs out. Keep what calls return (ids, handles, keys, objects) in a small list, and let later steps choose arguments from it as often as from fresh bytes: the same id twice, a removed key, a closed handle, an object from another instance. Keep a model of the state the documentation promises (what was added and removed, the count, what is open), and after every step assert the methods agree with it and with each other: a value put is the value got, a removed thing is gone, a count matches, a refused call changed nothing. Orderings to reach: use after close or remove, double close, reentry from a callback, interleaved readers and writers, a call made while another is part-way through.`;
    case 'feature': return `THIS SURFACE IS A WHOLE FEATURE: ${names}, the public code that drives the methods fuzzed so far. Write the target the way the project's integration or end-to-end tests run the feature: start it inside the target's own process (the app or server object with its router, the command's main with arguments, the client against an in-memory backend), with throwaway storage, then read the input as a sequence of the feature's operations (requests to its routes, commands, top-level API calls), with ids and tokens from earlier responses threaded into later operations. Assert what the feature promises its users, after every operation: no internal error for anything a client can send (an HTTP 5xx, an unhandled exception, a panic, a crash: bad input gets a 4xx or the documented error); each response has the documented shape; a deleted or cancelled thing stays that way; what one operation wrote, a later one reads back; the same request repeated is answered the same.${o.service ? ' The project\'s service and its database are deployed in this container (below): start the server in the target\'s process against them, as its API tests do.' : ''}${o.api ? `\n${o.api}` : ''}`;
    case 'security': return `THIS SURFACE IS THE FEATURE ${names}, FUZZED FOR SECURITY. Same shape of target as its feature: the feature started in the target's process, the input a sequence of its operations with ids threaded through, but the input is an attacker's. Set up two users, tenants or tokens (and one unauthenticated caller) the way the project's tests do, and let each step choose who makes it. Assert across the whole sequence: one user never reads, changes or deletes another's data; an operation without the right credential or role is refused and changes nothing; ids, names, paths and keys from the input stay in their scope (no traversal, no injection into a query, a key, a command, a template or a header); limits hold over many calls, not just one (a count, a size, a quota, a lease); a refused or failed operation leaves no partial state; secrets never appear in a response or an error.${o.weaknesses?.length ? `\nTHE WEAKNESS CATALOG'S INVARIANTS, each to hold over the whole sequence where the feature is exposed to it:\n${o.weaknesses.map((w) => `${w.id} ${w.name}: ${w.invariant}`).join('\n')}` : ''}`;
  }
}

/** The kind of harness each grown level writes (src/fuzzer.ts HARNESS_KINDS). */
export function levelKind(s: Surface, handler: boolean): string | undefined {
  switch (levelOf(s)) {
    case 'group': return 'sequence';
    case 'feature': return handler ? 'api' : 'sequence';
    case 'security': return 'isolation';
    default: return undefined;
  }
}

/** What to look for when listing a grown surface's promises. */
export function levelPromises(s: Surface): string {
  switch (levelOf(s)) {
    case 'group': return ' These methods share state: list what they promise about each other across calls (what one stores another returns, a removed or closed thing refuses use, counts and lengths track what was added, a refused call changes nothing).';
    case 'feature': return ' These are a feature\'s entry points: list what the feature promises a user across a sequence of operations (no internal error for any client input, documented response shapes, deletes and cancellations stick, writes are read back).';
    case 'security': return ' List the security promises across a sequence of operations: isolation between users or tenants, authorization of every operation, ids and paths kept in scope, limits holding over many calls, no partial state after a refusal, no secrets in responses or errors.';
    default: return '';
  }
}

/** levels.json, or nothing. */
export function readGrown(file: string): Grown[] {
  try { return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []; } catch { return []; }
}
