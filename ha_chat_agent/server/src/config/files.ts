import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { createTwoFilesPatch } from 'diff';
import { parseAllDocuments, type Document } from 'yaml';

/**
 * Direct, policy-checked access to the HA configuration folder (decision D3).
 * The server process does every read and write; the agent only sees results.
 *
 * Path policy:
 *  - paths are relative to the HA config root; absolute "/config/..." or
 *    "/homeassistant/..." prefixes are accepted and stripped;
 *  - after resolving symlinks the target must stay inside the root;
 *  - secrets (secrets.yaml, .storage, keys, databases, logs, ...) and the
 *    user's `sensitive_paths` are refused for read AND write;
 *  - only text files up to 1 MB; writes only to YAML/Jinja/text files.
 */

export const MAX_FILE_BYTES = 1024 * 1024;
const WRITE_EXT = new Set(['.yaml', '.yml', '.jinja', '.jinja2', '.j2', '.txt', '.md']);

// Mirrors apparmor.txt. Patterns use the root-relative POSIX path.
const DENY: RegExp[] = [
  /(^|\/)secrets\.ya?ml$/i,
  /^\.storage(\/|$)/,
  /^\.cloud(\/|$)/,
  /^\.claude(\/|$)/,
  /^\.codex(\/|$)/,
  /^backups?(\/|$)/,
  /^tts(\/|$)/,
  /^deps(\/|$)/,
  /^core$/,
  /^home-assistant\.log/,
  /\.(db|db-wal|db-shm|sqlite|sqlite3)$/i,
  /(^|\/)(id_rsa|id_dsa|id_ecdsa|id_ed25519)(\.pub)?$/,
  /(^|\/)\.ssh(\/|$)/,
  /\.(pem|key|p12|pfx|crt|jks|keystore)$/i,
  /(^|\/)\.env(\..*)?$/,
  /credentials[^/]*\.json$/i,
  /(^|\/)flows_cred\.json$/i,
  /(^|\/)service_account[^/]*\.json$/i,
  /^\.sonoff\.json$/,
  /(^|\/)\.git(\/|$)/,
  /(^|\/)\.HA_VERSION$/,
];

export class PathError extends Error {}

function globToRegExp(glob: string): RegExp {
  const g = glob.replace(/^\/+/, '');
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === '*') {
      if (g[i + 1] === '*') {
        re += '.*';
        i++;
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}(/.*)?$`);
}

export type ResolvedPath = { rel: string; abs: string; exists: boolean };

export class ConfigFiles {
  readonly root: string;
  private readonly extraDeny: RegExp[];
  private realRoot: string | null = null;

  constructor(root: string, sensitivePaths: string[] = []) {
    this.root = path.resolve(root);
    this.extraDeny = sensitivePaths.map(globToRegExp);
  }

  available(): boolean {
    try {
      return fs.statSync(this.root).isDirectory();
    } catch {
      return false;
    }
  }

  private rootReal(): string {
    if (!this.realRoot) this.realRoot = fs.realpathSync(this.root);
    return this.realRoot;
  }

  isDenied(rel: string): boolean {
    return DENY.some((r) => r.test(rel)) || this.extraDeny.some((r) => r.test(rel));
  }

  /** Normalizes and checks a user/agent supplied path. Throws PathError. */
  resolve(input: string, purpose: 'read' | 'write' | 'list'): ResolvedPath {
    if (typeof input !== 'string' || input.length === 0 || input.length > 500 || input.includes('\0')) throw new PathError('invalid path');
    let p = input.replace(/\\/g, '/').trim();
    p = p.replace(/^\/(?:config|homeassistant)(?=\/|$)/, '');
    if (p.startsWith('/')) p = p.slice(1);
    const norm = path.posix.normalize(p || '.');
    if (norm === '..' || norm.startsWith('../') || path.posix.isAbsolute(norm)) throw new PathError('path escapes the HA config folder');
    const rel = norm === '.' ? '' : norm;
    if (rel && this.isDenied(rel)) throw new PathError(`access to ${rel} is not allowed (sensitive file)`);
    const abs = path.join(this.root, rel);
    const realRoot = this.rootReal();
    let exists = false;
    try {
      const real = fs.realpathSync(abs);
      exists = true;
      if (real !== realRoot && !real.startsWith(realRoot + path.sep)) throw new PathError('path resolves outside the HA config folder');
      const realRel = path.relative(realRoot, real).split(path.sep).join('/');
      if (realRel && this.isDenied(realRel)) throw new PathError(`access to ${realRel} is not allowed (sensitive file)`);
    } catch (err) {
      if (err instanceof PathError) throw err;
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw new PathError('cannot resolve path');
      if (purpose !== 'write') throw new PathError(`${rel || '.'} does not exist`);
      // New file: the nearest existing parent must be inside the root.
      let parent = path.dirname(abs);
      for (;;) {
        try {
          const real = fs.realpathSync(parent);
          if (real !== realRoot && !real.startsWith(realRoot + path.sep)) throw new PathError('path resolves outside the HA config folder');
          break;
        } catch (e) {
          if (e instanceof PathError) throw e;
          const up = path.dirname(parent);
          if (up === parent) throw new PathError('cannot resolve path');
          parent = up;
        }
      }
    }
    if (purpose === 'write') {
      if (!WRITE_EXT.has(path.extname(rel).toLowerCase())) throw new PathError('only YAML, Jinja and text files can be written');
      if (exists && fs.lstatSync(abs).isSymbolicLink()) throw new PathError('refusing to write through a symlink');
    }
    return { rel, abs, exists };
  }

  read(input: string): { rel: string; content: string; sha256: string; size: number } {
    const r = this.resolve(input, 'read');
    const st = fs.statSync(r.abs);
    if (!st.isFile()) throw new PathError(`${r.rel} is not a file`);
    if (st.size > MAX_FILE_BYTES) throw new PathError(`${r.rel} is larger than 1 MB`);
    const buf = fs.readFileSync(r.abs);
    if (buf.subarray(0, 8192).includes(0)) throw new PathError(`${r.rel} looks binary`);
    return { rel: r.rel, content: buf.toString('utf8'), sha256: sha256(buf), size: st.size };
  }

  /** sha256 of the current file, or null when absent. */
  currentHash(rel: string): string | null {
    try {
      return sha256(fs.readFileSync(path.join(this.root, rel)));
    } catch {
      return null;
    }
  }

  list(input: string, opts: { recursive?: boolean; limit?: number } = {}): Array<{ path: string; type: 'file' | 'dir'; size?: number }> {
    const r = this.resolve(input || '.', 'list');
    const out: Array<{ path: string; type: 'file' | 'dir'; size?: number }> = [];
    const limit = Math.min(opts.limit ?? 500, 2000);
    const walk = (relDir: string, depth: number) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(path.join(this.root, relDir), { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of entries) {
        if (out.length >= limit) return;
        const rel = relDir ? `${relDir}/${e.name}` : e.name;
        if (this.isDenied(rel) || e.isSymbolicLink()) continue;
        if (e.isDirectory()) {
          out.push({ path: rel, type: 'dir' });
          if (opts.recursive && depth < 6) walk(rel, depth + 1);
        } else if (e.isFile()) {
          let size: number | undefined;
          try {
            size = fs.statSync(path.join(this.root, rel)).size;
          } catch {
            /* ignore */
          }
          out.push({ path: rel, type: 'file', ...(size !== undefined ? { size } : {}) });
        }
      }
    };
    walk(r.rel, 0);
    return out;
  }

  /** Plain substring / regex search over readable text files. */
  search(query: string, opts: { dir?: string; regex?: boolean; limit?: number } = {}): Array<{ path: string; line: number; text: string }> {
    if (!query || query.length > 200) throw new PathError('invalid query');
    let re: RegExp;
    try {
      re = opts.regex ? new RegExp(query, 'i') : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    } catch {
      throw new PathError('invalid regular expression');
    }
    const limit = Math.min(opts.limit ?? 100, 500);
    const out: Array<{ path: string; line: number; text: string }> = [];
    for (const f of this.list(opts.dir ?? '', { recursive: true, limit: 2000 })) {
      if (f.type !== 'file' || (f.size ?? 0) > MAX_FILE_BYTES) continue;
      if (!/\.(ya?ml|jinja2?|j2|txt|md|json|js|css|py)$/i.test(f.path)) continue;
      let text: string;
      try {
        text = this.read(f.path).content;
      } catch {
        continue;
      }
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i]!)) {
          out.push({ path: f.path, line: i + 1, text: lines[i]!.slice(0, 300) });
          if (out.length >= limit) return out;
        }
      }
    }
    return out;
  }
}

export function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export type Edit = { old_string: string; new_string: string; replace_all?: boolean };

/** Applies exact-string edits. Each old_string must match exactly once unless replace_all. */
export function applyEdits(content: string, edits: Edit[]): string {
  let out = content;
  for (const [i, e] of edits.entries()) {
    if (typeof e.old_string !== 'string' || typeof e.new_string !== 'string') throw new PathError(`edit ${i + 1}: old_string and new_string are required`);
    if (e.old_string === '') throw new PathError(`edit ${i + 1}: old_string is empty`);
    const count = out.split(e.old_string).length - 1;
    if (count === 0) throw new PathError(`edit ${i + 1}: old_string not found`);
    if (count > 1 && !e.replace_all) throw new PathError(`edit ${i + 1}: old_string matches ${count} times; make it unique or set replace_all`);
    out = e.replace_all ? out.split(e.old_string).join(e.new_string) : out.replace(e.old_string, () => e.new_string);
  }
  return out;
}

export function unifiedDiff(rel: string, before: string | null, after: string): string {
  return createTwoFilesPatch(before === null ? '/dev/null' : `a/${rel}`, `b/${rel}`, before ?? '', after, '', '', { context: 3 });
}

// HA YAML tags are kept as opaque scalars: we only check syntax, never resolve !secret.
const HA_TAGS = ['!secret', '!include', '!include_dir_list', '!include_dir_named', '!include_dir_merge_list', '!include_dir_merge_named', '!env_var', '!input'].flatMap((tag) => [
  { tag, resolve: (v: string) => `${tag} ${v}` },
  { tag, collection: 'seq' as const, resolve: (v: unknown) => v },
  { tag, collection: 'map' as const, resolve: (v: unknown) => v },
]);

export type YamlCheck = { ok: boolean; errors: string[]; warnings: string[] };

export function checkYaml(rel: string, content: string): YamlCheck {
  if (!/\.ya?ml$/i.test(rel)) return { ok: true, errors: [], warnings: [] };
  let docs: Document.Parsed[];
  try {
    docs = parseAllDocuments(content, { customTags: HA_TAGS as never, uniqueKeys: true, prettyErrors: true }) as Document.Parsed[];
  } catch (err) {
    return { ok: false, errors: [String((err as Error).message).slice(0, 500)], warnings: [] };
  }
  const errors = docs.flatMap((d) => d.errors.map((e) => e.message.slice(0, 500)));
  const warnings = docs.flatMap((d) => d.warnings.map((e) => e.message.slice(0, 300)));
  return { ok: errors.length === 0, errors, warnings };
}

/** Masks inline credentials in YAML text before it reaches the model (`password: x` but not `!secret`). */
export function maskInlineSecrets(text: string): string {
  return text.replace(
    /^(\s*-?\s*(?:[\w-]*(?:password|passwd|token|api[_-]?key|secret|client[_-]?secret|private[_-]?key|webhook[_-]?id)[\w-]*)\s*:\s*)(?!!secret\b|!env_var\b|\s*$|\||>)(["']?)([^\s"'#][^#\n]*?)\2(\s*(?:#.*)?)$/gim,
    (_m, pre: string, q: string, _v: string, post: string) => `${pre}${q}<redacted>${q}${post}`,
  );
}

/** Atomic replace: temp file in the same directory, fsync, rename; keeps mode/owner of the old file. */
export function atomicWrite(abs: string, content: string): void {
  const dir = path.dirname(abs);
  fs.mkdirSync(dir, { recursive: true });
  let mode = 0o644;
  let uid: number | undefined;
  let gid: number | undefined;
  try {
    const st = fs.statSync(abs);
    mode = st.mode & 0o7777;
    uid = st.uid;
    gid = st.gid;
  } catch {
    /* new file */
  }
  const tmp = path.join(dir, `.hca-tmp-${randomBytes(6).toString('hex')}`);
  const fd = fs.openSync(tmp, 'wx', mode);
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    if (uid !== undefined && gid !== undefined) fs.chownSync(tmp, uid, gid);
  } catch {
    /* not root in tests */
  }
  fs.renameSync(tmp, abs);
}

/** File checkpoints under /data/checkpoints/<id>/ (never inside the HA config folder). */
export class Checkpoints {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  newId(): string {
    return `${new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '')}-${randomBytes(4).toString('hex')}`;
  }

  /** Saves the pre-change state of `rel` (or marks it absent). */
  save(id: string, rel: string, before: string | null): void {
    const base = path.join(this.dir, id);
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    const meta = this.meta(id);
    meta.files[rel] = before === null ? { absent: true } : { absent: false, sha256: sha256(before) };
    if (before !== null) {
      const target = path.join(base, 'files', rel);
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.writeFileSync(target, before, { mode: 0o600 });
    }
    fs.writeFileSync(path.join(base, 'meta.json'), JSON.stringify(meta), { mode: 0o600 });
  }

  setAfter(id: string, rel: string, after: string): void {
    const meta = this.meta(id);
    if (meta.files[rel]) meta.files[rel]!.after = sha256(after);
    fs.writeFileSync(path.join(this.dir, id, 'meta.json'), JSON.stringify(meta), { mode: 0o600 });
  }

  meta(id: string): { files: Record<string, { absent: boolean; sha256?: string; after?: string }> } {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.dir, id, 'meta.json'), 'utf8'));
    } catch {
      return { files: {} };
    }
  }

  /** Content saved for `rel` in checkpoint `id` (null = file did not exist). */
  before(id: string, rel: string): string | null {
    if (!/^[0-9TZ]+-[0-9a-f]{8}$/.test(id)) throw new PathError('invalid checkpoint id');
    const m = this.meta(id).files[rel];
    if (!m) throw new PathError('file not in checkpoint');
    if (m.absent) return null;
    return fs.readFileSync(path.join(this.dir, id, 'files', rel), 'utf8');
  }

  remove(id: string): void {
    if (!/^[0-9TZ]+-[0-9a-f]{8}$/.test(id)) return;
    fs.rmSync(path.join(this.dir, id), { recursive: true, force: true });
  }
}
