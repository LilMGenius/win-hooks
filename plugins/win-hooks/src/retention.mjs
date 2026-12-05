// Codex checks the approved bundle's bytes before it starts a hook. Preserve
// a real install outside its cache, and keep our receipts out of those bytes.
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';

const retained = (host, root) => join(host.stateDir, 'retained', relative(host.cacheDir, root));
const identity = (info) => `${info.dev}-${info.ino}-${info.birthtimeNs}`;

function fileId(path) {
  try { return identity(lstatSync(path, { bigint: true })); } catch { return null; }
}

export function isRetainedRoot(host, root) {
  if (!host.loadsHighestVersion) return false;
  const id = fileId(root);
  return id !== null && existsSync(join(retained(host, root), 'restored', id));
}

export function retainedBundle(host, root) {
  if (!host.loadsHighestVersion) return null;
  const archive = retained(host, root);
  try {
    const id = readFileSync(join(archive, 'current'), 'utf8');
    if (!/^\d+-\d+-\d+$/.test(id)) return null;
    const bundle = join(archive, id);
    return lstatSync(bundle).isDirectory() ? bundle : null;
  } catch { return null; }
}

// These paths are omitted by Codex's plugin_content_hash. The remaining tree
// must hold real files and directories and remain stable while we copy it.
const generated = (name) => name === '.venv' || name === '__pycache__' || /\.(pyc|egg-info)$/.test(name);

function copyTree(source, target) {
  const before = lstatSync(source, { bigint: true });
  if (before.isDirectory()) {
    mkdirSync(target);
    for (const name of readdirSync(source)) {
      if (!generated(name)) copyTree(join(source, name), join(target, name));
    }
  } else if (before.isFile()) copyFileSync(source, target);
  else throw new Error('unsupported entry in plugin bundle: ' + source);
  const after = lstatSync(source, { bigint: true });
  if (identity(before) !== identity(after) || before.size !== after.size || before.mtimeNs !== after.mtimeNs) {
    throw new Error('plugin bundle changed while copying: ' + source);
  }
}

export function retainBundle(host, root) {
  const archive = retained(host, root);
  const id = fileId(root);
  if (!id || basename(retainedBundle(host, root) ?? '') === id) return;
  // Codex discovers an explicit hooks entry or the conventional hooks file.
  const manifest = JSON.parse(readFileSync(join(root, host.manifestDir, 'plugin.json'), 'utf8'));
  if (!manifest.hooks && !existsSync(join(root, 'hooks/hooks.json'))) return;
  mkdirSync(archive, { recursive: true });
  const temp = mkdtempSync(join(archive, '.snapshot-'));
  try {
    const bundle = join(archive, id);
    if (!existsSync(bundle)) {
      const staged = join(temp, 'bundle');
      copyTree(root, staged);
      if (fileId(root) !== id) throw new Error('plugin version changed while copying: ' + root);
      try { renameSync(staged, bundle); } catch (error) { if (!existsSync(bundle)) throw error; }
    }
    const pointer = join(temp, 'current');
    writeFileSync(pointer, id);
    renameSync(pointer, join(archive, 'current'));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function restoreBundle(host, root, bundle) {
  mkdirSync(dirname(root), { recursive: true });
  const temp = mkdtempSync(join(dirname(root), '.win-hooks-'));
  try {
    const staged = join(temp, 'bundle');
    copyTree(bundle, staged);
    const receipts = join(retained(host, root), 'restored');
    mkdirSync(receipts, { recursive: true });
    writeFileSync(join(receipts, fileId(staged)), '');
    if (existsSync(root)) return false;
    renameSync(staged, root);
    return true;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function forgetBundle(host, root) {
  if (host.loadsHighestVersion) rmSync(retained(host, root), { recursive: true, force: true });
}
