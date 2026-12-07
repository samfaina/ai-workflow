// How the guards on the UAT's node:child_process calls read a module's code:
// its imports of node:child_process, the calls of what it imports, and the
// options each call passes. Text inside a string, a template, a regular
// expression or a comment does not count. Not a test file itself: the guards
// in uat-bounded-starts.test.mjs (#319), uat-hidden-windows.test.mjs (#340)
// and uat-git.test.mjs (#341) use it.

// The names a file imports node:child_process by.
const CHILD_PROCESS_NAMES = ['node:child_process', 'child_process'];

// `source` with its comments blanked, and the text of each string, template
// and regular expression literal blanked too, except a string that is the
// name of node:child_process, so that an import of it stays. Every character
// keeps its place, so an index in it is one in `source`.
export function codeOf(source) {
  let code = '';
  let i = 0;
  // For each template literal whose `${...}` the scan is in, the braces opened there.
  const templates = [];
  // The last character of code that is not blank, which tells a regular
  // expression from a division.
  let last = '';
  const keep = (end) => {
    code += source.slice(i, end);
    i = end;
  };
  const blank = (end) => {
    code += source.slice(i, end).replace(/[^\n]/g, ' ');
    i = end;
  };
  // The text of a template from `i` up to its end or its next `${`.
  const templateText = () => {
    let j = i;
    while (j < source.length && source[j] !== '`' && !(source[j] === '$' && source[j + 1] === '{')) j += source[j] === '\\' ? 2 : 1;
    blank(Math.min(j, source.length));
    if (source[i] === '`') keep(i + 1);
    else if (i < source.length) {
      keep(i + 2);
      templates.push(0);
    }
    last = '`';
  };
  const startsAnExpression = () => last === '' || '(,=:[!&|?{};+-*%<>~^'.includes(last) || /\b(?:return|typeof|case|do|else|in|of|void|delete|new|throw|yield|await)$/.test(code.trimEnd());
  while (i < source.length) {
    const c = source[i];
    const next = source[i + 1];
    if (c === '/' && next === '/') {
      const end = source.indexOf('\n', i);
      blank(end === -1 ? source.length : end);
    } else if (c === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      blank(end === -1 ? source.length : end + 2);
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < source.length && source[j] !== c && source[j] !== '\n') j += source[j] === '\\' ? 2 : 1;
      if (CHILD_PROCESS_NAMES.includes(source.slice(i + 1, j))) keep(j + 1);
      else {
        keep(i + 1);
        blank(j);
        keep(Math.min(j + 1, source.length));
      }
      last = c;
    } else if (c === '`') {
      keep(i + 1);
      templateText();
    } else if (c === '/' && startsAnExpression()) {
      let j = i + 1;
      for (let inClass = false; j < source.length && source[j] !== '\n' && (inClass || source[j] !== '/'); j += source[j] === '\\' ? 2 : 1) {
        if (source[j] === '[') inClass = true;
        else if (source[j] === ']') inClass = false;
      }
      keep(i + 1);
      blank(j);
      keep(Math.min(j + 1, source.length));
      last = ')';
    } else if (c === '}' && templates.length > 0 && templates.at(-1) === 0) {
      templates.pop();
      keep(i + 1);
      templateText();
    } else {
      if (templates.length > 0 && c === '{') templates[templates.length - 1] += 1;
      if (templates.length > 0 && c === '}') templates[templates.length - 1] -= 1;
      keep(i + 1);
      if (!/\s/.test(c)) last = c;
    }
  }
  return code;
}

// The place in `source` of what its code from codeOf holds at `index`, as
// `<file>:<line>: <that line>`.
export function located(file, source, code, index) {
  const line = code.slice(0, index).split('\n').length;
  return `${file}:${line}: ${source.split('\n')[line - 1].trim()}`;
}

// The name of node:child_process as a string in code from codeOf, which keeps
// a string only when it is that whole name.
const CHILD_PROCESS = String.raw`['"](?:node:)?child_process['"]`;

// A load of node:child_process through require() or import().
const loadsChildProcess = () => new RegExp(String.raw`\b(?:require|import)\s*\(\s*${CHILD_PROCESS}\s*\)`, 'g');

// `name` as a pattern that matches it and nothing else.
const literally = (name) => name.replace(/[$.*+?^()[\]{}|\\]/g, '\\$&');

// Each import of node:child_process in the file `file` whose source is
// `source`, as `<file>:<line>: <the import>`.
export function childProcessImports(file, source) {
  const code = codeOf(source);
  const imports = new RegExp(String.raw`\bfrom\s*${CHILD_PROCESS}|${loadsChildProcess().source}`, 'g');
  return [...code.matchAll(imports)].map((match) => located(file, source, code, match.index));
}

// The index just past the bracket that closes the one just before `open`.
export function closing(code, open) {
  let depth = 1;
  let end = open;
  for (; end < code.length && depth > 0; end += 1) {
    if ('([{'.includes(code[end])) depth += 1;
    else if (')]}'.includes(code[end])) depth -= 1;
  }
  return end;
}

// In code from codeOf, each call of what it imports from node:child_process,
// as the index where the call starts, the name of the module's function it
// calls, such as spawnSync, and the text of its arguments, and the index of
// each load of the module through require() or import(), which a guard cannot
// follow.
export function childProcessCalls(code) {
  // How a call of the module reads: a name it imports, or a property of a default or namespace import.
  const callees = [];
  // The function of the module each name a call reads by stands for.
  const functions = new Map();
  const functionOf = (callee) => (callee.includes('.') ? callee.split('.').at(-1) : (functions.get(callee) ?? callee));
  const imports = new RegExp(String.raw`\bimport\s+([\w$]+)?\s*,?\s*(?:\{([^}]*)\}|\*\s*as\s+([\w$]+))?\s*from\s*${CHILD_PROCESS}`, 'g');
  for (const [, defaultName, list = '', namespace] of code.matchAll(imports)) {
    for (const module of [defaultName, namespace]) if (module) callees.push(`${literally(module)}\\.[\\w$]+`);
    for (const name of list.split(',')) {
      const [imported, local = imported] = name.trim().split(/\s+as\s+/);
      if (!local) continue;
      callees.push(literally(local));
      functions.set(local, imported);
    }
  }
  // A name a callee is assigned to whole, not called, reads as a callee too.
  if (callees.length > 0) {
    const assigned = new RegExp(String.raw`\b(?:const|let|var)\s+([\w$]+)\s*=\s*(${callees.join('|')})\s*(?=[;,)\n]|$)`, 'g');
    for (const [, alias, callee] of [...code.matchAll(assigned)]) {
      callees.push(literally(alias));
      functions.set(alias, functionOf(callee));
    }
  }
  const loads = [...code.matchAll(loadsChildProcess())].map((match) => match.index);
  const calls = [];
  if (callees.length > 0) {
    for (const call of code.matchAll(new RegExp(String.raw`(?<![.\w$])(${callees.join('|')})\s*\(`, 'g'))) {
      const open = call.index + call[0].length;
      calls.push({ index: call.index, name: functionOf(call[1]), args: code.slice(open, closing(code, open) - 1) });
    }
  }
  return { calls, loads };
}

// Each node:child_process call in the module `file` whose source is `source`
// for which `passes(call, code)` is false, given the call as childProcessCalls
// gives it and the module's code from codeOf, and each load of the module
// through require() or import(), which a guard cannot follow, as
// `<file>:<line>: <the line it is on>`.
export function failingCalls(file, source, passes) {
  const code = codeOf(source);
  const { calls, loads } = childProcessCalls(code);
  const failing = calls.filter((call) => !passes(call, code)).map(({ index }) => index);
  return [...loads, ...failing].sort((a, b) => a - b).map((index) => located(file, source, code, index));
}

// Whether a call's arguments `args` pass an options object that holds
// `option`, a pattern of its key and value, of its own: one in an object
// nested in it does not count. Each of `objects`, the names of constants whose
// object holds it, counts as such an object when a call passes it as an
// argument or spreads it into its options.
export function passesOption(args, option, objects = []) {
  const names = objects.map(literally).join('|');
  const namedOptions = objects.length > 0 ? String.raw`|(?<![.\w$])(?<spread>\.\.\.\s*)?(?<constant>${names})(?![\w$])(?=\s*(?:[,}]|$))` : '';
  const tokens = new RegExp(String.raw`(?<open>[([{])|(?<close>[)\]}])|(?<own>${option})${namedOptions}`, 'g');
  const brackets = [];
  for (const { groups } of args.matchAll(tokens)) {
    const inOptions = brackets.length === 1 && brackets[0] === '{';
    if (groups.open) brackets.push(groups.open);
    else if (groups.close) brackets.pop();
    else if (groups.own !== undefined) {
      if (inOptions) return true;
    } else if (groups.spread !== undefined ? inOptions : brackets.length === 0) return true;
  }
  return false;
}

// The names of the constants in code from codeOf whose object literal holds
// `option`, a pattern of its key and value, of its own. The guard does not
// follow scopes, so a name counts only when each constant of that name in
// the file, whichever scope it is declared in, is such an object.
export function objectsWith(code, option) {
  const holds = new Map();
  for (const declared of code.matchAll(/\bconst\s+([\w$]+)\s*=\s*/g)) {
    const open = declared.index + declared[0].length + 1;
    const held = code[open - 1] === '{' && passesOption(code.slice(open - 1, closing(code, open)), option);
    holds.set(declared[1], held && holds.get(declared[1]) !== false);
  }
  return [...holds].filter(([, held]) => held).map(([name]) => name);
}
