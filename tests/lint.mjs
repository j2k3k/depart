#!/usr/bin/env node
/**
 * Zero-network AST Static Linter for Depart (built on local acorn 8.x).
 *
 * Enforces:
 *   - ES2025 syntax validity across server/, shared/, web/js/, tests/
 *   - no-undef (full lexical + hoisted scope resolution with env-specific globals)
 *   - no-unused-vars (unused imports & unused local bindings; ignores `_`-prefixed names & exports)
 *   - no-dupe-keys (duplicate object literal keys)
 *   - valid relative static ES imports (no broken paths, no manual `?v=` query strings)
 *
 * Runs in ~100ms in a single Node process with zero external network calls.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as acorn from 'acorn';

const TESTS = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TESTS, '..');

const COMMON_GLOBALS = new Set([
    'Array', 'ArrayBuffer', 'Atomics', 'BigInt', 'BigInt64Array', 'BigUint64Array',
    'Boolean', 'DataView', 'Date', 'Error', 'EvalError', 'FinalizationRegistry',
    'Float32Array', 'Float64Array', 'Function', 'Infinity', 'Int8Array', 'Int16Array',
    'Int32Array', 'Intl', 'JSON', 'Map', 'Math', 'NaN', 'Number', 'Object', 'Promise',
    'Proxy', 'RangeError', 'ReferenceError', 'Reflect', 'RegExp', 'Set', 'SharedArrayBuffer',
    'String', 'Symbol', 'SyntaxError', 'TypeError', 'URIError', 'Uint8Array',
    'Uint8ClampedArray', 'Uint16Array', 'Uint32Array', 'WeakMap', 'WeakRef', 'WeakSet',
    'decodeURI', 'decodeURIComponent', 'encodeURI', 'encodeURIComponent', 'eval',
    'globalThis', 'isFinite', 'isNaN', 'parseFloat', 'parseInt', 'undefined',
    'AbortController', 'AbortSignal', 'Blob', 'BroadcastChannel', 'ByteLengthQueuingStrategy',
    'CompressionStream', 'CountQueuingStrategy', 'Crypto', 'CryptoKey', 'CustomEvent',
    'DOMException', 'DecompressionStream', 'Event', 'EventTarget', 'File', 'FormData',
    'Headers', 'MessageChannel', 'MessageEvent', 'MessagePort', 'Performance',
    'ReadableByteStreamController', 'ReadableStream', 'ReadableStreamBYOBReader',
    'ReadableStreamBYOBRequest', 'ReadableStreamDefaultController', 'ReadableStreamDefaultReader',
    'Request', 'Response', 'SubtleCrypto', 'TextDecoder', 'TextDecoderStream',
    'TextEncoder', 'TextEncoderStream', 'TransformStream', 'TransformStreamDefaultController',
    'URL', 'URLSearchParams', 'WebSocket', 'WritableStream', 'WritableStreamDefaultController',
    'WritableStreamDefaultWriter', 'atob', 'btoa', 'clearInterval', 'clearTimeout',
    'console', 'crypto', 'fetch', 'performance', 'queueMicrotask', 'setInterval',
    'setTimeout', 'structuredClone', 'arguments',
]);

const NODE_GLOBALS = new Set([
    'Buffer', 'clearImmediate', 'process', 'setImmediate', '__dirname', '__filename', 'require', 'module', 'exports',
]);

const BROWSER_GLOBALS = new Set([
    'window', 'document', 'navigator', 'location', 'history', 'localStorage', 'sessionStorage',
    'screen', 'visualViewport', 'devicePixelRatio', 'innerWidth', 'innerHeight',
    'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle', 'matchMedia',
    'HTMLElement', 'Element', 'Node', 'NodeList', 'Document', 'DocumentFragment',
    'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent', 'TouchEvent',
    'FocusEvent', 'InputEvent', 'MutationObserver', 'IntersectionObserver', 'ResizeObserver',
    'AudioContext', 'webkitAudioContext', 'OfflineAudioContext', 'AudioBuffer',
    'Image', 'Audio', 'Option', 'XMLHttpRequest', 'FileReader', 'WebAssembly',
    'PublicKeyCredential', 'AuthenticatorAssertionResponse', 'AuthenticatorAttestationResponse',
    'alert', 'confirm', 'prompt', 'scrollTo', 'scrollBy', 'getSelection', 'CSS', 'self',
]);

const SW_GLOBALS = new Set([
    'self', 'clients', 'registration', 'caches', 'skipWaiting', 'importScripts',
    'FetchEvent', 'ExtendableEvent', 'location', 'navigator',
]);

function envGlobalsFor(relPath) {
    const out = new Set(COMMON_GLOBALS);
    if (relPath === 'server/gate/sw.js') {
        for (const g of SW_GLOBALS) out.add(g);
        return out;
    }
    if (relPath === 'server/gate/client.js' || relPath.startsWith('server/gate/ui/') || relPath.startsWith('web/') || /^addons-src\/[^/]+\/ui\.js$/.test(relPath)) {
        for (const g of BROWSER_GLOBALS) out.add(g);
        return out;
    }
    if (relPath.startsWith('shared/')) {
        // Shared modules MUST be 100% pure-isomorphic: zero browser DOM or Node-only globals
        return out;
    }
    if (relPath.startsWith('tests/')) {
        for (const g of NODE_GLOBALS) out.add(g);
        if (relPath.includes('e2e') || relPath.startsWith('tests/web_') || relPath.includes('device_matrix')) {
            for (const g of BROWSER_GLOBALS) out.add(g);
        }
        return out;
    }
    // server/
    for (const g of NODE_GLOBALS) out.add(g);
    return out;
}

function collectJs(dir) {
    const out = [];
    if (!fs.existsSync(dir)) return out;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...collectJs(full));
        else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) out.push(full);
    }
    return out.sort();
}

function makeScope(parent, kind) {
    return {
        parent,
        kind, // 'module' | 'function' | 'block' | 'catch'
        defs: new Map(), // name -> { node, kind, used, line, col }
    };
}

function nearestVarScope(scope) {
    let cur = scope;
    while (cur && cur.kind !== 'function' && cur.kind !== 'module') cur = cur.parent;
    return cur || scope;
}

function bindPattern(pat, scope, kind, exported = false) {
    if (!pat) return;
    switch (pat.type) {
        case 'Identifier': {
            const target = kind === 'var' ? nearestVarScope(scope) : scope;
            const prev = target.defs.get(pat.name);
            target.defs.set(pat.name, {
                node: pat,
                kind,
                used: exported || (prev?.used ?? false),
                line: pat.loc?.start?.line || 0,
                col: pat.loc?.start?.column || 0,
            });
            break;
        }
        case 'AssignmentPattern':
            bindPattern(pat.left, scope, kind, exported);
            break;
        case 'RestElement':
            bindPattern(pat.argument, scope, kind, exported);
            break;
        case 'ArrayPattern':
            for (const el of pat.elements) bindPattern(el, scope, kind, exported);
            break;
        case 'ObjectPattern': {
            const hasRest = pat.properties.some(p => p.type === 'RestElement');
            for (const prop of pat.properties) {
                if (prop.type === 'RestElement') bindPattern(prop.argument, scope, kind, exported);
                // Match ESLint ignoreRestSiblings: true — properties omitted via `const { a, ...rest } = obj`
                else bindPattern(prop.value, scope, kind, exported || hasRest);
            }
            break;
        }
    }
}

function collectBlockDeclarations(stmts, scope) {
    if (!Array.isArray(stmts)) return;
    for (const st of stmts) {
        if (!st) continue;
        if (st.type === 'FunctionDeclaration' && st.id) {
            // Hoist function declarations to enclosing function/module or block
            const target = scope.kind === 'block' ? scope : nearestVarScope(scope);
            target.defs.set(st.id.name, {
                node: st.id, kind: 'function', used: false,
                line: st.id.loc?.start?.line || 0, col: st.id.loc?.start?.column || 0,
            });
        } else if (st.type === 'ClassDeclaration' && st.id) {
            scope.defs.set(st.id.name, {
                node: st.id, kind: 'class', used: false,
                line: st.id.loc?.start?.line || 0, col: st.id.loc?.start?.column || 0,
            });
        } else if (st.type === 'VariableDeclaration') {
            for (const d of st.declarations) bindPattern(d.id, scope, st.kind, false);
        } else if (st.type === 'ImportDeclaration') {
            for (const sp of st.specifiers) {
                scope.defs.set(sp.local.name, {
                    node: sp.local, kind: 'import', used: false,
                    line: sp.local.loc?.start?.line || 0, col: sp.local.loc?.start?.column || 0,
                });
            }
        } else if (st.type === 'ExportNamedDeclaration') {
            if (st.declaration) {
                const d = st.declaration;
                if ((d.type === 'FunctionDeclaration' || d.type === 'ClassDeclaration') && d.id) {
                    scope.defs.set(d.id.name, {
                        node: d.id, kind: 'export', used: true,
                        line: d.id.loc?.start?.line || 0, col: d.id.loc?.start?.column || 0,
                    });
                } else if (d.type === 'VariableDeclaration') {
                    for (const decl of d.declarations) bindPattern(decl.id, scope, d.kind, true);
                }
            }
        } else if (st.type === 'ExportDefaultDeclaration') {
            const d = st.declaration;
            if ((d.type === 'FunctionDeclaration' || d.type === 'ClassDeclaration') && d.id) {
                scope.defs.set(d.id.name, {
                    node: d.id, kind: 'export', used: true,
                    line: d.id.loc?.start?.line || 0, col: d.id.loc?.start?.column || 0,
                });
            }
        }
        // Hoist `var` inside nested blocks/if/loops within the same function/module scope
        collectNestedVars(st, scope);
    }
}

function collectNestedVars(node, scope) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression' || node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
        return;
    }
    if (node.type === 'VariableDeclaration' && node.kind === 'var') {
        for (const d of node.declarations) bindPattern(d.id, scope, 'var', false);
        return;
    }
    for (const [k, v] of Object.entries(node)) {
        if (k === 'loc' || k === 'start' || k === 'end') continue;
        if (Array.isArray(v)) {
            for (const item of v) if (item && typeof item.type === 'string') collectNestedVars(item, scope);
        } else if (v && typeof v.type === 'string') {
            collectNestedVars(v, scope);
        }
    }
}

const parsedFileCache = new Map();
const exportsCache = new Map();

function readAndParseFile(fullPath) {
    const abs = path.resolve(fullPath);
    if (parsedFileCache.has(abs)) return parsedFileCache.get(abs);
    const code = fs.readFileSync(abs, 'utf8');
    const ast = acorn.parse(code, {
        ecmaVersion: 'latest',
        sourceType: 'module',
        locations: true,
        allowHashBang: true,
    });
    const entry = { code, ast };
    parsedFileCache.set(abs, entry);
    return entry;
}

function parseFileAst(fullPath) {
    return readAndParseFile(fullPath).ast;
}

function collectPatternNames(pat, out) {
    if (!pat) return;
    if (pat.type === 'Identifier') out.add(pat.name);
    else if (pat.type === 'AssignmentPattern') collectPatternNames(pat.left, out);
    else if (pat.type === 'RestElement') collectPatternNames(pat.argument, out);
    else if (pat.type === 'ArrayPattern') {
        for (const el of pat.elements) collectPatternNames(el, out);
    } else if (pat.type === 'ObjectPattern') {
        for (const prop of pat.properties) {
            if (prop.type === 'RestElement') collectPatternNames(prop.argument, out);
            else collectPatternNames(prop.value, out);
        }
    }
}

function getFileExports(fullPath, visiting = new Set()) {
    const abs = path.resolve(fullPath);
    if (exportsCache.has(abs)) return exportsCache.get(abs);
    if (visiting.has(abs)) return { names: new Set(), hasDefault: false };
    visiting.add(abs);
    const names = new Set();
    let hasDefault = false;
    try {
        const ast = parseFileAst(abs);
        for (const node of ast.body) {
            if (node.type === 'ExportDefaultDeclaration') {
                hasDefault = true;
            } else if (node.type === 'ExportNamedDeclaration') {
                if (node.declaration) {
                    if (node.declaration.type === 'VariableDeclaration') {
                        for (const d of node.declaration.declarations) collectPatternNames(d.id, names);
                    } else if (node.declaration.id?.name) {
                        names.add(node.declaration.id.name);
                    }
                }
                if (Array.isArray(node.specifiers)) {
                    for (const sp of node.specifiers) {
                        const expName = sp.exported?.name ?? sp.exported?.value;
                        if (expName === 'default') hasDefault = true;
                        else if (expName) names.add(String(expName));
                    }
                }
            } else if (node.type === 'ExportAllDeclaration') {
                if (node.exported?.name) {
                    names.add(node.exported.name);
                } else {
                    const spec = String(node.source?.value || '').split('?')[0];
                    if (spec.startsWith('./') || spec.startsWith('../')) {
                        const target = path.resolve(path.dirname(abs), spec);
                        if (fs.existsSync(target)) {
                            const sub = getFileExports(target, visiting);
                            for (const n of sub.names) names.add(n);
                        }
                    }
                }
            }
        }
    } catch { /* syntax error reported by main lintFile pass */ }
    const result = { names, hasDefault };
    exportsCache.set(abs, result);
    return result;
}

function lintFile(fullPath) {
    const rel = path.relative(ROOT, fullPath).split(path.sep).join('/');
    const issues = [];
    let ast;
    try {
        ast = readAndParseFile(fullPath).ast;
    } catch (err) {
        issues.push({ rel, rule: 'syntax', line: err.loc?.line || 0, col: err.loc?.column || 0, msg: err.message });
        return issues;
    }

    const envGlobals = envGlobalsFor(rel);
    const allScopes = [];
    const rootScope = makeScope(null, 'module');
    allScopes.push(rootScope);
    collectBlockDeclarations(ast.body, rootScope);

    function markRef(name, node, scope) {
        let cur = scope;
        while (cur) {
            if (cur.defs.has(name)) {
                cur.defs.get(name).used = true;
                return;
            }
            cur = cur.parent;
        }
        if (!envGlobals.has(name)) {
            issues.push({
                rel, rule: 'no-undef',
                line: node.loc?.start?.line || 0,
                col: node.loc?.start?.column || 0,
                msg: `'${name}' is not defined`,
            });
        }
    }

    function walkPatternDefaults(pat, scope) {
        if (!pat) return;
        if (pat.type === 'AssignmentPattern') {
            walk(pat.right, scope);
            walkPatternDefaults(pat.left, scope);
        } else if (pat.type === 'ArrayPattern') {
            for (const el of pat.elements) walkPatternDefaults(el, scope);
        } else if (pat.type === 'ObjectPattern') {
            for (const prop of pat.properties) {
                if (prop.type === 'RestElement') walkPatternDefaults(prop.argument, scope);
                else {
                    if (prop.computed) walk(prop.key, scope);
                    walkPatternDefaults(prop.value, scope);
                }
            }
        } else if (pat.type === 'RestElement') {
            walkPatternDefaults(pat.argument, scope);
        }
    }

    function walkTarget(pat, scope) {
        if (!pat) return;
        if (pat.type === 'Identifier') {
            markRef(pat.name, pat, scope);
        } else if (pat.type === 'MemberExpression') {
            walk(pat, scope);
        } else if (pat.type === 'AssignmentPattern') {
            walkTarget(pat.left, scope);
            walk(pat.right, scope);
        } else if (pat.type === 'RestElement') {
            walkTarget(pat.argument, scope);
        } else if (pat.type === 'ArrayPattern') {
            for (const el of pat.elements) walkTarget(el, scope);
        } else if (pat.type === 'ObjectPattern') {
            for (const prop of pat.properties) {
                if (prop.type === 'RestElement') walkTarget(prop.argument, scope);
                else {
                    if (prop.computed) walk(prop.key, scope);
                    walkTarget(prop.value, scope);
                }
            }
        }
    }

    function checkStaticImportPath(sourceNode, specifiers = null, isReexport = false) {
        const spec = String(sourceNode?.value || '');
        if (!spec) return;
        if (/\?v=/.test(spec)) {
            issues.push({
                rel, rule: 'no-versioned-import',
                line: sourceNode.loc?.start?.line || 0,
                col: sourceNode.loc?.start?.column || 0,
                msg: `Avoid manual ?v= cache-busting import: '${spec}'`,
            });
        }
        if (spec.startsWith('./') || spec.startsWith('../')) {
            const cleanSpec = spec.split('?')[0];
            const resolved = path.resolve(path.dirname(fullPath), cleanSpec);
            if (!fs.existsSync(resolved)) {
                issues.push({
                    rel, rule: 'import-exists',
                    line: sourceNode.loc?.start?.line || 0,
                    col: sourceNode.loc?.start?.column || 0,
                    msg: `Broken relative import '${spec}'`,
                });
                return;
            }
            if (Array.isArray(specifiers) && specifiers.length && /\.(?:m?js)$/.test(resolved)) {
                const targetExports = getFileExports(resolved);
                for (const sp of specifiers) {
                    if (sp.type === 'ImportDefaultSpecifier') {
                        if (!targetExports.hasDefault) {
                            issues.push({
                                rel, rule: 'import-export-exists',
                                line: sp.loc?.start?.line || sourceNode.loc?.start?.line || 0,
                                col: sp.loc?.start?.column || 0,
                                msg: `Default export not found in '${spec}'`,
                            });
                        }
                    } else if (sp.type === 'ImportSpecifier' || (isReexport && sp.type === 'ExportSpecifier')) {
                        const importedName = isReexport
                            ? (sp.local?.name ?? sp.local?.value)
                            : (sp.imported?.name ?? sp.imported?.value);
                        if (!importedName) continue;
                        if (importedName === 'default') {
                            if (!targetExports.hasDefault) {
                                issues.push({
                                    rel, rule: 'import-export-exists',
                                    line: sp.loc?.start?.line || sourceNode.loc?.start?.line || 0,
                                    col: sp.loc?.start?.column || 0,
                                    msg: `Default export not found in '${spec}'`,
                                });
                            }
                        } else if (!targetExports.names.has(String(importedName))) {
                            issues.push({
                                rel, rule: 'import-export-exists',
                                line: sp.loc?.start?.line || sourceNode.loc?.start?.line || 0,
                                col: sp.loc?.start?.column || 0,
                                msg: `Export '${importedName}' not found in '${spec}'`,
                            });
                        }
                    }
                }
            }
        }
    }

    function walkFunction(node, parentScope) {
        const fnScope = makeScope(parentScope, 'function');
        allScopes.push(fnScope);
        if (node.type === 'FunctionExpression' && node.id) {
            fnScope.defs.set(node.id.name, {
                node: node.id, kind: 'fn-expr', used: true,
                line: node.id.loc?.start?.line || 0, col: node.id.loc?.start?.column || 0,
            });
        }
        for (const p of node.params) {
            bindPattern(p, fnScope, 'param', true);
            walkPatternDefaults(p, fnScope);
        }
        if (node.body.type === 'BlockStatement') {
            collectBlockDeclarations(node.body.body, fnScope);
            for (const st of node.body.body) walk(st, fnScope);
        } else {
            walk(node.body, fnScope);
        }
    }

    function walk(node, scope) {
        if (!node || typeof node !== 'object') return;
        switch (node.type) {
            case 'Program':
                for (const st of node.body) walk(st, scope);
                return;

            case 'BlockStatement': {
                const bs = makeScope(scope, 'block');
                allScopes.push(bs);
                collectBlockDeclarations(node.body, bs);
                for (const st of node.body) walk(st, bs);
                return;
            }

            case 'ImportDeclaration':
                checkStaticImportPath(node.source, node.specifiers, false);
                return;

            case 'ExportNamedDeclaration':
                if (node.source) checkStaticImportPath(node.source, node.specifiers, true);
                if (node.declaration) walk(node.declaration, scope);
                if (!node.source && Array.isArray(node.specifiers)) {
                    for (const sp of node.specifiers) {
                        if (sp.local) markRef(sp.local.name, sp.local, scope);
                    }
                }
                return;

            case 'ExportDefaultDeclaration':
                walk(node.declaration, scope);
                return;

            case 'ExportAllDeclaration':
                checkStaticImportPath(node.source);
                return;

            case 'VariableDeclaration':
                for (const decl of node.declarations) {
                    walkPatternDefaults(decl.id, scope);
                    if (decl.init) walk(decl.init, scope);
                }
                return;

            case 'FunctionDeclaration':
            case 'FunctionExpression':
            case 'ArrowFunctionExpression':
                walkFunction(node, scope);
                return;

            case 'ClassDeclaration':
            case 'ClassExpression': {
                if (node.superClass) walk(node.superClass, scope);
                const cs = makeScope(scope, 'block');
                allScopes.push(cs);
                if (node.type === 'ClassExpression' && node.id) {
                    cs.defs.set(node.id.name, { node: node.id, kind: 'class-expr', used: true, line: 0, col: 0 });
                }
                for (const el of node.body.body) {
                    if (el.type === 'StaticBlock') {
                        const sb = makeScope(cs, 'block');
                        allScopes.push(sb);
                        collectBlockDeclarations(el.body, sb);
                        for (const st of el.body) walk(st, sb);
                        continue;
                    }
                    if (el.computed) walk(el.key, cs);
                    if (el.value) walk(el.value, cs);
                }
                return;
            }

            case 'ForStatement': {
                const fsScope = makeScope(scope, 'block');
                allScopes.push(fsScope);
                if (node.init?.type === 'VariableDeclaration') {
                    for (const d of node.init.declarations) bindPattern(d.id, fsScope, node.init.kind, false);
                }
                if (node.init) walk(node.init, fsScope);
                if (node.test) walk(node.test, fsScope);
                if (node.update) walk(node.update, fsScope);
                walk(node.body, fsScope);
                return;
            }

            case 'ForInStatement':
            case 'ForOfStatement': {
                const fScope = makeScope(scope, 'block');
                allScopes.push(fScope);
                if (node.left.type === 'VariableDeclaration') {
                    for (const d of node.left.declarations) bindPattern(d.id, fScope, node.left.kind, false);
                    walkPatternDefaults(node.left.declarations[0]?.id, fScope);
                } else {
                    walkTarget(node.left, fScope);
                }
                walk(node.right, fScope);
                walk(node.body, fScope);
                return;
            }

            case 'CatchClause': {
                const cScope = makeScope(scope, 'catch');
                allScopes.push(cScope);
                if (node.param) {
                    bindPattern(node.param, cScope, 'catch', true);
                    walkPatternDefaults(node.param, cScope);
                }
                collectBlockDeclarations(node.body.body, cScope);
                for (const st of node.body.body) walk(st, cScope);
                return;
            }

            case 'SwitchStatement': {
                walk(node.discriminant, scope);
                const swScope = makeScope(scope, 'block');
                allScopes.push(swScope);
                for (const c of node.cases) collectBlockDeclarations(c.consequent, swScope);
                for (const c of node.cases) {
                    if (c.test) walk(c.test, swScope);
                    for (const st of c.consequent) walk(st, swScope);
                }
                return;
            }

            case 'ObjectExpression': {
                const seenKeys = new Map();
                for (const prop of node.properties) {
                    if (prop.type === 'SpreadElement') {
                        walk(prop.argument, scope);
                        continue;
                    }
                    if (!prop.computed) {
                        const kName = prop.key.type === 'Identifier'
                            ? prop.key.name
                            : (prop.key.type === 'Literal' ? String(prop.key.value) : null);
                        if (kName !== null) {
                            const kindKey = `${prop.kind}:${kName}`;
                            if (seenKeys.has(kindKey)) {
                                issues.push({
                                    rel, rule: 'no-dupe-keys',
                                    line: prop.key.loc?.start?.line || 0,
                                    col: prop.key.loc?.start?.column || 0,
                                    msg: `Duplicate key '${kName}'`,
                                });
                            }
                            seenKeys.set(kindKey, true);
                        }
                    } else {
                        walk(prop.key, scope);
                    }
                    walk(prop.value, scope);
                }
                return;
            }

            case 'MemberExpression':
                walk(node.object, scope);
                if (node.computed) walk(node.property, scope);
                return;

            case 'AssignmentExpression':
                walkTarget(node.left, scope);
                walk(node.right, scope);
                return;

            case 'UpdateExpression':
                walkTarget(node.argument, scope);
                return;

            case 'UnaryExpression':
                // `typeof undeclared` is explicitly allowed by JS and ESLint no-undef
                if (node.operator === 'typeof' && node.argument?.type === 'Identifier') {
                    // Still mark as used if declared locally
                    let cur = scope;
                    while (cur) {
                        if (cur.defs.has(node.argument.name)) {
                            cur.defs.get(node.argument.name).used = true;
                            break;
                        }
                        cur = cur.parent;
                    }
                    return;
                }
                walk(node.argument, scope);
                return;

            case 'LabeledStatement':
                walk(node.body, scope);
                return;

            case 'BreakStatement':
            case 'ContinueStatement':
            case 'Literal':
            case 'ThisExpression':
            case 'Super':
            case 'MetaProperty':
            case 'DebuggerStatement':
            case 'EmptyStatement':
                return;

            case 'Identifier':
                markRef(node.name, node, scope);
                return;

            default:
                for (const [k, v] of Object.entries(node)) {
                    if (k === 'loc' || k === 'start' || k === 'end') continue;
                    if (Array.isArray(v)) {
                        for (const item of v) if (item && typeof item.type === 'string') walk(item, scope);
                    } else if (v && typeof v.type === 'string') {
                        walk(v, scope);
                    }
                }
        }
    }

    walk(ast, rootScope);

    // Check unused bindings (imports and local declarations, ignoring `_`-prefixed names)
    for (const sc of allScopes) {
        for (const [name, def] of sc.defs) {
            if (def.used || name.startsWith('_')) continue;
            if (def.kind === 'param' || def.kind === 'catch' || def.kind === 'export') continue;
            issues.push({
                rel,
                rule: 'no-unused-vars',
                line: def.line,
                col: def.col,
                msg: `'${name}' is declared (${def.kind}) but never used`,
            });
        }
    }

    return issues;
}

function hasInternalRef(ast, name, declStart) {
    let found = false;
    function scan(node, parent) {
        if (found || !node || typeof node !== 'object') return;
        if (Array.isArray(node)) { for (const x of node) scan(x, parent); return; }
        if (typeof node.type !== 'string') return;
        if (node.type === 'Identifier' && node.name === name) {
            if (node.start === declStart) return;
            if (parent) {
                if (parent.type === 'MemberExpression' && !parent.computed && parent.property === node) return;
                if (parent.type === 'Property' && !parent.computed && parent.key === node && !parent.shorthand) return;
                if (parent.type === 'MethodDefinition' && !parent.computed && parent.key === node) return;
                if (parent.type === 'ExportSpecifier' && parent.exported === node) return;
                if (parent.type === 'ImportSpecifier' && parent.imported === node) return;
            }
            found = true;
            return;
        }
        for (const k of Object.keys(node)) {
            if (k === 'loc' || k === 'start' || k === 'end') continue;
            const v = node[k];
            if (v && typeof v === 'object') scan(v, node);
        }
    }
    scan(ast, null);
    return found;
}

function checkDeadExports(files) {
    const issues = [];
    const exportsByRel = new Map();
    const astByRel = new Map();
    const importedByRel = new Map();
    const prodImportedByRel = new Map();
    const markImport = (map, rel, name) => {
        if (!rel) return;
        if (!map.has(rel)) map.set(rel, new Set());
        map.get(rel).add(name);
    };
    const recordImport = (isProd, rel, name) => {
        markImport(importedByRel, rel, name);
        if (isProd) markImport(prodImportedByRel, rel, name);
    };
    const resolveRel = (fromRel, spec) => {
        const clean = String(spec || '').split('?')[0];
        if (clean === '/__gate/session.js') return 'shared/lib/account-session.js';
        if (clean === '/__gate/theme-tokens.js') return 'shared/lib/theme-tokens.js';
        if (clean.startsWith('/__gate/')) return `server/gate/${clean.slice('/__gate/'.length)}`;
        if (!clean.startsWith('./') && !clean.startsWith('../')) return null;
        return path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), clean));
    };

    for (const full of files) {
        const rel = path.relative(ROOT, full).replace(/\\/g, '/');
        if (rel === 'server/gate/sw.js') continue;
        let ast, code;
        try { ({ ast, code } = readAndParseFile(full)); } catch { continue; }
        const isProd = !rel.startsWith('tests/');
        if (isProd) astByRel.set(rel, { ast, code });
        const exps = [];
        for (const node of ast.body) {
            if (isProd && node.type === 'ExportDefaultDeclaration') {
                exps.push({ name: 'default', local: null, start: node.start, line: node.loc.start.line, col: node.loc.start.column + 1, reexport: false });
            } else if (isProd && node.type === 'ExportNamedDeclaration') {
                if (node.declaration) {
                    if (node.declaration.id?.name) {
                        exps.push({ name: node.declaration.id.name, local: node.declaration.id.name, start: node.declaration.id.start, line: node.loc.start.line, col: node.loc.start.column + 1, reexport: false });
                    }
                    for (const d of node.declaration.declarations || []) {
                        if (d.id.type === 'Identifier') {
                            exps.push({ name: d.id.name, local: d.id.name, start: d.id.start, line: d.loc.start.line, col: d.loc.start.column + 1, reexport: false });
                        } else {
                            const names = new Set();
                            collectPatternNames(d.id, names);
                            for (const name of names) exps.push({ name, local: name, start: d.id.start, line: d.loc.start.line, col: d.loc.start.column + 1, reexport: false });
                        }
                    }
                }
                for (const sp of node.specifiers || []) {
                    exps.push({ name: sp.exported.name, local: sp.local.name, start: sp.local.start, line: sp.loc.start.line, col: sp.loc.start.column + 1, reexport: !!node.source });
                }
                if (node.source) {
                    const target = resolveRel(rel, node.source.value);
                    for (const sp of node.specifiers || []) recordImport(isProd, target, sp.local.name);
                }
            } else if (node.type === 'ExportAllDeclaration' && node.source) {
                recordImport(isProd, resolveRel(rel, node.source.value), '*');
            } else if (node.type === 'ImportDeclaration' && node.source) {
                const target = resolveRel(rel, node.source.value);
                for (const sp of node.specifiers || []) {
                    if (sp.type === 'ImportNamespaceSpecifier') recordImport(isProd, target, '*');
                    else if (sp.type === 'ImportDefaultSpecifier') recordImport(isProd, target, 'default');
                    else if (sp.type === 'ImportSpecifier') recordImport(isProd, target, sp.imported.name);
                }
            }
        }
        for (const m of code.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
            recordImport(isProd, resolveRel(rel, m[1]), '*');
        }
        if (isProd && exps.length) exportsByRel.set(rel, exps);
    }

    // Dynamic HTTP / add-on module entrypoints loaded dynamically at runtime
    for (const name of ['startPage', 'gateStatus', 'lockScreen', 'registerOfflineWorker']) {
        recordImport(true, 'server/gate/client.js', name);
    }
    for (const name of ['LIMITS', 'inspectUpload', 'buildCommitItem', 'convertStandaloneBook']) {
        recordImport(true, 'addons-src/importers/index.mjs', name);
    }
    recordImport(true, 'addons-src/importers/ui.js', 'renderExternalPreviewView');

    for (const [rel, exps] of exportsByRel) {
        const used = importedByRel.get(rel);
        const prodUsed = prodImportedByRel.get(rel);
        if (prodUsed?.has('*')) continue;
        const { ast } = astByRel.get(rel) || {};
        for (const e of exps) {
            if (!used?.has('*') && !used?.has(e.name)) {
                issues.push({
                    rel,
                    rule: 'no-dead-export',
                    line: e.line,
                    col: e.col,
                    msg: `Export '${e.name}' is never imported anywhere in the repository`,
                });
            } else if (!prodUsed?.has(e.name) && e.name !== 'default' && ast) {
                const usedInternally = !e.reexport && e.local && hasInternalRef(ast, e.local, e.start);
                if (!usedInternally) {
                    issues.push({
                        rel,
                        rule: 'no-dead-export',
                        line: e.line,
                        col: e.col,
                        msg: `Export '${e.name}' has zero production imports and zero internal callers (only imported by tests)`,
                    });
                }
            }
        }
    }
    return issues;
}

function checkUnusedCss() {
    const cssPath = path.join(ROOT, 'web', 'style.css');
    if (!fs.existsSync(cssPath)) return [];
    const css = fs.readFileSync(cssPath, 'utf8');
    const sourceFiles = [
        path.join(ROOT, 'web', 'index.html'),
        path.join(ROOT, 'web', 'about.html'),
        path.join(ROOT, 'web', 'help.html'),
        path.join(ROOT, 'web', 'guide.html'),
        ...collectJs(path.join(ROOT, 'web', 'js')),
        ...collectJs(path.join(ROOT, 'shared')),
    ].filter(f => fs.existsSync(f));
    const haystack = sourceFiles.map(f => fs.readFileSync(f, 'utf8')).join('\n');
    const issues = [];
    const seenClass = new Set();
    const lines = css.split('\n');
    const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    lines.forEach((line, idx) => {
        for (const m of line.matchAll(/\.((?:dep)-[a-z0-9-]+|dep_[a-z0-9_]+)/g)) {
            const cls = m[1];
            if (seenClass.has(cls)) continue;
            seenClass.add(cls);
            const clsRe = new RegExp(`(?<![A-Za-z0-9_-])${escapeRe(cls)}(?![A-Za-z0-9_-])`);
            if (!clsRe.test(haystack)) {
                issues.push({ rel: 'web/style.css', rule: 'no-unused-css', line: idx + 1, col: m.index + 1, msg: `CSS class '.${cls}' is never referenced in web/ or shared/` });
            }
        }
    });
    const guideCssPath = path.join(ROOT, 'web', 'guide.css');
    const guideCss = fs.existsSync(guideCssPath) ? fs.readFileSync(guideCssPath, 'utf8') : '';
    const usedVars = new Set([...`${css}\n${guideCss}`.matchAll(/var\(\s*(--dep-[a-z0-9-]+)/g)].map(m => m[1]));
    const seenVar = new Set();
    lines.forEach((line, idx) => {
        for (const m of line.matchAll(/(--dep-[a-z0-9-]+)\s*:/g)) {
            const v = m[1];
            if (seenVar.has(v)) continue;
            seenVar.add(v);
            if (!usedVars.has(v) && !haystack.includes(v)) {
                issues.push({ rel: 'web/style.css', rule: 'no-unused-css', line: idx + 1, col: m.index + 1, msg: `CSS custom property '${v}' is never used` });
            }
        }
    });
    if (guideCss) {
        const guideSources = [
            path.join(ROOT, 'web', 'guide.html'),
            path.join(ROOT, 'web', 'js', 'guide.js'),
            path.join(ROOT, 'web', 'js', 'docs-common.js'),
        ].filter(f => fs.existsSync(f));
        const guideHaystack = guideSources.map(f => fs.readFileSync(f, 'utf8')).join('\n');
        const seenGuide = new Set();
        const guideLines = guideCss.split('\n');
        guideLines.forEach((line, idx) => {
            for (const m of line.matchAll(/\.((?:dep)-[a-z0-9-]+|dep_[a-z0-9_]+|is-[a-z0-9-]+)/g)) {
                const cls = m[1];
                if (seenGuide.has(cls)) continue;
                seenGuide.add(cls);
                const clsRe = new RegExp(`(?<![A-Za-z0-9_-])${escapeRe(cls)}(?![A-Za-z0-9_-])`);
                if (!clsRe.test(guideHaystack)) {
                    issues.push({ rel: 'web/guide.css', rule: 'no-unused-css', line: idx + 1, col: m.index + 1, msg: `Guide CSS class '.${cls}' is never referenced in web/guide.html or guide scripts` });
                }
            }
        });
        const guideUsedVars = new Set([...guideCss.matchAll(/var\(\s*(--(?:dep|guide)-[a-z0-9-]+)/g)].map(m => m[1]));
        const seenGuideVar = new Set();
        guideLines.forEach((line, idx) => {
            for (const m of line.matchAll(/(--(?:dep|guide)-[a-z0-9-]+)\s*:/g)) {
                const v = m[1];
                if (seenGuideVar.has(v)) continue;
                seenGuideVar.add(v);
                if (!guideUsedVars.has(v) && !guideHaystack.includes(v)) {
                    issues.push({ rel: 'web/guide.css', rule: 'no-unused-css', line: idx + 1, col: m.index + 1, msg: `Guide CSS custom property '${v}' is never used` });
                }
            }
        });
    }
    const gateCssPath = path.join(ROOT, 'server', 'gate', 'ui', 'gate.css');
    if (fs.existsSync(gateCssPath)) {
        const gateCss = fs.readFileSync(gateCssPath, 'utf8');
        const gateSources = [
            path.join(ROOT, 'server', 'gate', 'page.html'),
            ...collectJs(path.join(ROOT, 'server', 'gate')),
        ].filter(f => fs.existsSync(f));
        const gateHaystack = gateSources.map(f => fs.readFileSync(f, 'utf8')).join('\n');
        const seenGate = new Set();
        gateCss.split('\n').forEach((line, idx) => {
            for (const m of line.matchAll(/\.(dgate_[a-z0-9_-]+)/g)) {
                const cls = m[1];
                if (seenGate.has(cls)) continue;
                seenGate.add(cls);
                const clsRe = new RegExp(`(?<![A-Za-z0-9_-])${escapeRe(cls)}(?![A-Za-z0-9_-])`);
                if (!clsRe.test(gateHaystack)) {
                    issues.push({ rel: 'server/gate/ui/gate.css', rule: 'no-unused-css', line: idx + 1, col: m.index + 1, msg: `Gate CSS class '.${cls}' is never referenced in server/gate/` });
                }
            }
        });
    }
    return issues;
}

const t0 = performance.now();
const targets = [
    ...collectJs(path.join(ROOT, 'bin')),
    ...collectJs(path.join(ROOT, 'scripts')),
    ...collectJs(path.join(ROOT, 'server')),
    ...collectJs(path.join(ROOT, 'shared')),
    ...collectJs(path.join(ROOT, 'web', 'js')),
    ...collectJs(path.join(ROOT, 'addons-src')),
    ...collectJs(path.join(ROOT, 'tests')),
];

const allIssues = [];
for (const f of targets) {
    allIssues.push(...lintFile(f));
}
allIssues.push(...checkDeadExports(targets));
allIssues.push(...checkUnusedCss());

const ms = (performance.now() - t0).toFixed(0);
if (allIssues.length) {
    for (const i of allIssues) {
        console.error(`${i.rel}:${i.line}:${i.col}  [${i.rule}] ${i.msg}`);
    }
    console.error(`\nFAIL  lint (${targets.length} files, ${allIssues.length} issue(s), ${ms}ms)`);
    process.exit(1);
}
console.log(`PASS  lint (${targets.length} files, 0 issues, ${ms}ms)`);
