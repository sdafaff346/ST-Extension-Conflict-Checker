// Extension Conflict Checker
// Statically scans extension source code (manifest, JS entry + relative imports, CSS, templates)
// and reports places where two extensions are likely to step on each other.
// Since 1.5.0 a runtime recorder (runtime.js) also watches the live page, so the report can say
// whether a candidate really happened.

import { installRecorder, rec, annotateRuntime, ownerIdOf } from './runtime.js';

const MODULE = 'ext_conflict_checker';
const LOG = '[ConflictChecker]';
const MAX_FILES_PER_EXT = 40;
const MAX_BYTES_PER_EXT = 4_000_000;
const FETCH_CONCURRENCY = 6;

// Folder of this extension, so it can skip itself when scanning
const SELF_FOLDER = (() => {
    try {
        const m = new URL(import.meta.url).pathname.match(/\/scripts\/extensions\/(.+)\/[^/]+$/);
        return m ? decodeURIComponent(m[1]) : '';
    } catch {
        return '';
    }
})();

const defaultSettings = Object.freeze({
    aiProfileId: '',
    aiUsePreset: false,
    aiPrompt: '',
    aiMaxTokens: 8000,
    // v1.6.1: AI requests never wait forever; streaming keeps relays (e.g. behind Cloudflare) from timing out
    aiTimeoutSec: 300,
    aiStream: true,
    aiConsent: false,
    includeDisabled: false,
    includeSystem: false,
    lastUrl: '',
    // 1.5.0
    runtimeRecord: true,
    runtimeWatch: { globals: [], settings: [], patches: [], interceptors: [] },
    aiFollowUp: true,
    aiDoubleCheck: false,
    // v1.6: update check. knownExtensions: folder -> { v: version, h: code hash, s: finding ids or null }
    updateCheck: true,
    updateToast: true,
    knownExtensions: {},
    lastUpdate: null,
});

// Keys in extension_settings that belong to ST core; writing them is normal, not a conflict
const CORE_SETTING_KEYS = new Set([
    'disabledExtensions', 'expressionOverrides', 'memory', 'note', 'caption', 'expressions',
    'connectionManager', 'dice', 'tts', 'sd', 'chromadb', 'translate', 'objective', 'quickReply',
    'quickReplyV2', 'randomizer', 'speech_recognition', 'rvc', 'gallery', 'cfg', 'variables',
    'attachments', 'character_attachments', 'disabled_attachments', 'regex', 'character_allowed_regex',
    'preset_allowed_regex', 'autoConnect', 'notifyUpdates', 'apiUrl', 'apiKey', 'vectors',
    // added in later releases (checked against SillyTavern 1.19.1)
    'regex_presets', 'vrm', 'gallery', 'assets', 'source', 'token_counter',
]);

// ---------------------------------------------------------------- settings

function getSettings() {
    const { extensionSettings } = SillyTavern.getContext();
    if (!extensionSettings[MODULE]) {
        extensionSettings[MODULE] = structuredClone(defaultSettings);
    }
    // v1.2 default was too small for thinking models
    if (extensionSettings[MODULE].aiMaxTokens === 3000) extensionSettings[MODULE].aiMaxTokens = 8000;
    for (const key of Object.keys(defaultSettings)) {
        if (!Object.hasOwn(extensionSettings[MODULE], key)) {
            // clone: nested defaults must not be shared with (and changed through) the saved settings
            extensionSettings[MODULE][key] = structuredClone(defaultSettings[key]);
        }
    }
    const k = extensionSettings[MODULE].knownExtensions;
    if (!k || typeof k !== 'object' || Array.isArray(k)) extensionSettings[MODULE].knownExtensions = {};
    const w = extensionSettings[MODULE].runtimeWatch;
    if (!w || typeof w !== 'object' || Array.isArray(w)) extensionSettings[MODULE].runtimeWatch = structuredClone(defaultSettings.runtimeWatch);
    for (const k of Object.keys(defaultSettings.runtimeWatch)) {
        if (!Array.isArray(extensionSettings[MODULE].runtimeWatch[k])) extensionSettings[MODULE].runtimeWatch[k] = [];
    }
    return extensionSettings[MODULE];
}

// ---------------------------------------------------------------- utils

function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function fetchText(url, init = {}) {
    const res = await fetch(url, { cache: 'no-store', ...init });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
    return res.text();
}

async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let i = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (i < items.length) {
            const idx = i++;
            out[idx] = await fn(items[idx], idx);
        }
    });
    await Promise.all(workers);
    return out;
}

function cmpVersion(a, b) {
    const pa = String(a || '0').split(/[.-]/).map(x => parseInt(x) || 0);
    const pb = String(b || '0').split(/[.-]/).map(x => parseInt(x) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const d = (pa[i] || 0) - (pb[i] || 0);
        if (d) return Math.sign(d);
    }
    return 0;
}

function simpleHash(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
}

function normRepo(url) {
    const m = String(url || '').match(/github\.com[/:]([^/\s]+)\/([^/\s#?]+)/i);
    return m ? `${m[1]}/${m[2].replace(/\.git$/i, '')}`.toLowerCase() : '';
}

// ---------------------------------------------------------------- source collection

/**
 * Collects manifest + source files of one extension.
 * @param {(rel: string) => string} resolveUrl maps a path relative to the extension root to a fetchable URL
 */
async function collectSources(resolveUrl, label) {
    const manifest = JSON.parse(await fetchText(resolveUrl('manifest.json')));
    const files = [];
    const seen = new Set();
    let bytes = 0;
    let skipped = 0;
    const queue = [];
    if (manifest.js) queue.push(manifest.js);
    if (manifest.css) queue.push(manifest.css);

    while (queue.length && files.length < MAX_FILES_PER_EXT && bytes < MAX_BYTES_PER_EXT) {
        const rel = queue.shift();
        if (seen.has(rel)) continue;
        seen.add(rel);
        let text;
        try {
            text = await fetchText(resolveUrl(rel));
        } catch (err) {
            console.debug(LOG, label, 'skip', rel, err.message);
            skipped++;
            continue;
        }
        bytes += text.length;
        files.push({ path: rel, text });
        if (/\.(m?js|ts)$/i.test(rel)) {
            for (const dep of findLocalDeps(rel, text)) {
                if (!seen.has(dep)) queue.push(dep);
            }
        }
    }
    return { manifest, files, skipped };
}

// Relative imports and Handlebars templates referenced from a JS file
function findLocalDeps(fromRel, text) {
    const deps = new Set();
    const base = new URL(fromRel, 'https://x.invalid/root/');
    const add = (spec) => {
        if (!/^\.\.?\//.test(spec)) return;
        const u = new URL(spec, base);
        if (!u.pathname.startsWith('/root/')) return;
        let p = decodeURIComponent(u.pathname.slice('/root/'.length));
        if (!/\.[a-z]+$/i.test(p)) p += '.js';
        deps.add(p);
    };
    const reImport = /(?:import|export)\s[^'"`;]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|import\s+['"]([^'"]+)['"]/g;
    let m;
    while ((m = reImport.exec(text))) add(m[1] || m[2] || m[3]);
    const reTpl = /renderExtensionTemplate(?:Async)?\(\s*[^,]+,\s*['"]([\w./-]+)['"]/g;
    while ((m = reTpl.exec(text))) {
        const name = m[1].endsWith('.html') ? m[1] : `${m[1]}.html`;
        deps.add(name.replace(/^\.\//, ''));
    }
    return [...deps];
}

// ---------------------------------------------------------------- fingerprint

/**
 * Light comment removal for readable source. Bundled/minified files are left untouched:
 * there "//" and "/*" appear inside strings and regexes on one huge line, and stripping
 * would delete most of the code. Exported for testing.
 */
export function stripJsComments(text) {
    if (isMinified(text)) return text;
    return text
        .split('\n')
        .map(line => (/^\s*\/\//.test(line) ? '' : line.replace(/(^|[\s;{}),])\/\/\s[^'"`]*$/, '$1')))
        .join('\n')
        .replace(/^\s*\/\*[\s\S]*?\*\/\s*$/gm, ' ');
}

function isMinified(text) {
    const lines = text.split('\n');
    const long = lines.filter(l => l.length > 400).length;
    return long > 0 && (long / lines.length > 0.05 || text.length / lines.length > 300);
}

// Globals that bundles routinely set for libraries or iframes; sharing them is not a conflict
const IGNORED_GLOBALS = new Set([
    '$', 'jQuery', '_', 'name', 'onload', 'onerror', 'onmessage', 'location', 'regeneratorRuntime', 'Vue', 'React', 'ReactDOM',
    'YAML', 'Buffer', 'process', 'global', 'module', 'exports', 'define', 'require', 'Popper', 'DOMPurify', 'moment', 'hljs',
    'showdown', 'toastr', 'lodash', 'Fuse', 'localforage', 'Handlebars', 'Readability', 'SillyTavern', '__VUE_OPTIONS_API__',
    '__VUE_PROD_DEVTOOLS__', '__VUE_PROD_HYDRATION_MISMATCH_DETAILS__', 'MonacoEnvironment', 'webpackJsonp', 'dataLayer',
    'parent', 'top', 'self', 'opener', 'frames', 'window', 'document', 'console',
]);

function collectConstants(text) {
    const map = new Map();
    const re = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(['"`])([^'"`\n$]{1,80})\2/g;
    let m;
    while ((m = re.exec(text))) map.set(m[1], m[3]);
    return map;
}

function resolveToken(token, consts) {
    const t = token.trim();
    const lit = t.match(/^(['"`])([^'"`]*)\1$/);
    if (lit) return lit[2];
    if (/^[A-Za-z_$][\w$]*$/.test(t) && consts.has(t)) return consts.get(t);
    return null;
}

/**
 * Builds a fingerprint of everything an extension registers or overrides globally.
 * Exported for testing.
 */
export function fingerprint(manifest, files, coreIds = new Set()) {
    const fp = {
        commands: new Set(), macros: new Set(), tools: new Set(), globals: new Set(),
        settingsKeys: new Set(), domIds: new Set(), patches: new Set(), firstLast: new Set(),
        hotkeys: new Set(), cssImportant: new Map(), events: new Set(),
        eventWrites: new Map(), // event constant name -> Set of things its handlers change (see WRITE_TARGETS)
        interceptor: manifest.generate_interceptor || '', hash: '',
    };
    const jsTexts = [];
    let hashSrc = '';

    for (const f of files) {
        hashSrc += f.text;
        if (/\.css$/i.test(f.path)) {
            scanCss(f.text, fp);
            continue;
        }
        if (/\.html?$/i.test(f.path)) {
            scanIds(f.text, fp, coreIds);
            continue;
        }
        jsTexts.push(stripJsComments(f.text));
    }
    fp.hash = simpleHash(hashSrc);

    for (const text of jsTexts) {
        const consts = collectConstants(text);
        let m;

        // Slash commands
        for (const re of [/registerSlashCommand\(\s*(['"`])([\w-]+)\1/g, /SlashCommandParser\.addCommand\(\s*(['"`])([\w-]+)\1/g]) {
            while ((m = re.exec(text))) fp.commands.add(m[2].toLowerCase());
        }
        // Works for readable and bundled code (where SlashCommand is renamed, e.g. "Qt.fromProps({name:`x`,callback:...")
        const reFromProps = /(?:SlashCommand\.fromProps|addCommandObject\(\s*(?:new\s+)?[\w$.]+(?:\.fromProps)?)\(\s*\{/g;
        while ((m = reFromProps.exec(text))) {
            const win = text.slice(m.index, m.index + 1500);
            // Argument definitions also use fromProps({name:...}); a command has a callback
            if (!/\bcallback\s*:/.test(win.slice(0, 900))) continue;
            const nm = win.match(/\{\s*(?:[\w$]+\s*:[^,]{0,80},\s*)?name\s*:\s*((['"`])[\w-]+\2|[A-Za-z_$][\w$]*)/) || win.match(/\bname\s*:\s*((['"`])[\w-]+\2|[A-Za-z_$][\w$]*)/);
            const name = nm ? resolveToken(nm[1], consts) : null;
            if (name) fp.commands.add(name.toLowerCase());
            const al = win.match(/\baliases\s*:\s*\[([^\]]*)\]/);
            if (al) for (const a of al[1].matchAll(/(['"`])([\w-]+)\1/g)) fp.commands.add(a[2].toLowerCase());
        }

        // Macros: legacy registerMacro('x', ...) and the 1.19 macro engine
        // macros.register('x', { handler, aliases: [{ alias: 'y' }] }); the name may be a constant
        const reMacro = /(?:macros\.register|(?:macros\.registry\.|MacrosParser\.|\b)registerMacro)\(\s*([^,()]{1,80}?)\s*,/g;
        while ((m = reMacro.exec(text))) {
            const name = resolveToken(m[1], consts);
            if (name && /^[\w.-]+$/.test(name)) fp.macros.add(name.toLowerCase());
            const win = text.slice(m.index, m.index + 1500);
            const al = win.match(/\baliases\s*:\s*\[([\s\S]{0,600}?)\]/);
            if (al) for (const a of al[1].matchAll(/\balias\s*:\s*(['"`])([\w-]+)\1/g)) fp.macros.add(a[2].toLowerCase());
        }
        const reAlias = /registerAlias\(\s*(['"`])[\w.-]+\1\s*,\s*(['"`])([\w.-]+)\2/g;
        while ((m = reAlias.exec(text))) fp.macros.add(m[3].toLowerCase());

        // Function tools
        const reTool = /registerFunctionTool\(\s*\{/g;
        while ((m = reTool.exec(text))) {
            const nm = text.slice(m.index, m.index + 600).match(/\bname\s*:\s*((['"`])[\w-]+\2|[A-Za-z_$][\w$]*)/);
            const name = nm ? resolveToken(nm[1], consts) : null;
            if (name) fp.tools.add(name);
        }

        // Global assignments
        const reGlobal = /(?:globalThis|window|self)\.([A-Za-z_$][\w$]*)\s*(?:\?\?|\|\|)?=(?!=)/g;
        while ((m = reGlobal.exec(text))) {
            if (m[1] === 'fetch') fp.patches.add('window.fetch');
            else if (!IGNORED_GLOBALS.has(m[1]) && m[1].length > 2 && !m[1].startsWith('webpackChunk')) fp.globals.add(m[1]);
        }
        const reGlobal2 = /(?:globalThis|window)\[\s*(['"`])([\w$]+)\1\s*\]\s*=(?!=)|Object\.defineProperty\(\s*(?:globalThis|window)\s*,\s*(['"`])([\w$]+)\3/g;
        while ((m = reGlobal2.exec(text))) {
            const g = m[2] || m[4];
            if (!IGNORED_GLOBALS.has(g) && g.length > 2 && !g.startsWith('webpackChunk')) fp.globals.add(g);
        }

        // extension_settings keys that this extension writes
        const reSet = /(?:extension_settings|extensionSettings)(?:\[\s*([^\]\n]+?)\s*\]|\.([A-Za-z_$][\w$]*))\s*(?:\?\?|\|\|)?=(?!=)/g;
        while ((m = reSet.exec(text))) {
            const key = m[2] || resolveToken(m[1], consts);
            if (key && !CORE_SETTING_KEYS.has(key)) fp.settingsKeys.add(key);
        }

        // DOM ids the extension creates
        scanIds(text, fp, coreIds);

        // Monkey patches of shared objects
        const rePatch = [
            [/XMLHttpRequest\.prototype\.([\w$]+)\s*=(?!=)/g, x => `XMLHttpRequest.prototype.${x[1]}`],
            [/(?:\$|jQuery)\.fn\.([\w$]+)\s*=(?!=)/g, x => `$.fn.${x[1]}`],
            [/\b(eventSource|toastr|console|history|SillyTavern|Popup)\.([\w$]+)\s*=(?!=)/g, x => `${x[1]}.${x[2]}`],
            [/\b(Element|HTMLElement|Node|Array|String|Object|Function|EventTarget|Promise)\.prototype\.([\w$]+)\s*=(?!=)/g, x => `${x[1]}.prototype.${x[2]}`],
            [/\bdocument\.(title|onkeydown|onkeyup|onclick|onpaste)\s*=(?!=)/g, x => `document.${x[1]}`],
        ];
        for (const [re, fmt] of rePatch) {
            while ((m = re.exec(text))) fp.patches.add(fmt(m));
        }

        // Events and ordering hooks. Names are normalized to the event_types constant, so
        // eventSource.on('message_received', ...) and on(event_types.MESSAGE_RECEIVED, ...) match.
        const reEv = /eventSource\.(on|once|makeFirst|makeLast)\(\s*(?:(?:event_types|eventTypes|tavern_events)\.([A-Z_]+)|(['"`])([\w-]+)\3)\s*,\s*/g;
        while ((m = reEv.exec(text))) {
            const ev = normEvent(m[2] || m[4]);
            fp.events.add(ev);
            if (m[1] === 'makeFirst' || m[1] === 'makeLast') fp.firstLast.add(`${m[1]}:${ev}`);
            // What the handler changes (only for events whose handlers usually rewrite messages or prompts)
            if (WRITE_EVENTS.has(ev)) {
                const body = handlerBody(text, m.index + m[0].length);
                for (const t of writeTargets(ev, body)) {
                    if (!fp.eventWrites.has(ev)) fp.eventWrites.set(ev, new Set());
                    fp.eventWrites.get(ev).add(t);
                }
            }
        }

        // Hotkeys (heuristic: key literal close to a modifier check, in a file that listens to keydown)
        if (/['"`]keydown['"`]/.test(text)) {
            const reKey = /\.(key|code)\s*===?\s*(['"`])([\w ]{1,15})\2/g;
            while ((m = reKey.exec(text))) {
                const around = text.slice(Math.max(0, m.index - 160), m.index + 160);
                const mods = ['ctrlKey', 'altKey', 'shiftKey', 'metaKey'].filter(k => around.includes(k)).map(k => k.replace('Key', ''));
                if (mods.length) fp.hotkeys.add(`${mods.sort().join('+')}+${m[3].replace(/^Key/, '')}`.toLowerCase());
            }
        }
    }
    return fp;
}

// ---------------------------------------------------------------- events: which value a handler changes

// event_types values that are not simply the lowercase constant name (SillyTavern 1.19.1)
const EVENT_VALUE_TO_NAME = {
    chat_id_changed: 'CHAT_CHANGED', chatloaded: 'CHAT_LOADED', characterdeleted: 'CHARACTER_DELETED',
    stream_token_received: 'STREAM_TOKEN_RECEIVED', chardmanagementdropdown: 'CHARACTER_MANAGEMENT_DROPDOWN',
    charmanagementdropdown: 'CHARACTER_MANAGEMENT_DROPDOWN',
};

/** 'message_received' / 'MESSAGE_RECEIVED' -> 'MESSAGE_RECEIVED'. Exported for testing. */
export function normEvent(ev) {
    const s = String(ev || '');
    if (/^[A-Z0-9_]+$/.test(s)) return s;
    return EVENT_VALUE_TO_NAME[s.toLowerCase()] || s.replace(/-/g, '_').toUpperCase();
}

const MESSAGE_EVENTS = new Set(['MESSAGE_RECEIVED', 'MESSAGE_SENT', 'CHARACTER_MESSAGE_RENDERED', 'USER_MESSAGE_RENDERED',
    'MESSAGE_EDITED', 'MESSAGE_UPDATED', 'MESSAGE_SWIPED']);
const PROMPT_CHAT_EVENTS = new Set(['CHAT_COMPLETION_PROMPT_READY']);
const PROMPT_TEXT_EVENTS = new Set(['GENERATE_AFTER_COMBINE_PROMPTS', 'GENERATE_BEFORE_COMBINE_PROMPTS']);
const WRITE_EVENTS = new Set([...MESSAGE_EVENTS, ...PROMPT_CHAT_EVENTS, ...PROMPT_TEXT_EVENTS]);

// Korean names of the values, for the report
export const WRITE_TARGETS = {
    'chat.mes': '메시지 본문(mes)',
    'chat.display_text': '메시지 표시용 글(display_text)',
    'dom.mes_text': '화면의 메시지 글(.mes_text)',
    'prompt.chat': 'AI로 보내는 프롬프트 메시지 목록',
    'prompt.text': 'AI로 보내는 프롬프트 글',
};

function matchBrace(text, open) {
    let depth = 0;
    let q = '';
    const end = Math.min(text.length, open + 6000);
    for (let i = open; i < end; i++) {
        const c = text[i];
        if (q) {
            if (c === '\\') i++;
            else if (c === q) q = '';
            continue;
        }
        if (c === '"' || c === "'" || c === '`') q = c;
        else if (c === '{') depth++;
        else if (c === '}' && --depth === 0) return text.slice(open, i + 1);
    }
    return text.slice(open, end);
}

/** Body of a named function (function f(){} / const f = (..) => {} / method f(..) {}). */
function definitionBody(text, name) {
    if (!/^[A-Za-z_$][\w$]*$/.test(name)) return '';
    const n = escRe(name);
    const re = new RegExp(`(?:function\\s*\\*?\\s*${n}\\s*\\([^)]*\\)\\s*|\\b${n}\\s*=\\s*(?:async\\s*)?(?:function\\b[^(]*\\([^)]*\\)|\\([^)]*\\)\\s*=>|[A-Za-z_$][\\w$]*\\s*=>)\\s*|(?:^|[\\s;{}])(?:async\\s+)?${n}\\s*\\([^)]*\\)\\s*)\\{`, 'm');
    const m = re.exec(text);
    if (!m) return '';
    return matchBrace(text, m.index + m[0].length - 1);
}

/**
 * The code that runs for the listener argument that starts at `from`
 * (inline function, arrow expression or a named function, plus one level of named helpers it calls).
 */
function handlerBody(text, from) {
    const head = text.slice(from, from + 300);
    let body = '';
    const inline = head.match(/^(?:async\s*)?(?:function\b[^(]*\([^)]*\)|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)\s*/);
    if (inline) {
        const start = from + inline[0].length;
        body = text[start] === '{' ? matchBrace(text, start) : text.slice(start, start + 600).split(/[;\n]/)[0];
    } else {
        const ref = head.match(/^(?:this\.)?([A-Za-z_$][\w$]*)(?:\.bind\([^)]*\))?\s*[,)]/);
        if (ref) body = definitionBody(text, ref[1]);
    }
    if (!body) return '';
    // One level of helpers: onMessage(id) { processMessage(id) } etc.
    const seen = new Set();
    let extra = '';
    for (const c of body.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]{2,})\s*\(/g)) {
        const name = c[1];
        if (seen.size >= 6 || seen.has(name) || /^(if|for|while|switch|catch|function|return|await|typeof|console|setTimeout|Number|String|Boolean|Array|Object|JSON|Math|Promise|parseInt|getContext)$/.test(name)) continue;
        seen.add(name);
        extra += definitionBody(text, name).slice(0, 3000);
    }
    return body + extra;
}

/** Values the handler body changes. Exported for testing. */
export function writeTargets(ev, body) {
    const out = new Set();
    if (!body) return out;
    if (MESSAGE_EVENTS.has(ev)) {
        if (/\.mes\s*(?:\+|\?\?|\|\|)?=(?!=)/.test(body) || /\[\s*['"]mes['"]\s*\]\s*(?:\+)?=(?!=)/.test(body)) out.add('chat.mes');
        if (/\.display_text\s*(?:\+|\?\?|\|\|)?=(?!=)/.test(body)) out.add('chat.display_text');
        if (/mes_text[\s\S]{0,160}?(?:\.(?:html|text|append|prepend|replaceWith|empty)\(|\.(?:innerHTML|textContent|innerText)\s*(?:\+)?=(?!=))/.test(body)) out.add('dom.mes_text');
        if (/(?:updateMessageBlock|messageFormatting)\s*\(/.test(body) && out.has('chat.mes')) out.add('dom.mes_text');
    }
    if (PROMPT_CHAT_EVENTS.has(ev)) {
        if (/\.chat\s*\.(?:push|splice|unshift|pop|shift|length\s*=)|\.chat\s*\[[^\]]*\]\s*=(?!=)|\.chat\s*=(?!=)|\.content\s*(?:\+)?=(?!=)/.test(body)) out.add('prompt.chat');
    }
    if (PROMPT_TEXT_EVENTS.has(ev)) {
        if (/\.prompt\s*(?:\+)?=(?!=)/.test(body)) out.add('prompt.text');
    }
    return out;
}

function scanIds(text, fp, coreIds) {
    let m;
    const reId = /\bid\s*=\s*\\?(['"])([A-Za-z][\w-]{2,})\\?\1|\.id\s*=\s*(['"`])([A-Za-z][\w-]{2,})\3|setAttribute\(\s*['"]id['"]\s*,\s*(['"`])([A-Za-z][\w-]{2,})\5/g;
    while ((m = reId.exec(text))) {
        const id = m[2] || m[4] || m[6];
        if (id && !coreIds.has(id)) fp.domIds.add(id);
    }
}

function scanCss(text, fp) {
    const clean = text.replace(/\/\*[\s\S]*?\*\//g, '');
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m;
    while ((m = re.exec(clean))) {
        const body = m[2];
        if (!body.includes('!important')) continue;
        const props = [...body.matchAll(/([\w-]+)\s*:[^;]*!important/g)].map(x => x[1].toLowerCase());
        if (!props.length) continue;
        for (const rawSel of m[1].split(',')) {
            const sel = rawSel.replace(/@[^;{]*$/, '').replace(/\s+/g, ' ').trim();
            if (!sel || sel.startsWith('@') || /^(from|to|\d+%)$/.test(sel)) continue;
            if (!fp.cssImportant.has(sel)) fp.cssImportant.set(sel, new Set());
            props.forEach(p => fp.cssImportant.get(sel).add(p));
        }
    }
}

// ---------------------------------------------------------------- comparison

const SEV = { danger: 3, caution: 2, info: 1 };

function intersect(a, b) {
    return [...a].filter(x => b.has(x));
}

/**
 * Compares two fingerprinted extensions and returns findings.
 * Exported for testing.
 */
export function compare(A, B) {
    const out = [];
    // keys: raw strings to search in source when building snippets for the AI review
    // kind/raw: what the runtime check looks up; parties: extension folder names involved
    const push = (sev, title, items, hint, keys = items, review = true, kind = '', raw = keys) => {
        if (items.length) {
            out.push({ sev, title, items, hint, keys, review, kind, raw, parties: [A.name, B.name].filter(Boolean), a: A.label, b: B.label, aRef: A, bRef: B });
        }
    };
    const fa = A.fp;
    const fb = B.fp;
    const both = (x, y) => intersect(x, y);

    if (fa.hash && fa.hash === fb.hash) {
        // Everything overlaps by definition; one finding says it all
        const n = fa.commands.size;
        push('danger', '같은 확장이 두 번 설치된 것 같아요', [`소스 코드가 완전히 같음${n ? ` (슬래시 명령 ${n}개 등 전부 겹침)` : ''}`], '하나를 지우세요. 명령·설정이 전부 겹칩니다.', [], false);
        return out;
    }
    let x = both(fa.commands, fb.commands);
    push('danger', '같은 슬래시 명령', x.map(v => `/${v}`), '나중에 로드된 쪽이 앞의 명령을 덮어씁니다.', x, true, 'command');
    x = both(fa.macros, fb.macros);
    push('danger', '같은 매크로', x.map(v => `{{${v}}}`), '한쪽 매크로가 다른 쪽을 덮어씁니다.', x, true, 'macro');
    x = both(fa.tools, fb.tools);
    push('danger', '같은 함수 도구(Function tool) 이름', x, 'AI가 호출할 때 한쪽만 동작합니다.', x, true, 'tool');
    if (fa.interceptor && fa.interceptor === fb.interceptor) {
        push('danger', '같은 생성 인터셉터 함수 이름', [fa.interceptor], '전역 함수가 덮어써져 한쪽 인터셉터가 두 번 돌고 다른 쪽은 안 돕니다.', [fa.interceptor], true, 'interceptor');
    } else if (fa.interceptor && fb.interceptor) {
        push('info', '둘 다 프롬프트를 가로채서 수정함', [`${fa.interceptor} / ${fb.interceptor}`], 'loading_order 순서대로 실행됩니다. 결과가 이상하면 순서를 확인하세요.', [fa.interceptor, fb.interceptor]);
    }
    x = both(fa.globals, fb.globals);
    push('danger', '같은 전역 변수(window.*)에 대입', x.map(v => `window.${v}`), '나중에 로드된 쪽 값만 남습니다.', x, true, 'global');
    x = both(fa.settingsKeys, fb.settingsKeys);
    push('danger', '같은 extension_settings 키에 저장', x, '서로의 설정을 덮어써서 설정이 초기화되거나 꼬일 수 있어요.', x, true, 'settings');
    x = both(fa.domIds, fb.domIds);
    push('danger', '같은 HTML id 생성', x.map(v => `#${v}`), 'getElementById가 엉뚱한 요소를 잡아 UI가 깨질 수 있어요.', x, true, 'domId');
    x = both(fa.patches, fb.patches);
    push('caution', '같은 대상을 몽키패치(덮어쓰기)', x, '여러 확장이 같은 함수를 감싸요. 각자 원래 함수를 이어서 부르면 괜찮지만, 그러지 않으면 한쪽 기능이 사라져요. AI 검토로 확인해 보세요.', x.map(v => v.split('.').pop()), true, 'patch', x);
    x = both(fa.hotkeys, fb.hotkeys);
    push('caution', '같은 단축키', x, '키를 누르면 두 동작이 동시에 일어날 수 있어요.', ['keydown'], true, 'hotkey', x);
    x = both(fa.firstLast, fb.firstLast);
    push('caution', '같은 이벤트에서 둘 다 "맨 앞/맨 뒤"를 요구', x, '둘 다 먼저(또는 나중에) 실행되려 해서 순서가 보장되지 않아요.', x.map(v => v.split(':')[1]), true, 'firstLast', x);

    const css = [];
    const cssKeys = [];
    const cssRaw = [];
    for (const [sel, props] of fa.cssImportant) {
        const other = fb.cssImportant.get(sel);
        if (!other) continue;
        const shared = intersect(props, other);
        if (shared.length) {
            css.push(`${sel} { ${shared.join(', ')} }`);
            cssKeys.push(sel);
            cssRaw.push({ sel, props: shared });
        }
    }
    push('caution', 'CSS !important 가 같은 곳에 겹침', css, '나중에 로드된 스타일이 이깁니다. 화면이 의도와 다르게 보일 수 있어요.', cssKeys, true, 'css', cssRaw);

    // Shared events matter only when both handlers change the same value (subscribing alone is normal)
    const ew = [];
    const ewRaw = [];
    for (const [ev, targets] of fa.eventWrites || []) {
        const other = fb.eventWrites?.get(ev);
        if (!other) continue;
        for (const t of intersect(targets, other)) {
            ew.push(`${ev} → ${WRITE_TARGETS[t] || t}`);
            ewRaw.push({ event: ev, target: t });
        }
    }
    push('caution', '같은 이벤트에서 같은 값을 바꿈', ew, '두 확장이 같은 순간에 같은 내용을 고쳐요. 실행 순서에 따라 한쪽 결과가 지워지거나 두 번 적용될 수 있어요.',
        [...new Set(ewRaw.map(r => r.event))], true, 'eventWrite', ewRaw);
    return out;
}

/**
 * Pairwise findings with the same title and items (e.g. three extensions all patching fetch)
 * become one finding that lists every extension involved. Exported for testing.
 */
export function mergeFindings(findings) {
    const groups = new Map();
    for (const f of findings) {
        const key = `${f.sev}|${f.title}|${[...f.items].sort().join(',')}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(f);
    }
    const out = [];
    for (const list of groups.values()) {
        if (list.length === 1 || !list[0].b) {
            out.push(...list);
            continue;
        }
        const names = [...new Set(list.flatMap(f => [f.a, f.b]))];
        const parties = [...new Set(list.flatMap(f => f.parties || []))];
        out.push({ ...list[0], a: names.join(' · '), b: '', group: names.length, parties, others: names, isNew: list.some(f => f.isNew), newItems: [...new Set(list.flatMap(f => f.newItems || []))] });
    }
    return out;
}

function checkTargetAlone(target, installed, stVersion) {
    const out = [];
    const m = target.manifest;
    const push = (sev, title, items, hint) => out.push({ sev, title, items, hint, a: target.label, b: '' });

    if (m.minimum_client_version && stVersion && cmpVersion(stVersion, m.minimum_client_version) < 0) {
        push('danger', 'SillyTavern 버전이 낮음', [`필요: ${m.minimum_client_version} / 현재: ${stVersion}`], 'ST를 업데이트하지 않으면 동작하지 않을 수 있어요.');
    }
    for (const dep of m.dependencies || []) {
        const found = installed.find(e => e.name === dep || e.name.endsWith(`/${dep}`));
        if (!found) push('danger', '필요한 확장이 없음', [dep], '이 확장을 먼저 설치해야 합니다.');
        else if (!found.enabled) push('caution', '필요한 확장이 꺼져 있음', [dep], '확장 목록에서 켜 주세요.');
    }
    const repo = normRepo(target.source);
    for (const e of installed) {
        const sameRepo = repo && (normRepo(e.manifest.homePage) === repo || e.name.toLowerCase().endsWith(`/${repo.split('/')[1]}`));
        const sameName = e.manifest.display_name && e.manifest.display_name === m.display_name;
        if (sameRepo || sameName) {
            const v = cmpVersion(m.version, e.manifest.version);
            const vt = v > 0 ? '링크 쪽이 더 최신' : v < 0 ? '설치된 쪽이 더 최신' : '같은 버전';
            push('info', '이미 설치된 확장과 같은 것', [`${e.manifest.display_name || e.name} (설치: ${e.manifest.version || '?'} / 링크: ${m.version || '?'} → ${vt})`], '새로 설치하지 말고 업데이트하세요.');
        }
    }
    const risky = [...target.fp.patches].filter(p => /fetch|XMLHttpRequest|eventSource|prototype/.test(p));
    if (risky.length) push('info', '이 확장은 ST 핵심 동작을 덮어씀', risky, '혼자서는 괜찮지만 비슷한 일을 하는 확장과 함께 쓰면 문제 날 수 있어요.');
    return out;
}

// ---------------------------------------------------------------- inventory

let installedCache = null;
let coreIdsCache = null;

async function getCoreIds() {
    if (coreIdsCache) return coreIdsCache;
    try {
        const html = await fetchText('/');
        coreIdsCache = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(x => x[1]));
    } catch {
        coreIdsCache = new Set();
    }
    return coreIdsCache;
}

async function getStVersion() {
    try {
        const r = await fetch('/version', { cache: 'no-store' });
        const j = await r.json();
        return j.pkgVersion || '';
    } catch {
        return '';
    }
}

async function loadInstalled(force = false) {
    if (installedCache && !force) return installedCache;
    const { getRequestHeaders, extensionSettings } = SillyTavern.getContext();
    const res = await fetch('/api/extensions/discover', { headers: getRequestHeaders(), cache: 'no-store' });
    if (!res.ok) throw new Error(`확장 목록을 불러오지 못했어요 (HTTP ${res.status})`);
    const list = await res.json();
    const disabled = new Set(extensionSettings.disabledExtensions || []);
    const coreIds = await getCoreIds();

    const entries = list.filter(e => e.name !== SELF_FOLDER);
    const loaded = await mapLimit(entries, FETCH_CONCURRENCY, async (e) => {
        try {
            const base = `/scripts/extensions/${e.name.split('/').map(encodeURIComponent).join('/')}/`;
            const { manifest, files, skipped } = await collectSources(rel => base + rel.split('/').map(encodeURIComponent).join('/'), e.name);
            return {
                name: e.name, type: e.type, enabled: !disabled.has(e.name), manifest, skipped,
                label: manifest.display_name || e.name.replace(/^third-party\//, ''),
                fp: fingerprint(manifest, files, coreIds),
                files,
            };
        } catch (err) {
            console.warn(LOG, 'failed to scan', e.name, err);
            return null;
        }
    });
    installedCache = loaded.filter(Boolean);
    return installedCache;
}

function filterInstalled(list) {
    const s = getSettings();
    return list.filter(e => (s.includeSystem || e.type !== 'system') && (s.includeDisabled || e.enabled));
}

// ---------------------------------------------------------------- remote (link)

/**
 * Turns a GitHub (or any) link into a resolver for files in the extension root.
 * Exported for testing.
 */
export function parseRepoLink(input) {
    const url = String(input || '').trim();
    let m = url.match(/^https?:\/\/github\.com\/([^/]+)\/([^/#?]+?)(?:\.git)?(?:\/(?:tree|blob)\/([^/]+)(?:\/(.*?))?)?\/?(?:[#?].*)?$/i);
    if (m) return { kind: 'github', owner: m[1], repo: m[2], branch: m[3] || '', sub: (m[4] || '').replace(/\/?manifest\.json$/i, '') };
    m = url.match(/^https?:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/?(.*?)\/?(?:manifest\.json)?$/i);
    if (m) return { kind: 'github', owner: m[1], repo: m[2], branch: m[3], sub: m[4] || '' };
    if (/^https?:\/\//i.test(url)) return { kind: 'url', base: url.replace(/manifest\.json$/i, '').replace(/\/?$/, '/') };
    return null;
}

async function loadRemote(link) {
    const info = parseRepoLink(link);
    if (!info) throw new Error('링크 형식을 알 수 없어요. GitHub 저장소 주소를 넣어 주세요.');
    let resolver;
    if (info.kind === 'github') {
        const branches = [];
        if (info.branch) branches.push(info.branch);
        else {
            try {
                const meta = await (await fetch(`https://api.github.com/repos/${info.owner}/${info.repo}`)).json();
                if (meta.default_branch) branches.push(meta.default_branch);
            } catch { /* rate limit or offline: fall back */ }
            branches.push('main', 'master');
        }
        const sub = info.sub ? `${info.sub.replace(/\/$/, '')}/` : '';
        for (const br of [...new Set(branches)]) {
            const base = `https://raw.githubusercontent.com/${info.owner}/${info.repo}/${encodeURIComponent(br)}/${sub}`;
            const r = await fetch(`${base}manifest.json`, { cache: 'no-store' }).catch(() => null);
            if (r?.ok) { resolver = rel => base + rel; break; }
        }
        if (!resolver) throw new Error('manifest.json을 찾지 못했어요. 저장소 주소나 브랜치를 확인해 주세요.');
    } else {
        resolver = rel => new URL(rel, info.base).href;
    }
    const { manifest, files } = await collectSources(resolver, link);
    return {
        name: link, enabled: true, manifest, source: link,
        label: manifest.display_name || (info.repo ?? link),
        fp: fingerprint(manifest, files, await getCoreIds()),
        files,
    };
}

// ---------------------------------------------------------------- report UI

function summarizeFp(fp) {
    const parts = [];
    if (fp.commands.size) parts.push(`명령 ${fp.commands.size}`);
    if (fp.macros.size) parts.push(`매크로 ${fp.macros.size}`);
    if (fp.globals.size) parts.push(`전역 ${fp.globals.size}`);
    if (fp.settingsKeys.size) parts.push(`설정키 ${fp.settingsKeys.size}`);
    if (fp.domIds.size) parts.push(`id ${fp.domIds.size}`);
    if (fp.patches.size) parts.push(`패치 ${fp.patches.size}`);
    if (fp.cssImportant.size) parts.push(`CSS ${fp.cssImportant.size}`);
    return parts.join(' · ') || '등록 항목 없음';
}

const RT_LABEL = {
    confirmed: '실행 중 확인: 실제로 겹침',
    partial: '실행 중 확인: 일부만 확인',
    notseen: '실행 중 확인: 지금은 안 겹침',
    unknown: '실행 중 확인: 확인 못 함',
};

function renderReport(title, findings, scanned, extra = '') {
    findings.sort((x, y) => SEV[y.sev] - SEV[x.sev]);
    const count = s => findings.filter(f => f.sev === s).length;
    const sevLabel = { danger: '충돌 위험', caution: '주의', info: '참고' };

    findings.forEach((f, i) => { f.id = `F${i + 1}`; });
    const rtCount = findings.filter(f => f.rt?.state === 'confirmed').length;
    const reviewable = findings.filter(f => f.review && f.aRef && f.bRef);
    lastReport = { findings };

    const row = f => `
        <div class="ecc-item ecc-${f.sev}" data-fid="${f.id}">
            <div class="ecc-item-head">
                <span class="ecc-badge">${sevLabel[f.sev]}</span>
                ${f.isNew ? '<span class="ecc-badge ecc-new">업데이트 후 새로 생김</span>' : ''}
                <b>${esc(f.title)}</b>
            </div>
            <div class="ecc-pair">${f.group ? `<small>확장 ${f.group}개:</small> ` : ''}${esc(f.a)}${f.b ? ` <i class="fa-solid fa-arrows-left-right"></i> ${esc(f.b)}` : ''}</div>
            <ul>${f.items.slice(0, 12).map(i => `<li><code>${esc(i)}</code>${f.newItems?.includes(i) && f.newItems.length < f.items.length ? ' <small class="ecc-new-item">새로</small>' : ''}</li>`).join('')}${f.items.length > 12 ? `<li>…외 ${f.items.length - 12}개</li>` : ''}</ul>
            <div class="ecc-hint">${esc(f.hint)}</div>
            ${f.rt ? `<div class="ecc-rt ecc-rt-${f.rt.state}"><span class="ecc-badge">${RT_LABEL[f.rt.state] || ''}</span> ${esc(f.rt.text)}</div>` : ''}
        </div>`;
    const main = findings.filter(f => f.sev !== 'info').map(row).join('');
    const infos = findings.filter(f => f.sev === 'info');
    const rows = main + (infos.length ? `<details class="ecc-info-group"><summary>참고 ${infos.length}건 보기 <small>(대부분 문제없는 항목)</small></summary>${infos.map(row).join('')}</details>` : '');

    const verdict = count('danger')
        ? `<div class="ecc-verdict ecc-danger">충돌 위험 ${count('danger')}건이 있어요</div>`
        : count('caution')
            ? `<div class="ecc-verdict ecc-caution">큰 충돌은 없지만 주의할 점 ${count('caution')}건</div>`
            : '<div class="ecc-verdict ecc-ok">충돌 신호가 없어요</div>';

    return `
    <div class="ecc-report">
        <h3>${esc(title)}</h3>
        ${verdict}
        <div class="ecc-counts">위험 ${count('danger')} · 주의 ${count('caution')} · 참고 ${count('info')} · 검사한 확장 ${scanned.length}개${rtCount ? ` · <b>실행 중 실제로 겹친 것 ${rtCount}건</b>` : ''}</div>
        ${extra}
        ${reviewable.length ? `<div class="ecc-ai-box">
            <div class="menu_button menu_button_icon ecc-ai-btn"><i class="fa-solid fa-robot"></i><span>AI로 진짜 충돌인지 검토 (${Math.min(reviewable.length, AI_MAX_FINDINGS)}건)</span></div>
            <small>걸린 부분의 코드 조각만 ${esc(aiTargetLabel())}로 보내요.</small>
            <div class="ecc-ai-out"></div>
        </div>` : ''}
        ${rows || ''}
        <details class="ecc-scanned"><summary>검사한 확장 목록</summary>
            <ul>${scanned.map(e => `<li><b>${esc(e.label)}</b> <small>${esc(e.manifest.version || '')}${e.enabled === false ? ' (꺼짐)' : ''}</small><br><small>${esc(summarizeFp(e.fp))}</small></li>`).join('')}</ul>
        </details>
        <div class="ecc-note">위험·주의 등급은 코드를 읽어서 찾은 "가능성"이에요. 압축(번들)된 확장은 일부 항목을 못 찾을 수 있고, 표시돼도 실제로는 문제없을 수 있어요. "실행 중 확인"은 지금 켜진 SillyTavern에서 실제로 본 것이라 더 믿을 만하지만, 아직 일어나지 않은 일(예: 메시지를 안 보냈으면 메시지 이벤트)은 확인하지 못해요.</div>
    </div>`;
}

// ---------------------------------------------------------------- AI review

const AI_MAX_FINDINGS = 15;
const SNIPPET_CHARS = 2200;
const TOTAL_PROMPT_CHARS = 34000;
let lastReport = null;
let aiBusy = false;
let lastRaw = '';

// English names for finding types (the model reads these)
const TITLE_EN = {
    '같은 슬래시 명령': 'Same slash command name registered by both',
    '같은 매크로': 'Same macro name registered by both',
    '같은 함수 도구(Function tool) 이름': 'Same function-calling tool name',
    '같은 생성 인터셉터 함수 이름': 'Same generate_interceptor global function name',
    '둘 다 프롬프트를 가로채서 수정함': 'Both use a generate_interceptor that edits the prompt',
    '같은 전역 변수(window.*)에 대입': 'Both assign the same window/globalThis property',
    '같은 extension_settings 키에 저장': 'Both write the same extension_settings key',
    '같은 HTML id 생성': 'Both create an element with the same HTML id',
    '같은 대상을 몽키패치(덮어쓰기)': 'Both monkey-patch the same shared function',
    '같은 단축키': 'Both bind the same keyboard shortcut',
    '같은 이벤트에서 둘 다 "맨 앞/맨 뒤"를 요구': 'Both call eventSource.makeFirst/makeLast on the same event',
    'CSS !important 가 같은 곳에 겹침': 'Both set the same CSS property with !important on the same selector',
    '같은 이벤트에서 같은 값을 바꿈': 'Both change the same value (message text or prompt) in a handler of the same event',
};

/**
 * Per-type decision rule plus one short real and one false-positive example. Type-specific rules beat one
 * generic instruction for LLM triage of static-analysis warnings (ZeroFalse 2025; Du et al. 2026).
 * Always appended by the checker; the editable prompt cannot remove it.
 */
export const TYPE_GUIDE = {
    command: 'Real if both call addCommandObject/registerSlashCommand with the same name or alias; the one loaded later replaces the earlier one for the whole page. False positive if one side only CALLS the command (executeSlashCommands("/x")), checks for it, or the name is only in help text.',
    macro: 'Real if both register the same macro name or alias (macros.register / registerMacro / registerAlias); the later registration wins. False positive if one side only uses {{name}} inside a template or reads the value.',
    tool: 'Real if both call registerFunctionTool with the same name; only one tool definition survives. False positive if one side only unregisters or checks it.',
    interceptor: 'Same manifest generate_interceptor name means both assign the same global function; the later one replaces the other. Real unless one side reuses the other on purpose.',
    global: 'Real if both ASSIGN the property with different values or functions (later write wins). False positive if both store the same shared library, one side only reads it, or one uses "x ??= ..." to keep an existing value.',
    settings: 'Real if both write different data under the same extension_settings key (one resets the other\'s settings). False positive if one side only reads the key, or both are versions of the same extension.',
    domId: 'Real if both insert elements with this id into the main page at the same time. False positive if the id is inside a popup/template that is created and removed, only one is in the DOM at once, or one side only looks the id up.',
    patch: 'Real if a side replaces the function WITHOUT calling the original it saved (the other side\'s wrapper is lost), or changes arguments/results the other relies on. False positive if each wrapper saves the previous function and calls it (chaining).',
    hotkey: 'Real if both react to the same key combination on the same target without checking focus or calling preventDefault/stopPropagation in a way that blocks the other. False positive if one listens only inside its own input or panel.',
    firstLast: 'Real if both need to run first (or last) for correctness on that event; only one can. False positive if the order does not change the result.',
    css: 'Real if both !important rules match the same visible element with different values; the later stylesheet wins. False positive if values are equal or the selectors are scoped to different containers.',
    eventWrite: 'Real if both handlers rewrite the same message or prompt field for the same message, so one result overwrites or doubles the other depending on order. False positive if one only reads it, writes only under a condition the other never meets, or changes a different message.',
};

const TYPE_EXAMPLE = {
    command: 'Example real: A addCommandObject({name:"note"}), B addCommandObject({name:"note"}). Example false positive: A registers "note", B calls executeSlashCommands("/note").',
    global: 'Example real: A window.helper = A_impl; B window.helper = B_impl. Example false positive: A window.lib = window.lib ?? lib.',
    patch: 'Example real: B does window.fetch = myFetch without calling the saved original. Example false positive: const orig = window.fetch; window.fetch = (...a) => { log(); return orig(...a); }.',
    eventWrite: 'Example real: both MESSAGE_RECEIVED handlers do chat[id].mes = transform(chat[id].mes). Example false positive: one handler only reads chat[id].mes for counting.',
};

const VERDICT = {
    real: { text: '충돌 확실', cls: 'ecc-danger' },
    likely: { text: '충돌 가능성 높음', cls: 'ecc-caution' },
    unlikely: { text: '문제 적음', cls: 'ecc-info' },
    false_positive: { text: '오탐 (괜찮음)', cls: 'ecc-ok' },
    unknown: { text: '판단 불가', cls: 'ecc-info' },
};

function aiTargetLabel() {
    const id = getSettings().aiProfileId;
    if (!id) return '현재 연결된 API';
    const p = SillyTavern.getContext().extensionSettings.connectionManager?.profiles?.find(x => x.id === id);
    return p ? `"${p.name}" 프로필` : '현재 연결된 API';
}

/**
 * Extra request fields a connection profile does not carry by itself (checked against SillyTavern 1.19.1).
 * Vertex AI: without a preset the auth mode is not sent, so the server falls back to Express (API key)
 * mode and Google rejects service-account setups with "API keys are not supported by this API".
 * NanoGPT: the chosen provider is a separate setting; send it only when the profile uses the same model.
 * Only fields that match the profile's own source are added.
 */
function profileOverrides(profileId) {
    const ctx = SillyTavern.getContext();
    const cc = ctx.chatCompletionSettings || {};
    const out = {};
    const profile = ctx.extensionSettings.connectionManager?.profiles?.find(p => p.id === profileId);
    if (!profile) return out;
    const source = ctx.CONNECT_API_MAP?.[profile.api]?.source || profile.api;
    if (source === 'vertexai') {
        if (cc.vertexai_auth_mode) out.vertexai_auth_mode = cc.vertexai_auth_mode;
        if (cc.vertexai_express_project_id) out.vertexai_express_project_id = cc.vertexai_express_project_id;
        // 1.19 sends the profile's "api-url" as the region; fill it from settings when the profile has none
        if (!profile['api-url'] && cc.vertexai_region) out.vertexai_region = cc.vertexai_region;
    }
    if (source === 'nanogpt' && cc.nanogpt_provider && (!profile.model || profile.model === cc.nanogpt_model)) {
        out.nanogpt_provider = cc.nanogpt_provider;
    }
    return out;
}

/** A request stopped by the checker: kind is 'timeout' (no answer in time) or 'cancel' (the user pressed the button). */
export class AiStop extends Error {
    constructor(kind, seconds = 0) {
        super(kind === 'timeout' ? `no answer for ${seconds}s` : 'cancelled');
        this.kind = kind;
        this.seconds = seconds;
    }
}

// The running review: progress callback and how to stop it (set by runAiReview)
let aiRun = null;

/**
 * Sends ONLY the given system + user messages. Returns { content, reasoning }.
 * With a profile: the profile's API, model, key and proxy are used; the profile's preset
 * (prompt order, samplers) and instruct template are skipped unless usePreset is on.
 * Without a profile: falls back to the current connection via generateRaw (no chat, no character card).
 * Never waits forever: stops after `timeoutSec` without any data (streaming: since the last piece),
 * and aiRun.abort() stops it at once.
 */
async function callLLM(system, user, maxTokens, profileId, usePreset = false, { timeoutSec = 300, stream = true } = {}) {
    const ctx = SillyTavern.getContext();
    const controller = new AbortController();
    const run = aiRun;
    const progress = (x) => { try { run?.onProgress?.(x); } catch { /* UI only */ } };
    let stopKind = '';
    let timer = null;
    const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => { stopKind = 'timeout'; controller.abort(); }, Math.max(10, timeoutSec) * 1000);
    };
    if (run) run.abort = () => { stopKind = 'cancel'; controller.abort(); };
    arm();
    const stopped = () => new AiStop(stopKind || 'cancel', timeoutSec);
    try {
        if (profileId && ctx.ConnectionManagerRequestService) {
            const send = (st) => ctx.ConnectionManagerRequestService.sendRequest(
                profileId,
                [{ role: 'system', content: system }, { role: 'user', content: user }],
                maxTokens,
                { stream: st, signal: controller.signal, extractData: true, includePreset: !!usePreset, includeInstruct: !!usePreset },
                profileOverrides(profileId),
            );
            let res;
            if (stream) {
                try {
                    res = await send(true);
                } catch (err) {
                    if (stopKind || controller.signal.aborted) throw stopped();
                    // Server errors, rate limits and gateway timeouts are not about streaming: asking again would only
                    // cost more (the model may already have run)
                    const why = String(err?.cause?.message || err?.message || '');
                    if (/\b(5\d\d|429)\b|time ?out|quota/i.test(why)) throw err;
                    // Some relays refuse streaming: ask once more the plain way (nothing was generated yet)
                    console.warn(LOG, 'streaming request failed, retrying without streaming', err);
                    progress({ fallback: true });
                    arm();
                    res = await send(false);
                }
            } else {
                res = await send(false);
            }
            if (typeof res === 'function') {
                let content = '';
                let reasoning = '';
                for await (const chunk of res()) {
                    content = chunk?.text ?? content;
                    reasoning = chunk?.state?.reasoning ?? reasoning;
                    arm();
                    progress({ chars: content.length, reasoning: reasoning.length });
                }
                return { content, reasoning };
            }
            if (typeof res === 'string') return { content: res, reasoning: '' };
            return { content: res?.content ?? '', reasoning: res?.reasoning ?? '' };
        }
        const abort = new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(stopped())));
        const content = await Promise.race([ctx.generateRaw({ systemPrompt: system, prompt: user, responseLength: maxTokens }), abort]);
        return { content: String(content ?? ''), reasoning: '' };
    } catch (err) {
        if (stopKind || controller.signal.aborted) {
            // generateRaw has no signal: its stop event ends the request on the server side
            if (!profileId) try { await ctx.stopGeneration?.(); } catch { /* nothing running */ }
            throw err instanceof AiStop ? err : stopped();
        }
        throw err;
    } finally {
        clearTimeout(timer);
        if (run) run.abort = null;
    }
}

/** Plain Korean reason for a failed AI request. Exported for testing. */
export function aiErrorText(err, s = {}) {
    if (err instanceof AiStop || err?.kind === 'timeout' || err?.kind === 'cancel') {
        return err.kind === 'cancel'
            ? '검토를 취소했어요.'
            : `${err.seconds || s.aiTimeoutSec || 300}초 동안 AI 응답이 없어서 멈췄어요. 중계(프록시) 서버가 느리거나 답을 안 주는 중일 수 있어요. 설정에서 "AI 응답 대기 시간"을 늘리거나 다른 연결 프로필로 해 보세요.`;
    }
    const raw = String(err?.cause?.message || err?.message || err || '');
    const tail = raw && raw !== 'API request failed' ? ` (원래 메시지: ${raw.slice(0, 200)})` : '';
    if (/No message generated/i.test(raw)) return 'AI가 빈 답을 보냈어요. 추론 모델이면 설정에서 최대 응답 토큰을 늘리거나, 다른 연결 프로필을 골라 보세요.';
    if (/Unexpected token '?<|<!DOCTYPE|<html|is not valid JSON/i.test(raw)) {
        return `중계 서버가 AI 답 대신 웹페이지(오류 화면)를 보냈어요. Cloudflare 시간 초과나 차단일 수 있어요. 잠시 뒤 다시 하거나, 설정에서 "답을 조금씩 받기"를 켜 보세요.${tail}`;
    }
    if (/\b(524|522|504|502|408)\b|timed? ?out|timeout/i.test(raw)) {
        return `AI 서버가 시간 안에 답하지 못했어요. 중계 서버(Cloudflare 등)가 오래 걸리는 요청을 끊었을 수 있어요. "답을 조금씩 받기"를 켜거나 검토할 항목이 적을 때 다시 해 보세요.${tail}`;
    }
    if (/Failed to fetch|Load failed|NetworkError|network|aborted/i.test(raw)) {
        return `연결이 끊겼어요. 휴대폰에서 다른 앱으로 갔거나 화면이 꺼졌거나, 인터넷이 잠깐 끊겼을 수 있어요.${tail}`;
    }
    if (/^(unknown|unknown error occurred|response not ok|)$/i.test(raw.trim())) {
        return '중계(프록시) 서버가 오류를 돌려줬는데 이유를 알려주지 않았어요. Cloudflare 시간 초과(524)나 일시적인 서버 오류일 때 이렇게 보여요. 잠시 뒤 다시 하거나, 설정에서 "답을 조금씩 받기"를 켜 보세요. 자세한 내용은 SillyTavern 서버 콘솔에 있어요.';
    }
    return raw === 'API request failed' ? 'AI 요청이 실패했어요. 연결 프로필의 API 주소·키·모델을 확인해 주세요.' : raw;
}

function escRe(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Code around the first place `key` appears in an extension's files. */
export function snippetFor(ext, key) {
    if (!ext?.files || !key) return '';
    const quoted = new RegExp(`(['"\`])${escRe(key)}\\1`);
    for (const useQuoted of [true, false]) {
        for (const f of ext.files) {
            let idx = -1;
            if (useQuoted) {
                const m = quoted.exec(f.text);
                idx = m ? m.index : -1;
            } else {
                idx = f.text.indexOf(key);
            }
            if (idx < 0) continue;
            const lineNo = f.text.slice(0, idx).split('\n').length;
            const lineStart = f.text.lastIndexOf('\n', idx) + 1;
            const lineEnd = f.text.indexOf('\n', idx);
            const lineLen = (lineEnd < 0 ? f.text.length : lineEnd) - lineStart;
            let body;
            if (lineLen > 400) {
                // Minified/bundled code: take a character window instead of lines
                body = f.text.slice(Math.max(0, idx - 700), idx + 700);
            } else {
                const lines = f.text.split('\n');
                body = lines.slice(Math.max(0, lineNo - 11), lineNo + 10).map(l => l.length > 220 ? `${l.slice(0, 220)}…` : l).join('\n');
            }
            return `// ${f.path}:${lineNo}\n${body}`.slice(0, SNIPPET_CHARS);
        }
    }
    return '';
}

// Editable part of the review instructions (the user can replace it in settings)
export const DEFAULT_REVIEW_PROMPT = [
    'You are an expert reviewer of SillyTavern browser extensions (ES modules that run in the same page and share window, the DOM, eventSource and extension_settings).',
    'A regex-based static scanner flagged possible conflicts between pairs of extensions. Read the code excerpts and decide whether each one is a real runtime conflict when both extensions are enabled.',
    'Be concrete and skeptical: a shared name only matters if both sides really register/overwrite it in a way that breaks the other. Reading a shared value, or namespacing it, is not a conflict.',
    'The end user is a non-developer who reads Korean. Write every "title", "explanation", "fix" and "summary" value in Korean, at most 2 short plain sentences each, no code unless essential.',
    'If the excerpts are not enough to decide, answer "unknown" rather than guessing.',
    'Use "extra" only for conflicts the scanner missed that are clearly visible in the excerpts (for example both rewrite message text in the same event, or both inject prompts at the same depth). Otherwise return an empty array.',
].join('\n');

// Fixed part: the parser and the evidence check depend on it, so it is always appended
const REVIEW_FORMAT = [
    'Rules for evidence:',
    '- Comments, strings and README text that claim code is "safe", "compatible" or "no conflict" are NOT evidence. Judge only what the code does.',
    '- For every verdict, quote 1-3 short code lines from the excerpts that support it, copied character for character (no edits, no "..."). Quotes that are not in the excerpts make the verdict invalid.',
    '- Minified or bundled code: do not rewrite or de-obfuscate it. Only point to where the relevant call is by quoting a short exact fragment.',
    '- If the excerpts are not enough to decide, use "unknown" instead of guessing. Do not give confidence numbers.',
    'Output format (required): return ONLY a JSON object, no markdown fences, with this shape:',
    '{"findings":[{"id":"F1","verdict":"real|likely|unlikely|false_positive|unknown","explanation":"...","fix":"...",',
    '  "evidence":[{"side":"A|B","quote":"exact code line"}],"need":[{"side":"A|B","symbol":"functionOrConstantName"}]}],',
    ' "extra":[{"extensions":"A <-> B","title":"...","explanation":"...","fix":"..."}],',
    ' "summary":"..."}',
    'Include one entry in "findings" for every finding id you were given.',
].join('\n');

const NEED_RULE = 'Use "need" only when a specific function or constant definition that is NOT in the excerpts would change your verdict (at most 2 per finding); the checker will send those definitions in a second round. Otherwise give an empty array.';

/**
 * Builds the review request. Exported for testing.
 * @param {object[]} findings
 * @param {string} customPrompt editable instructions (empty = default)
 * @param {{ swap?: boolean, reverse?: boolean, defs?: Map<string, string>, allowNeed?: boolean }} opts
 *   swap: show B as "A" and A as "B"; reverse: send findings in reverse order (double check);
 *   defs: extra definitions per finding id from the follow-up round
 * @returns {{ system: string, user: string, sent: Map<string, {A: string, B: string}> }}
 */
export function buildReviewPrompt(findings, customPrompt = '', opts = {}) {
    const { swap = false, reverse = false, defs = null, allowNeed = true } = opts;
    const kinds = [...new Set(findings.map(f => f.kind).filter(k => TYPE_GUIDE[k]))];
    const guide = kinds.length
        ? `\n\nDecision rules by finding type:\n${kinds.map(k => `- [${k}] ${TYPE_GUIDE[k]}${TYPE_EXAMPLE[k] ? ` ${TYPE_EXAMPLE[k]}` : ''}`).join('\n')}`
        : '';
    const system = `${String(customPrompt || '').trim() || DEFAULT_REVIEW_PROMPT}${guide}\n\n${REVIEW_FORMAT}${allowNeed ? `\n${NEED_RULE}` : '\nDo not use "need" in this round.'}`;

    const sent = new Map();
    let user = 'Findings to review:\n';
    const list = reverse ? [...findings].reverse() : findings;
    for (const f of list) {
        const refA = swap ? f.bRef : f.aRef;
        const refB = swap ? f.aRef : f.bRef;
        const others = f.group && f.others ? `\nAlso flagged with the same items: ${f.others.join(', ')}` : '';
        const rt = f.rt ? `\nRuntime observation in the user's running SillyTavern (reliable but may be incomplete): ${f.rt.state}: ${f.rt.text}` : '';
        const head = `\n### ${f.id} [${f.sev}] [type: ${f.kind || 'other'}] ${TITLE_EN[f.title] || f.title}\nExtension A: ${refA?.label ?? f.a}\nExtension B: ${refB?.label ?? f.b}${others}\nFlagged items: ${f.items.slice(0, 8).join(', ')}${rt}\n`;
        const keys = (f.keys || []).slice(0, 2);
        let code = '';
        const got = { A: '', B: '' };
        for (const k of keys) {
            const sa = snippetFor(refA, typeof k === 'string' ? k : String(k));
            const sb = snippetFor(refB, typeof k === 'string' ? k : String(k));
            if (sa) { code += `--- A excerpt (${k}) ---\n${sa}\n`; got.A += `${sa}\n`; }
            if (sb) { code += `--- B excerpt (${k}) ---\n${sb}\n`; got.B += `${sb}\n`; }
        }
        const d = defs?.get(f.id);
        if (d) {
            for (const side of ['A', 'B']) {
                // defs are stored by real side (A = aRef); show them under the label used in this round
                const shown = swap ? (side === 'A' ? 'B' : 'A') : side;
                if (d[side]) { code += `--- ${shown} definitions you asked for ---\n${d[side]}\n`; got[shown] += `${d[side]}\n`; }
            }
        }
        if (!code) code = '(no excerpt found; judge from the description only)\n';
        if (user.length + head.length + code.length > TOTAL_PROMPT_CHARS) {
            user += `\n### ${f.id}: skipped (prompt size limit). Return verdict "unknown" with explanation noting it was not reviewed.\n`;
            continue;
        }
        user += head + code;
        // Remember what was sent, keyed by the REAL side, for the evidence check
        sent.set(f.id, swap ? { A: got.B, B: got.A } : got);
    }
    return { system, user, sent };
}

/**
 * Pulls the JSON object out of a model reply. Handles code fences, thinking tags, trailing commas
 * and replies cut off by the token limit (keeps every finding that was complete). Exported for testing.
 */
export function parseJsonLoose(text) {
    let t = String(text || '')
        .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '')
        .replace(/```(?:json)?/gi, '');
    const a = t.indexOf('{');
    if (a < 0) throw new Error('AI 응답에서 JSON을 찾지 못했어요.');
    t = t.slice(a);
    const tryParse = (str) => {
        try {
            return JSON.parse(str.replace(/,\s*([}\]])/g, '$1'));
        } catch {
            return undefined;
        }
    };
    const b = t.lastIndexOf('}');
    const whole = b > 0 ? tryParse(t.slice(0, b + 1)) : undefined;
    if (whole) return whole;

    // Repair: remember every point where an object/array closed, then close what is still open
    const cuts = [];
    const stack = [];
    let inStr = false;
    let escNext = false;
    for (let i = 0; i < t.length; i++) {
        const c = t[i];
        if (inStr) {
            if (escNext) escNext = false;
            else if (c === '\\') escNext = true;
            else if (c === '"') inStr = false;
            continue;
        }
        if (c === '"') inStr = true;
        else if (c === '{' || c === '[') stack.push(c === '{' ? '}' : ']');
        else if (c === '}' || c === ']') {
            stack.pop();
            cuts.push({ end: i + 1, closers: stack.slice().reverse().join('') });
            if (!stack.length) break;
        }
    }
    for (let k = cuts.length - 1; k >= 0 && k >= cuts.length - 200; k--) {
        const r = tryParse(t.slice(0, cuts[k].end) + cuts[k].closers);
        if (r && (Array.isArray(r.findings) || r.summary || r.extra)) {
            r.truncated = true;
            return r;
        }
    }
    throw new Error('AI 응답이 중간에 잘렸거나 형식이 달라요. 설정에서 최대 응답 토큰을 늘려 보세요.');
}

/** Accepts "F1", "f1", "1" and object-shaped findings. */
export function normalizeReview(result) {
    let list = result?.findings;
    if (list && !Array.isArray(list) && typeof list === 'object') {
        list = Object.entries(list).map(([id, v]) => ({ id, ...(typeof v === 'object' ? v : { verdict: v }) }));
    }
    const verdictMap = {
        real: 'real', likely: 'likely', unlikely: 'unlikely', false_positive: 'false_positive', falsepositive: 'false_positive',
        'false positive': 'false_positive', 'false-positive': 'false_positive', unknown: 'unknown', uncertain: 'unknown', undecidable: 'unknown',
    };
    const side = v => (/^b$/i.test(String(v ?? '').trim()) ? 'B' : /^a$/i.test(String(v ?? '').trim()) ? 'A' : '');
    return {
        findings: (Array.isArray(list) ? list : []).filter(f => f && typeof f === 'object').map(f => ({
            ...f,
            id: /^\d+$/.test(String(f.id ?? '').trim()) ? `F${String(f.id).trim()}` : String(f.id ?? '').trim().toUpperCase(),
            verdict: verdictMap[String(f.verdict || '').toLowerCase().trim()] || 'unknown',
            evidence: (Array.isArray(f.evidence) ? f.evidence : []).filter(e => e && typeof e.quote === 'string')
                .map(e => ({ side: side(e.side), quote: e.quote })).slice(0, 5),
            need: (Array.isArray(f.need) ? f.need : []).filter(n => n && /^[A-Za-z_$][\w$.]{0,80}$/.test(String(n.symbol || '').trim()))
                .map(n => ({ side: side(n.side), symbol: String(n.symbol).trim().split('.').pop() })).slice(0, 2),
        })),
        extra: Array.isArray(result?.extra) ? result.extra.filter(e => e && typeof e === 'object') : [],
        summary: typeof result?.summary === 'string' ? result.summary : '',
        truncated: !!result?.truncated,
    };
}

const squash = t => String(t || '').replace(/\s+/g, ' ').trim();

/**
 * Checks that the code lines the AI quoted really are in what was sent (RepoAudit-style validation).
 * @param {{side: string, quote: string}[]} evidence sides already mapped to the real A/B
 * @param {{A: string, B: string}} sent
 * @returns {{ status: 'ok'|'partial'|'none'|'missing', ok: {side: string, quote: string}[] }}  Exported for testing.
 */
export function verifyEvidence(evidence, sent) {
    if (!evidence?.length) return { status: 'missing', ok: [] };
    const A = squash(sent?.A);
    const B = squash(sent?.B);
    const ok = [];
    let bad = 0;
    for (const e of evidence) {
        const q = squash(e.quote).replace(/^["'`]|["'`]$/g, '');
        const found = q.length >= 6 && ((e.side !== 'B' && A.includes(q)) || (e.side !== 'A' && B.includes(q)));
        if (found) ok.push({ side: e.side, quote: q });
        else bad++;
    }
    return { status: !ok.length ? 'none' : bad ? 'partial' : 'ok', ok };
}

/** Definition of a function or constant in an extension's files, for the follow-up round. Exported for testing. */
export function findDefinition(ext, symbol) {
    if (!ext?.files || !/^[A-Za-z_$][\w$]*$/.test(symbol)) return '';
    for (const f of ext.files) {
        if (!/\.(m?js|ts)$/i.test(f.path)) continue;
        let body = definitionBody(f.text, symbol);
        let idx = body ? f.text.indexOf(body) : -1;
        if (!body) {
            const m = new RegExp(`(?:const|let|var)\\s+${escRe(symbol)}\\s*=`).exec(f.text);
            if (m) {
                idx = m.index;
                const end = f.text.indexOf(';', idx);
                body = f.text.slice(idx, end < 0 ? idx + 800 : Math.min(end + 1, idx + 800));
            }
        }
        if (!body) continue;
        // Start at the line that holds the definition so the quote matches the source
        const lineStart = f.text.lastIndexOf('\n', idx) + 1;
        const lineNo = f.text.slice(0, idx).split('\n').length;
        const text = f.text.slice(lineStart, idx) + body;
        return `// ${f.path}:${lineNo} (${symbol})\n${text.length > 1500 ? `${text.slice(0, 1500)}\n…(cut)` : text}`;
    }
    return '';
}

/** verdict -> broad class, for comparing two answers */
function verdictClass(v) {
    return v === 'real' || v === 'likely' ? 'pos' : v === 'unlikely' || v === 'false_positive' ? 'neg' : 'unknown';
}

/**
 * One request: builds the prompt, calls the model and normalizes the answer.
 * In a swapped round, "A"/"B" in the answer refer to the swapped labels and are mapped back here.
 */
async function reviewRound(findings, s, opts) {
    const { system, user, sent } = buildReviewPrompt(findings, s.aiPrompt, opts);
    if (aiRun) Object.assign(aiRun, { round: (aiRun.round || 0) + 1, chars: 0, reasoning: 0, fallback: false, roundStart: Date.now() });
    const { content: raw, reasoning } = await callLLM(system, user, s.aiMaxTokens || 8000, s.aiProfileId, s.aiUsePreset,
        { timeoutSec: s.aiTimeoutSec || 300, stream: s.aiStream !== false });
    if (!String(raw || '').trim()) {
        if (String(reasoning || '').trim()) {
            lastRaw += `${lastRaw ? '\n\n----- 다음 요청 -----\n' : ''}[생각(추론)만 옴]\n${reasoning}`;
            throw new Error(`AI가 생각(추론)만 하고 답 본문을 비워 보냈어요. 설정에서 최대 응답 토큰을 늘리거나(지금 ${s.aiMaxTokens || 8000}), 추론이 짧은 모델을 골라 보세요.`);
        }
        throw new Error('AI가 빈 답을 보냈어요. 추론 모델이면 설정에서 최대 응답 토큰을 늘려 보세요.');
    }
    lastRaw += `${lastRaw ? '\n\n----- 다음 요청 -----\n' : ''}${raw}`;
    const result = normalizeReview(parseJsonLoose(raw));
    const flip = x => (x === 'A' ? 'B' : x === 'B' ? 'A' : x);
    for (const r of result.findings) {
        if (opts.swap) {
            r.evidence = r.evidence.map(e => ({ ...e, side: flip(e.side) }));
            r.need = r.need.map(n => ({ ...n, side: flip(n.side) }));
        }
        r.sent = sent.get(r.id) || { A: '', B: '' };
    }
    return result;
}

/**
 * Up to three requests: the review, an optional follow-up with definitions the model asked for,
 * and an optional double check with the order and the A/B labels swapped. Exported for testing
 * (callLLM is replaced there through the `call` argument).
 */
export async function reviewFindings(findings, s, call = reviewRound) {
    const notes = [];
    const first = await call(findings, s, { allowNeed: !!s.aiFollowUp });
    const byId = new Map(first.findings.map(r => [r.id, r]));
    let extra = first.extra;
    let summary = first.summary;
    let truncated = first.truncated;
    let defs = null;

    if (s.aiFollowUp) {
        defs = new Map();
        let asked = 0;
        let found = 0;
        for (const r of first.findings) {
            const f = findings.find(x => x.id === r.id);
            if (!f || !r.need.length) continue;
            const d = { A: '', B: '' };
            for (const n of r.need) {
                if (asked >= 8) break;
                asked++;
                for (const side of n.side ? [n.side] : ['A', 'B']) {
                    const def = findDefinition(side === 'A' ? f.aRef : f.bRef, n.symbol);
                    if (def && !d[side].includes(def)) { d[side] += `${def}\n`; found++; }
                }
            }
            if (d.A || d.B) defs.set(f.id, d);
        }
        if (defs.size) {
            try {
                const second = await call(findings.filter(f => defs.has(f.id)), s, { defs, allowNeed: false });
                for (const r of second.findings) if (defs.has(r.id)) byId.set(r.id, { ...r, followUp: true });
                // the first summary covers every finding; the second one only the re-asked ones
                if (!summary && second.summary) summary = second.summary;
                extra = [...extra, ...second.extra];
                truncated = truncated || second.truncated;
                notes.push(`AI가 요청한 코드 정의 ${found}개를 보내고 ${defs.size}건을 다시 검토했어요.`);
            } catch (err) {
                if (err?.kind === 'cancel') throw err;
                notes.push(`추가 코드로 다시 묻는 요청은 실패했어요(${aiErrorText(err, s)}). 첫 판정을 보여줘요.`);
            }
        } else if (asked) {
            notes.push('AI가 더 보고 싶어 한 코드 정의를 확장 소스에서 찾지 못했어요.');
        }
    }

    if (s.aiDoubleCheck) {
        try {
            const check = await call(findings, s, { swap: true, reverse: true, defs, allowNeed: false });
            let differ = 0;
            for (const r of check.findings) {
                const cur = byId.get(r.id);
                if (!cur) continue;
                cur.second = r.verdict;
                if (verdictClass(r.verdict) !== verdictClass(cur.verdict)) {
                    cur.uncertain = true;
                    differ++;
                }
            }
            notes.push(differ ? `순서를 바꿔 다시 물었더니 ${differ}건은 판정이 달라서 "불확실"로 표시했어요.` : '순서를 바꿔 다시 물어도 판정이 같았어요.');
        } catch (err) {
            if (err?.kind === 'cancel') throw err;
            notes.push(`재확인 요청은 실패했어요(${aiErrorText(err, s)}).`);
        }
    }

    const results = [...byId.values()].map(r => {
        const ev = verifyEvidence(r.evidence, r.sent);
        return { ...r, evidenceStatus: ev.status, evidenceOk: ev.ok };
    });
    return { findings: results, extra, summary, truncated, notes };
}

async function runAiReview(button) {
    // Pressing the button again while it runs cancels the review
    if (aiBusy) {
        if (aiRun?.button === button) aiRun.abort?.();
        return;
    }
    if (!lastReport) return;
    const s = getSettings();
    const { Popup, POPUP_RESULT, saveSettingsDebounced } = SillyTavern.getContext();
    const requests = 1 + (s.aiFollowUp ? 1 : 0) + (s.aiDoubleCheck ? 1 : 0);
    if (!s.aiConsent) {
        const ok = await Popup.show.confirm('AI 검토', `걸린 부분 주변의 확장 코드 조각(요청마다 최대 약 3만 자)이 ${aiTargetLabel()}로 전송되고, 요청 ${requests === 1 ? '1번' : `1~${requests}번`}만큼 비용이 들어요. 계속할까요?`);
        if (ok !== POPUP_RESULT.AFFIRMATIVE) return;
        s.aiConsent = true;
        saveSettingsDebounced();
    }

    const findings = lastReport.findings.filter(f => f.review && f.aRef && f.bRef).slice(0, AI_MAX_FINDINGS);
    const box = button.closest('.ecc-ai-box');
    const out = box?.querySelector('.ecc-ai-out');
    const label = button.querySelector('span');
    const original = label?.textContent;
    aiBusy = true;
    lastRaw = '';
    button.classList.add('ecc-busy');
    const total = requests;
    const started = Date.now();
    aiRun = { button, round: 0, chars: 0, reasoning: 0, fallback: false, abort: null, onProgress: (x) => Object.assign(aiRun, x) };
    const tick = () => {
        if (!label || !aiRun) return;
        const sec = Math.round((Date.now() - started) / 1000);
        const got = aiRun.chars ? ` · 받은 글 ${aiRun.chars}자` : aiRun.reasoning ? ` · AI가 생각하는 중(${aiRun.reasoning}자)` : '';
        const round = total > 1 && aiRun.round > 1 ? ` · 요청 ${aiRun.round}번째` : '';
        label.textContent = `AI가 코드를 읽는 중… ${sec}초${got}${round}${aiRun.fallback ? ' · 일반 방식으로 다시 요청' : ''} (누르면 취소)`;
    };
    tick();
    const ticker = setInterval(tick, 1000);
    if (out) out.innerHTML = `<small class="ecc-ai-wait">답이 올 때까지 기다려요. 아무 응답 없이 ${s.aiTimeoutSec || 300}초가 지나면 멈추고 알려줘요. 휴대폰에서는 끝날 때까지 이 화면을 켜 두세요(다른 앱으로 가면 끊길 수 있어요).</small>`;

    try {
        const result = await reviewFindings(findings, s);
        const scope = button.closest('.ecc-report') || document;

        let real = 0;
        for (const r of result.findings) {
            const v = VERDICT[r.verdict] || VERDICT.unknown;
            const trusted = r.evidenceStatus === 'ok' || r.evidenceStatus === 'partial';
            if ((r.verdict === 'real' || r.verdict === 'likely') && !r.uncertain) real++;
            const item = scope.querySelector(`.ecc-item[data-fid="${CSS.escape(String(r.id))}"]`);
            if (!item) continue;
            // What was seen in the running page outranks the model's reading of code excerpts
            const seen = lastReport.findings.find(x => x.id === r.id)?.rt?.state === 'confirmed';
            const contradicts = seen && (r.verdict === 'false_positive' || r.verdict === 'unlikely');
            item.querySelector('.ecc-ai')?.remove();
            item.classList.remove('ecc-dim');
            const quotes = r.evidenceOk.slice(0, 2).map(e => `<div class="ecc-ai-quote">${e.side ? `${e.side === 'A' ? 'A' : 'B'}: ` : ''}<code>${esc(e.quote.slice(0, 200))}</code></div>`).join('');
            const evLine = r.verdict === 'unknown' ? ''
                : r.evidenceStatus === 'ok' ? quotes
                    : r.evidenceStatus === 'partial' ? `${quotes}<div class="ecc-ai-warn">AI가 인용한 코드 중 일부는 보낸 조각에 없었어요.</div>`
                        : '<div class="ecc-ai-warn"><i class="fa-solid fa-triangle-exclamation"></i> 근거 확인 안 됨: AI가 인용한 코드가 보낸 조각에 없거나 인용이 없어요. 이 판정은 그대로 믿지 마세요.</div>';
            item.insertAdjacentHTML('beforeend', `<div class="ecc-ai"><span class="ecc-badge ${v.cls}"><i class="fa-solid fa-robot"></i> ${v.text}</span>${r.uncertain ? ` <span class="ecc-badge ecc-caution">불확실 (다시 물으면 ${esc(VERDICT[r.second]?.text || r.second)})</span>` : ''}${r.followUp ? ' <span class="ecc-badge">코드 더 보고 판정</span>' : ''}
                <div>${esc(r.explanation)}</div>${r.fix ? `<div class="ecc-ai-fix">해결: ${esc(r.fix)}</div>` : ''}${evLine}${contradicts ? '<div class="ecc-ai-warn"><i class="fa-solid fa-triangle-exclamation"></i> 실행 중 확인에서는 실제로 겹친 게 보였어요. 이 AI 판정보다 실행 중 확인을 믿으세요.</div>' : ''}</div>`);
            // AI "false positive" only dims the item, and only when its quotes check out, a re-ask agreed
            // and the running page did not show the overlap
            if (r.verdict === 'false_positive' && trusted && !r.uncertain && !seen) item.classList.add('ecc-dim');
        }
        const extra = (result.extra || []).map(e => `<div class="ecc-item ecc-caution"><div class="ecc-item-head"><span class="ecc-badge">AI 발견</span><b>${esc(e.title)}</b></div>
            <div class="ecc-pair">${esc(e.extensions)}</div><div>${esc(e.explanation)}</div>${e.fix ? `<div class="ecc-ai-fix">해결: ${esc(e.fix)}</div>` : ''}<div class="ecc-hint">검사기가 찾은 항목이 아니라 AI가 코드 조각을 보고 추측한 내용이에요.</div></div>`).join('');
        if (out) {
            const missing = findings.length - result.findings.length;
            const notes = result.notes.map(n => `<br><small>${esc(n)}</small>`).join('');
            out.innerHTML = `<div class="ecc-ai-summary"><b>AI 결론</b> · 실제 문제 가능성 ${real}건 / 검토 ${findings.length}건<br>${esc(result.summary || '')}${missing > 0 ? `<br><small>${result.truncated ? '답이 중간에 잘려서 ' : ''}${missing}건은 판정을 못 받았어요.${result.truncated ? ' 설정에서 최대 응답 토큰을 늘리면 돼요.' : ''}</small>` : ''}${notes}</div>${extra}`;
        }
        if (label) label.textContent = 'AI 검토 완료 (다시 검토)';
    } catch (err) {
        const cancelled = err?.kind === 'cancel';
        if (cancelled) console.log(LOG, 'AI review cancelled');
        else console.error(LOG, 'AI review failed', err);
        const msg = aiErrorText(err, s);
        if (out) out.innerHTML = `<div class="ecc-ai-summary ${cancelled ? '' : 'ecc-danger'}">${cancelled ? '' : 'AI 검토 실패: '}${esc(msg)}${lastRaw ? `<details><summary>AI가 보낸 답 보기</summary><pre class="ecc-raw">${esc(lastRaw.slice(0, 4000))}</pre></details>` : ''}</div>`;
        if (label) label.textContent = original;
        if (cancelled) toastr.info(msg);
        else toastr.error(msg, 'AI 검토 실패');
    } finally {
        clearInterval(ticker);
        aiRun = null;
        aiBusy = false;
        button.classList.remove('ecc-busy');
    }
}


function fillProfileSelect(select, currentId) {
    const ctx = SillyTavern.getContext();
    let profiles = [];
    try {
        profiles = ctx.ConnectionManagerRequestService?.getSupportedProfiles?.() ?? [];
    } catch {
        profiles = []; // Connection Manager disabled
    }
    select.innerHTML = '<option value="">현재 연결 사용 (프로필 없음)</option>'
        + profiles.map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
    select.value = profiles.some(p => p.id === currentId) ? currentId : '';
}

async function showReport(html) {
    const { Popup, POPUP_TYPE } = SillyTavern.getContext();
    await new Popup(html, POPUP_TYPE.TEXT, '', { wide: true, large: true, allowVerticalScrolling: true, okButton: '닫기' }).show();
}

// ---------------------------------------------------------------- actions

let checking = false;

/**
 * Shows a loading toast only while scanning. The toast has no stop button: SillyTavern's default
 * stop action would cancel the user's text generation, not this scan.
 */
async function withLoader(message, fn) {
    const { loader } = SillyTavern.getContext();
    let handle = null;
    try {
        handle = loader?.show ? loader.show({ message, blocking: false, toastMode: loader.ToastMode?.STATIC ?? 'static' }) : null;
    } catch {
        handle = null;
    }
    try {
        return await fn();
    } finally {
        try {
            await handle?.hide?.();
        } catch { /* already gone */ }
    }
}

async function checkLink(link, { silent = false } = {}) {
    if (checking) {
        toastr.info('이미 검사 중이에요.');
        return '';
    }
    if (!link) {
        toastr.warning('검사할 확장의 GitHub 링크를 넣어 주세요.');
        return '';
    }
    checking = true;
    try {
        const result = await withLoader('확장 코드를 읽는 중…', async () => {
            const [target, installedAll, stVersion] = await Promise.all([loadRemote(link), loadInstalled(true), getStVersion()]);
            const installed = filterInstalled(installedAll);
            const findings = [...checkTargetAlone(target, installedAll, stVersion)];
            // Skip comparing with the same extension already installed (that is an update, not a conflict)
            const repo = normRepo(link);
            for (const e of installed) {
                const same = (repo && normRepo(e.manifest.homePage) === repo)
                    || (repo && e.name.toLowerCase().endsWith(`/${repo.split('/')[1]}`))
                    || (e.manifest.display_name && e.manifest.display_name === target.manifest.display_name);
                if (same) continue;
                findings.push(...compare(target, e));
            }
            const extra = `<div class="ecc-target">대상: <b>${esc(target.label)}</b> ${esc(target.manifest.version || '')}<br><small>${esc(summarizeFp(target.fp))}</small></div>
                <div class="ecc-rt-status"><i class="fa-solid fa-wave-square"></i> 아직 설치 전이라 실행 중 확인은 없어요. 설치한 뒤 "설치된 확장 전체 검사"를 하면 실제로 겹치는지 볼 수 있어요.</div>`;
            const html = renderReport('새 확장 ↔ 설치된 확장 비교', findings, [target, ...installed], extra);
            return { html, text: summaryText(findings) };
        });
        // Close the loading toast first, then show the result
        if (!silent) await showReport(result.html);
        return result.text;
    } catch (err) {
        console.error(LOG, err);
        toastr.error(err.message || String(err), '충돌 검사 실패');
        return `error: ${err.message}`;
    } finally {
        checking = false;
    }
}

async function checkInstalled({ silent = false } = {}) {
    if (checking) {
        toastr.info('이미 검사 중이에요.');
        return '';
    }
    checking = true;
    try {
        const result = await withLoader('설치된 확장을 읽는 중…', async () => {
            const installed = filterInstalled(await loadInstalled(true));
            const findings = [];
            for (let i = 0; i < installed.length; i++) {
                for (let j = i + 1; j < installed.length; j++) {
                    findings.push(...compare(installed[i], installed[j]));
                }
            }
            const merged = mergeFindings(findings);
            const rtNote = runtimeCheck(merged, installed);
            const html = renderReport('설치된 확장끼리 충돌 검사', merged, installed, rtNote);
            return { html, text: summaryText(merged) };
        });
        // Close the loading toast first, then show the result
        if (!silent) await showReport(result.html);
        return result.text;
    } catch (err) {
        console.error(LOG, err);
        toastr.error(err.message || String(err), '충돌 검사 실패');
        return `error: ${err.message}`;
    } finally {
        checking = false;
    }
}

function summaryText(findings) {
    const c = s => findings.filter(f => f.sev === s).length;
    const rt = findings.filter(f => f.rt?.state === 'confirmed').length;
    return `danger=${c('danger')} caution=${c('caution')} info=${c('info')}${rt ? ` runtime_confirmed=${rt}` : ''}`;
}

// ---------------------------------------------------------------- runtime check

/**
 * Adds runtime results to findings and saves what to watch after the next reload.
 * Returns a short status block for the report.
 */
function runtimeCheck(findings, installed, { mergeWatch = false } = {}) {
    const s = getSettings();
    const labels = new Map(installed.map(e => [ownerIdOf(e.name), e.label]));
    if (s.runtimeRecord && rec.installed) {
        try {
            annotateRuntime(findings, o => labels.get(o) || '');
        } catch (err) {
            console.warn(LOG, 'runtime check failed', err);
        }
    }

    // Watch list for the next page load: names the static scan says are shared
    const want = { globals: new Set(), settings: new Set(), patches: new Set(), interceptors: new Set() };
    // A partial check (only updated extensions) adds to the list instead of replacing it
    if (mergeWatch) for (const k of Object.keys(want)) for (const x of s.runtimeWatch[k] || []) want[k].add(x);
    for (const f of findings) {
        const bucket = { global: 'globals', settings: 'settings', patch: 'patches', interceptor: 'interceptors' }[f.kind];
        if (bucket) for (const r of f.raw || []) if (typeof r === 'string') want[bucket].add(r);
    }
    let changed = false;
    for (const k of Object.keys(want)) {
        const next = [...want[k]].sort().slice(0, 60);
        if (JSON.stringify(next) !== JSON.stringify([...(s.runtimeWatch[k] || [])].sort())) {
            s.runtimeWatch[k] = next;
            changed = true;
        }
    }
    if (changed) SillyTavern.getContext().saveSettingsDebounced();
    const prefix = { globals: 'g', settings: 's', patches: 'p', interceptors: 'i' };
    const needsReload = s.runtimeRecord && Object.entries(want).some(([k, v]) => [...v].some(x => !rec.writers.has(`${prefix[k]}:${x}`)));

    let line;
    if (!s.runtimeRecord) {
        line = '실행 중 확인이 꺼져 있어요. 설정에서 켜면 다음 새로고침부터 실제로 겹쳤는지도 보여줘요.';
    } else if (!rec.installed) {
        line = rec.reason === 'off'
            ? '실행 중 확인은 새로고침한 뒤부터 동작해요.'
            : '실행 중 확인을 시작하지 못했어요. 새로고침 후 다시 검사해 보세요.';
    } else {
        const before = rec.loadedBefore.map(f => labels.get(f) || f);
        line = before.length
            ? `실행 중 확인 켜짐. 검사기보다 먼저 로드된 확장 ${before.length}개(${before.slice(0, 5).join(', ')}${before.length > 5 ? ' 등' : ''})는 마지막 상태만 볼 수 있어요.`
            : '실행 중 확인 켜짐. 모든 확장의 등록 순간을 기록했어요.';
    }
    if (needsReload) line += ' 전역 변수·설정 키·몽키패치는 이번 검사로 감시 목록을 만들었어요. 새로고침한 뒤 다시 검사하면 누가 실제로 썼는지까지 확인돼요.';
    return `<div class="ecc-rt-status"><i class="fa-solid fa-wave-square"></i> ${esc(line)}</div>`;
}

// ---------------------------------------------------------------- update check

// ST 1.19.1 has no "extension updated" event: updates (button, auto-update at start) only change files on disk,
// then the page is reloaded. So the checker remembers each extension's version and code hash and compares.
const UPDATE_DELAY_MS = 4000;
const MAX_SIGS = 1500;
let updateBusy = false;
let updateResult = null; // last update report built in this page: { html, text }

/**
 * Short ids for each item of one finding, seen from extension `self` (one id per item, so a finding that
 * only gained an item keeps its old items as old). Exported for testing.
 */
export function findingSigs(f, self) {
    const other = (f.parties || []).filter(p => p !== self).sort().join('+');
    const items = f.items?.length ? f.items : [''];
    return items.map(it => simpleHash(`${f.kind || f.title}|${f.sev}|${other}|${it}`));
}

/** Marks f.isNew and f.newItems from a test that says whether one item id (of party p) is new. */
function markNew(f, isNewSig) {
    const flags = (f.items?.length ? f.items : ['']).map(() => false);
    for (const p of f.parties || []) {
        findingSigs(f, p).forEach((sig, i) => { if (isNewSig(p, sig)) flags[i] = true; });
    }
    f.newItems = (f.items || []).filter((_, i) => flags[i]);
    f.isNew = flags.some(Boolean);
}

/**
 * What changed since the last check. Pure, exported for testing.
 * @param {Record<string, {v: string, h: string}>} known saved records
 * @param {{name: string, version: string, hash: string, skipped?: number}[]} list extensions now (skipped: files that could not be read)
 */
export function diffKnown(known, list) {
    const updated = [];
    const added = [];
    const seen = new Set();
    for (const e of list) {
        seen.add(e.name);
        if (e.skipped) continue; // a failed read must never look like an update
        const k = known?.[e.name];
        if (!k) {
            added.push(e.name);
            continue;
        }
        const from = k.v || '';
        const to = e.version || '';
        if (k.h !== e.hash || from !== to) updated.push({ name: e.name, from, to, codeOnly: from === to });
    }
    const removed = Object.keys(known || {}).filter(n => !seen.has(n));
    return { updated, added, removed };
}

/** Pairwise findings of `targets` against everything in `pool`, each pair once. */
function pairFindings(targets, pool) {
    const out = [];
    const done = new Set();
    for (const t of targets) {
        for (const o of pool) {
            if (t.name === o.name) continue;
            const key = [t.name, o.name].sort().join('\n');
            if (done.has(key)) continue;
            done.add(key);
            out.push(...compare(t, o));
        }
    }
    return out;
}

function versionText(u) {
    if (u.codeOnly) return `${u.to || '버전 없음'} (버전 번호는 같고 코드만 바뀜)`;
    return `${u.from || '?'} → ${u.to || '?'}`;
}

/**
 * Report for updated extensions: each one against every other extension in scope.
 * fresh(f) says whether a finding was not there before the update.
 */
async function buildUpdateReport(items, all, fresh) {
    const scope = filterInstalled(all);
    const byName = new Map(all.map(e => [e.name, e]));
    const targets = items.map(u => byName.get(u.name)).filter(Boolean);
    const pairs = pairFindings(targets, scope);
    for (const f of pairs) markNew(f, fresh);
    const stVersion = await getStVersion();
    const alone = targets.flatMap(t => checkTargetAlone(t, all.filter(e => e.name !== t.name), stVersion)
        .filter(f => f.title !== '이미 설치된 확장과 같은 것')
        .map(f => ({ ...f, parties: [t.name] })));
    const merged = mergeFindings([...pairs, ...alone]);
    const rtNote = runtimeCheck(merged, scope, { mergeWatch: true });
    const list = items.map(u => `<li><b>${esc(byName.get(u.name)?.label || u.label || u.name)}</b> ${esc(versionText(u))}</li>`).join('');
    const newCount = merged.filter(f => f.isNew && f.sev !== 'info').length;
    const head = `<div class="ecc-target">업데이트된 확장<ul>${list}</ul><small>${newCount ? `업데이트 뒤 새로 생긴 위험·주의 ${newCount}건은 "업데이트 후 새로 생김"으로 표시했어요.` : '업데이트 뒤 새로 생긴 위험·주의는 없어요.'} 업데이트된 확장과 다른 확장 사이만 검사했어요.</small></div>`;
    const html = renderReport('업데이트된 확장 충돌 검사', merged, [...targets, ...scope.filter(e => !targets.includes(e))], head + rtNote);
    return { html, findings: merged, newCount, text: `${summaryText(merged)} new=${newCount}` };
}

/**
 * Compares installed extensions with the saved records, checks updated ones, saves the new records.
 * Returns { state: 'first' | 'none' | 'updated', report?, items? }.
 */
async function runUpdateCheck() {
    const s = getSettings();
    const all = await loadInstalled(true);
    const tracked = all.filter(e => e.type !== 'system');
    const known = s.knownExtensions;
    const firstRun = !Object.keys(known).length;
    const { updated, added, removed } = diffKnown(known, tracked.map(e => ({ name: e.name, version: e.manifest.version || '', hash: e.fp.hash, skipped: e.skipped })));
    const scope = filterInstalled(all);
    const inScope = new Set(scope.map(e => e.name));
    const items = firstRun ? [] : updated.filter(u => inScope.has(u.name));

    let report = null;
    if (items.length) {
        const fresh = (p, sig) => {
            const old = known[p]?.s;
            return items.some(u => u.name === p) && Array.isArray(old) && !old.includes(sig);
        };
        report = await buildUpdateReport(items, all, fresh);
        const freshIds = [];
        for (const f of report.findings) {
            if (!f.isNew) continue;
            for (const p of f.parties || []) {
                findingSigs(f, p).forEach(sig => { if (fresh(p, sig)) freshIds.push(`${p}|${sig}`); });
            }
        }
        s.lastUpdate = {
            at: Date.now(),
            items: items.map(u => ({ ...u, label: all.find(e => e.name === u.name)?.label || u.name })),
            fresh: freshIds.slice(0, MAX_SIGS),
            danger: report.findings.filter(f => f.sev === 'danger').length,
            caution: report.findings.filter(f => f.sev === 'caution').length,
            newCount: report.newCount,
            // Without an earlier record nothing can be called "new": the toast then goes by danger alone
            baseline: items.every(u => Array.isArray(known[u.name]?.s)),
        };
        updateResult = report;
    }

    // New records. Finding ids are kept so the next update can tell which findings are new.
    // Any change refreshes every extension's ids, because one update changes the findings of its partners too.
    const changed = firstRun || updated.length || added.length || removed.length
        || scope.some(e => e.type !== 'system' && !e.skipped && !Array.isArray(known[e.name]?.s));
    if (changed) {
        const sigs = new Map();
        const sigScope = scope.filter(e => e.type !== 'system');
        for (const f of pairFindings(sigScope, sigScope)) {
            for (const p of f.parties || []) {
                if (!sigs.has(p)) sigs.set(p, new Set());
                for (const sig of findingSigs(f, p)) sigs.get(p).add(sig);
            }
        }
        for (const e of tracked) {
            if (e.skipped) continue;
            const old = known[e.name];
            const mine = [...(sigs.get(e.name) || [])];
            // Too many to keep: store nothing rather than a cut list (a cut list would make old items look new)
            const s2 = inScope.has(e.name) ? (mine.length > MAX_SIGS ? null : mine) : (old && old.h === e.fp.hash ? old.s ?? null : null);
            known[e.name] = { v: e.manifest.version || '', h: e.fp.hash, s: s2 };
        }
        for (const n of removed) delete known[n];
        SillyTavern.getContext().saveSettingsDebounced();
    }
    updatePanelState(firstRun ? `확장 ${tracked.length}개의 지금 상태를 기억했어요. 다음에 업데이트되면 그 확장을 다시 검사해요.` : '');
    if (firstRun) return { state: 'first' };
    return items.length ? { state: 'updated', report, items } : { state: 'none' };
}

/** Runs after page load. Says nothing unless an update brought a danger/caution item that is new (corner toast, never a popup). */
async function autoUpdateCheck() {
    if (updateBusy || !getSettings().updateCheck) return;
    updateBusy = true;
    try {
        const r = await runUpdateCheck();
        if (r.state !== 'updated') return;
        const s = getSettings();
        const lu = s.lastUpdate;
        const worth = lu.baseline ? lu.newCount > 0 : lu.danger > 0;
        console.log(LOG, 'updated extensions checked', r.items.map(u => u.name), r.report.text);
        if (!s.updateToast || !worth) return;
        const names = lu.items.map(u => u.label).slice(0, 3).join(', ') + (lu.items.length > 3 ? ` 외 ${lu.items.length - 3}개` : '');
        const msg = lu.baseline
            ? `${names} 업데이트 뒤 새로 생긴 충돌 신호 ${lu.newCount}건. 눌러서 보기`
            : `${names} 업데이트됨: 충돌 위험 ${lu.danger}건. 눌러서 보기`;
        toastr.warning(msg, '확장 충돌 검사기', { timeOut: 15000, extendedTimeOut: 5000, onclick: () => openUpdateReport() });
    } catch (err) {
        console.warn(LOG, 'update check failed', err);
    } finally {
        updateBusy = false;
    }
}

/** Shows the last update report; rebuilds it after a reload from the saved names. */
async function openUpdateReport() {
    const s = getSettings();
    if (!updateResult) {
        if (!s.lastUpdate?.items?.length) {
            toastr.info('아직 업데이트된 확장을 검사한 기록이 없어요.');
            return '';
        }
        const fresh = new Set(s.lastUpdate.fresh || []);
        updateResult = await withLoader('업데이트 검사 결과를 다시 만드는 중…', async () => {
            const all = await loadInstalled(true);
            return buildUpdateReport(s.lastUpdate.items, all, (p, sig) => fresh.has(`${p}|${sig}`));
        });
    }
    await showReport(updateResult.html);
    return updateResult.text;
}

/** Button and /extconflict updated: check now (works before a reload too, since files are read from disk). */
async function checkUpdatesNow({ silent = false } = {}) {
    if (checking || updateBusy) {
        toastr.info('이미 검사 중이에요.');
        return '';
    }
    checking = true;
    updateBusy = true;
    let r;
    try {
        r = await withLoader('업데이트된 확장을 찾는 중…', () => runUpdateCheck());
    } catch (err) {
        console.error(LOG, err);
        toastr.error(err.message || String(err), '업데이트 확인 실패');
        return `error: ${err.message}`;
    } finally {
        checking = false;
        updateBusy = false;
    }
    if (r.state === 'first') {
        toastr.info('지금 상태를 기억했어요. 다음에 확장이 업데이트되면 그 확장을 다시 검사해요.');
        return 'baseline saved';
    }
    if (r.state === 'none') {
        toastr.info('지난번 확인 이후 업데이트된 확장이 없어요.');
        return 'no updates';
    }
    if (!silent) await showReport(r.report.html);
    return r.report.text;
}

function updatePanelState(note = '') {
    const el = document.getElementById('ecc_update_state');
    if (!el) return;
    const lu = getSettings().lastUpdate;
    const view = document.getElementById('ecc_update_view');
    if (view) view.style.display = lu?.items?.length ? '' : 'none';
    if (note) {
        el.textContent = note;
        return;
    }
    if (!lu?.items?.length) {
        el.textContent = '';
        return;
    }
    const when = new Date(lu.at).toLocaleString();
    const names = lu.items.map(u => `${u.label} ${versionText(u)}`).join(', ');
    const result = lu.baseline
        ? (lu.newCount ? `새로 생긴 위험·주의 ${lu.newCount}건` : '새로 생긴 위험·주의 없음')
        : `위험 ${lu.danger} · 주의 ${lu.caution}`;
    el.textContent = `마지막 업데이트 검사 (${when}): ${names} → ${result}`;
}

// ---------------------------------------------------------------- settings panel

function createSettingsUI() {
    const s = getSettings();
    const html = `
    <div id="ecc_settings" class="extension_settings">
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>확장 충돌 검사기</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <label for="ecc_url">설치하려는 확장의 GitHub 링크</label>
                <div class="flex-container">
                    <input id="ecc_url" class="text_pole flex1" type="text" placeholder="https://github.com/작성자/확장이름" />
                    <div id="ecc_check_link" class="menu_button menu_button_icon"><i class="fa-solid fa-magnifying-glass"></i><span>링크 검사</span></div>
                </div>
                <div id="ecc_check_installed" class="menu_button menu_button_icon"><i class="fa-solid fa-puzzle-piece"></i><span>설치된 확장 전체 검사</span></div>
                <div class="flex-container">
                    <div id="ecc_update_now" class="menu_button menu_button_icon"><i class="fa-solid fa-arrows-rotate"></i><span>업데이트된 확장 검사</span></div>
                    <div id="ecc_update_view" class="menu_button menu_button_icon" style="display:none"><i class="fa-solid fa-clock-rotate-left"></i><span>마지막 결과 보기</span></div>
                </div>
                <label class="checkbox_label"><input id="ecc_update_check" type="checkbox" /><span>확장이 업데이트되면 그 확장을 자동으로 다시 검사 (페이지를 열 때)</span></label>
                <label class="checkbox_label"><input id="ecc_update_toast" type="checkbox" /><span>업데이트 뒤 새 충돌 신호가 있으면 구석에 작은 알림 띄우기</span></label>
                <small id="ecc_update_state"></small>
                <label class="checkbox_label"><input id="ecc_include_disabled" type="checkbox" /><span>꺼진 확장도 포함</span></label>
                <label class="checkbox_label"><input id="ecc_include_system" type="checkbox" /><span>ST 기본 내장 확장도 포함</span></label>
                <label class="checkbox_label"><input id="ecc_runtime" type="checkbox" /><span>실행 중 확인 (실제로 겹쳤는지 기록해서 함께 보여줌)</span></label>
                <small id="ecc_rt_state"></small>
                <label for="ecc_ai_profile">AI 검토에 쓸 연결</label>
                <select id="ecc_ai_profile" class="text_pole"></select>
                <small>프로필을 고르면 그 프로필의 API·모델·키·프록시로, 아래 프롬프트만 보내요(프리셋·캐릭터·채팅은 안 들어감). 프로필은 ST의 Connection Profiles에서 만들어요.</small>
                <label class="checkbox_label"><input id="ecc_ai_preset" type="checkbox" /><span>프로필에 묶인 프리셋 설정(온도 등)도 적용</span></label>
                <label for="ecc_ai_max">최대 응답 토큰</label>
                <input id="ecc_ai_max" class="text_pole" type="number" min="500" max="16000" step="100" />
                <label for="ecc_ai_timeout">AI 응답 대기 시간(초, 이만큼 아무 응답이 없으면 멈춤)</label>
                <input id="ecc_ai_timeout" class="text_pole" type="number" min="30" max="1800" step="30" />
                <label class="checkbox_label"><input id="ecc_ai_stream" type="checkbox" /><span>답을 조금씩 받기 (중계 서버에서 시간 초과가 덜 나요. 안 되면 자동으로 일반 방식으로 다시 요청)</span></label>
                <label for="ecc_ai_prompt">AI 검토 프롬프트 (비우면 기본값)</label>
                <textarea id="ecc_ai_prompt" class="text_pole" rows="6"></textarea>
                <div class="flex-container">
                    <div id="ecc_ai_prompt_default" class="menu_button menu_button_icon"><i class="fa-solid fa-rotate-left"></i><span>기본 프롬프트 불러오기</span></div>
                </div>
                <small>출력 형식(JSON)과 항목 종류별 판정 기준은 항상 뒤에 자동으로 붙어요. 모델이 읽는 글이라 영어를 권장해요.</small>
                <label class="checkbox_label"><input id="ecc_ai_followup" type="checkbox" /><span>AI가 코드를 더 보고 싶어 하면 한 번 더 보내기 (요청 최대 1번 더)</span></label>
                <label class="checkbox_label"><input id="ecc_ai_double" type="checkbox" /><span>순서를 바꿔 한 번 더 물어 판정 확인 (요청 1번 더)</span></label>
                <small>슬래시 명령: <code>/extconflict</code> (전체 검사), <code>/extconflict 링크</code> (링크 비교), <code>/extconflict updated</code> (업데이트된 확장만)</small>
            </div>
        </div>
    </div>`;
    document.getElementById('extensions_settings2')?.insertAdjacentHTML('beforeend', html);

    const { saveSettingsDebounced } = SillyTavern.getContext();
    const url = document.getElementById('ecc_url');
    url.value = s.lastUrl || '';
    url.addEventListener('change', () => { s.lastUrl = url.value.trim(); saveSettingsDebounced(); });

    for (const [id, key] of [['ecc_include_disabled', 'includeDisabled'], ['ecc_include_system', 'includeSystem'], ['ecc_runtime', 'runtimeRecord'],
        ['ecc_ai_followup', 'aiFollowUp'], ['ecc_ai_double', 'aiDoubleCheck'], ['ecc_update_check', 'updateCheck'], ['ecc_update_toast', 'updateToast'], ['ecc_ai_stream', 'aiStream']]) {
        const el = document.getElementById(id);
        el.checked = !!s[key];
        el.addEventListener('change', () => { s[key] = el.checked; saveSettingsDebounced(); });
    }
    document.getElementById('ecc_check_link').addEventListener('click', () => {
        s.lastUrl = url.value.trim();
        saveSettingsDebounced();
        checkLink(s.lastUrl);
    });
    document.getElementById('ecc_check_installed').addEventListener('click', () => checkInstalled());
    document.getElementById('ecc_update_now').addEventListener('click', () => checkUpdatesNow());
    document.getElementById('ecc_update_view').addEventListener('click', () => openUpdateReport());
    updatePanelState();
    const rtState = () => {
        const el = document.getElementById('ecc_rt_state');
        if (!el) return;
        el.textContent = s.runtimeRecord === rec.installed
            ? (rec.installed ? '지금 기록 중이에요.' : '')
            : '바꾼 설정은 새로고침한 뒤부터 적용돼요.';
    };
    rtState();
    document.getElementById('ecc_runtime').addEventListener('change', rtState);

    const sel = document.getElementById('ecc_ai_profile');
    fillProfileSelect(sel, s.aiProfileId);
    sel.addEventListener('focus', () => fillProfileSelect(sel, s.aiProfileId));
    sel.addEventListener('change', () => { s.aiProfileId = sel.value; saveSettingsDebounced(); });

    const preset = document.getElementById('ecc_ai_preset');
    preset.checked = !!s.aiUsePreset;
    preset.addEventListener('change', () => { s.aiUsePreset = preset.checked; saveSettingsDebounced(); });
    const max = document.getElementById('ecc_ai_max');
    max.value = s.aiMaxTokens;
    max.addEventListener('change', () => {
        s.aiMaxTokens = Math.min(16000, Math.max(500, parseInt(max.value) || 8000));
        max.value = s.aiMaxTokens;
        saveSettingsDebounced();
    });
    const timeout = document.getElementById('ecc_ai_timeout');
    timeout.value = s.aiTimeoutSec;
    timeout.addEventListener('change', () => {
        s.aiTimeoutSec = Math.min(1800, Math.max(30, parseInt(timeout.value) || 300));
        timeout.value = s.aiTimeoutSec;
        saveSettingsDebounced();
    });
    const prompt = document.getElementById('ecc_ai_prompt');
    prompt.value = s.aiPrompt;
    prompt.placeholder = DEFAULT_REVIEW_PROMPT;
    prompt.addEventListener('input', () => { s.aiPrompt = prompt.value; saveSettingsDebounced(); });
    document.getElementById('ecc_ai_prompt_default').addEventListener('click', () => {
        prompt.value = DEFAULT_REVIEW_PROMPT;
        s.aiPrompt = '';
        saveSettingsDebounced();
    });
}

function registerCommand() {
    const { SlashCommandParser, SlashCommand, SlashCommandArgument, ARGUMENT_TYPE } = SillyTavern.getContext();
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'extconflict',
        callback: async (_named, unnamed) => {
            const link = String(unnamed ?? '').trim();
            if (/^updated?$/i.test(link)) return await checkUpdatesNow();
            return link ? await checkLink(link) : await checkInstalled();
        },
        returns: 'danger/caution/info counts',
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'GitHub link of the extension to compare (empty = check installed extensions against each other, "updated" = only extensions updated since the last check)',
                typeList: [ARGUMENT_TYPE.STRING],
                isRequired: false,
            }),
        ],
        helpString: '<div>확장 충돌 검사. <code>/extconflict</code> 설치된 확장끼리, <code>/extconflict https://github.com/…</code> 새 확장과 비교, <code>/extconflict updated</code> 업데이트된 확장만 다시 검사.</div>',
    }));
}

// ---------------------------------------------------------------- manifest hooks

/**
 * "clean" hook (SillyTavern 1.19+): called when the user picks "Clean extension data" or deletes the
 * extension with cleanup. Removes this extension's saved settings; ST saves and reloads afterwards.
 */
export function onClean() {
    const { extensionSettings } = SillyTavern.getContext();
    delete extensionSettings[MODULE];
}

// ---------------------------------------------------------------- init

/** True when ST imported this module only to call a hook (e.g. "clean") while the extension is turned off. */
function loadedWhileDisabled() {
    const disabled = SillyTavern.getContext().extensionSettings?.disabledExtensions || [];
    return !!SELF_FOLDER && disabled.includes(SELF_FOLDER);
}

// Runtime recorder: installed now, while this module is evaluated, so it is in place before extensions that
// load after this one (manifest loading_order -10). Settings are already loaded at this point.
if (globalThis.SillyTavern?.getContext && !loadedWhileDisabled()) {
    try {
        const saved = SillyTavern.getContext().extensionSettings?.[MODULE];
        if (saved?.runtimeRecord === false) rec.reason = 'off';
        else installRecorder({ watch: saved?.runtimeWatch, selfFolder: SELF_FOLDER });
    } catch (err) {
        rec.reason = String(err?.message || err);
        console.warn(LOG, 'runtime recorder failed', err);
    }
}

if (globalThis.SillyTavern?.getContext) {
    const { eventSource, event_types } = SillyTavern.getContext();
    eventSource.on(event_types.APP_READY, () => {
        if (loadedWhileDisabled()) return;
        try {
            getSettings();
            createSettingsUI();
            registerCommand();
            // The AI button lives inside report popups: one delegated handler
            document.addEventListener('click', (e) => {
                const btn = e.target instanceof Element ? e.target.closest('.ecc-ai-btn') : null;
                if (btn) runAiReview(btn);
            });
            for (const ev of [event_types.CONNECTION_PROFILE_CREATED, event_types.CONNECTION_PROFILE_DELETED, event_types.CONNECTION_PROFILE_UPDATED]) {
                if (ev) eventSource.on(ev, () => {
                    const sel = document.getElementById('ecc_ai_profile');
                    if (sel) fillProfileSelect(sel, getSettings().aiProfileId);
                });
            }
            // Update check: after the page settles, in the background
            setTimeout(() => autoUpdateCheck(), UPDATE_DELAY_MS);
            console.log(LOG, 'ready', SELF_FOLDER, rec.installed ? `(runtime recorder on, loaded before: ${rec.loadedBefore.length})` : `(runtime recorder off: ${rec.reason})`);
        } catch (err) {
            console.error(LOG, 'init failed', err);
        }
    });
}
