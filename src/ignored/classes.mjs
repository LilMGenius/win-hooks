// The classes of ignored file a person may choose to keep, as name patterns. A pattern without a slash matches a file name at any
// depth; one with a slash is anchored at the repository root, where ** crosses folders and * does not. The defaults name no one's
// convention beyond common ones; a person replaces them with a JSON file { "<class>": ["<pattern>", ...] } (--classes).
export const DEFAULT_CLASSES = Object.freeze({
  ledger: ['TODO*.md', 'PLAN*.md'],
  evidence: ['evidence/**', '**/evidence/**'],
  notes: ['NOTES*.md', 'notes/**', 'scratch/**'],
});

export function globToRegExp(pattern) {
  const body = pattern.replace(/[.+^\${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\u0000').replace(/\*\*/g, '\u0001').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')
    .replace(/\u0000/g, '(?:.*/)?').replace(/\u0001/g, '.*');
  return new RegExp(pattern.includes('/') ? '^' + body + '$' : '(?:^|/)' + body + '$');
}

// The first class whose pattern matches the repository-relative path, or null.
export function classOf(relative, classes) {
  const path = relative.replaceAll('\\', '/');
  for (const [name, patterns] of Object.entries(classes)) if (patterns.some((p) => globToRegExp(p).test(path))) return name;
  return null;
}

export function validateClasses(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length) throw new Error('A classes file is an object of class names, each a list of patterns.');
  for (const [name, patterns] of Object.entries(value)) {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(name) || !Array.isArray(patterns) || !patterns.length || patterns.some((p) => typeof p !== 'string' || !p || p.startsWith('/') || p.includes('..'))) throw new Error('Class ' + name + ' must be a list of patterns (relative, no ..).');
  }
  return value;
}
