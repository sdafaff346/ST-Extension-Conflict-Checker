// Extension Conflict Checker: runtime recorder (since 1.5.0)
//
// The static scanner only finds *candidates*. This module watches the live page so the report can say
// whether a candidate really happened: who registered a command/macro/tool last, who wrote a global or a
// settings key, which listeners actually changed a message, which elements and CSS rules exist right now.
//
// It is installed by index.js while this module graph is evaluated, before any extension that loads later
// (manifest loading_order is -10). Everything here must stay synchronous: no top-level await, or the next
// extension could start before the hooks are in place.
//
// Known limits (see README): extensions that load before the checker are only seen in their final state;
// a script that redefines a watched property with Object.defineProperty silently removes the watch;
// key combinations cannot be read at runtime; code run through another extension (e.g. a script runner)
// is attributed to that extension.

const RT_PATH = (() => {
    try {
        return new URL(import.meta.url).pathname;
    } catch {
        return '';
    }
})();

const MAX_LOG = 4000;
const MAX_EFFECTS = 400;

function dec(s) {
    try {
        return decodeURIComponent(s);
    } catch {
        return s;
    }
}

/** Owner of the code that is running now: "<folder>" for third-party, "core:<name>" for built-in extensions, "core" otherwise. */
export function ownerFromStack(stackText) {
    let s = stackText;
    if (s === undefined) {
        const lim = Error.stackTraceLimit;
        try { Error.stackTraceLimit = 60; } catch { /* not supported */ }
        s = String(new Error().stack || '');
        try { Error.stackTraceLimit = lim; } catch { /* not supported */ }
    }
    for (const line of String(s).split('\n')) {
        if (RT_PATH && line.includes(RT_PATH)) continue; // our own wrappers
        let m = line.match(/\/scripts\/extensions\/third-party\/([^/:?#\s)]+)\//);
        if (m) return dec(m[1]);
        m = line.match(/\/scripts\/extensions\/([^/:?#\s)]+)\//);
        if (m && m[1] !== 'third-party') return `core:${dec(m[1])}`;
    }
    return 'core';
}

/** "third-party/Folder" (discover name) -> owner id used by the recorder. */
export function ownerIdOf(extName) {
    const n = String(extName || '');
    if (n.startsWith('third-party/')) return n.slice('third-party/'.length);
    return n ? `core:${n}` : '';
}

export const rec = {
    installed: false,
    reason: 'not started',
    selfFolder: '',
    loadedBefore: [], // third-party folders whose script was already on the page when the recorder started
    log: [], // { kind, name, owner }
    writers: new Map(), // watch label -> [owner, ...]
    watchGetters: new Map(), // watch label -> [obj, key, getter]
    listenerOwner: new WeakMap(), // listener (or our wrapper) -> owner
    effects: new Map(), // event value -> [{ owner, target }]
    calls: new Map(), // event value -> number of tracked listener calls
    keyOwners: new Map(), // owner -> Set(event types)
    errors: [],
};

function log(kind, name, owner) {
    if (rec.log.length < MAX_LOG) rec.log.push({ kind, name: String(name), owner });
}

function note(err) {
    if (rec.errors.length < 20) rec.errors.push(String(err?.message || err));
}

// Events whose listeners usually rewrite something; listeners on them are wrapped to see what changed
const TRACKED = {
    message_received: 'mes', message_sent: 'mes', character_message_rendered: 'mes', user_message_rendered: 'mes',
    message_edited: 'mes', message_updated: 'mes', message_swiped: 'mes',
    chat_completion_prompt_ready: 'promptChat', generate_after_combine_prompts: 'promptText',
};

function hashStr(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return `${text.length}:${(h >>> 0).toString(16)}`;
}

function snapshot(kind, args, state) {
    if (kind === 'mes') {
        const id = Number(args[0]);
        if (!Number.isInteger(id) || id < 0) return undefined;
        if (!state.chat) state.chat = globalThis.SillyTavern?.getContext?.()?.chat;
        const msg = state.chat?.[id];
        return msg ? `${msg.mes ?? ''}\u0000${msg.extra?.display_text ?? ''}` : undefined;
    }
    const data = args[0];
    if (!data || typeof data !== 'object' || data.dryRun) return undefined;
    if (kind === 'promptChat' && Array.isArray(data.chat)) {
        return hashStr(data.chat.map(m => `${m?.role}\u0001${typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? '')}`).join('\u0002'));
    }
    if (kind === 'promptText' && typeof data.prompt === 'string') return hashStr(data.prompt);
    return undefined;
}

function addEffect(event, owner, target) {
    if (!rec.effects.has(event)) rec.effects.set(event, []);
    const list = rec.effects.get(event);
    if (list.length < MAX_EFFECTS) list.push({ owner, target });
}

/** Finds a property descriptor on obj or its prototype chain. */
function findDescriptor(obj, key) {
    let o = obj;
    while (o) {
        const d = Object.getOwnPropertyDescriptor(o, key);
        if (d) return { d, own: o === obj };
        o = Object.getPrototypeOf(o);
    }
    return { d: undefined, own: false };
}

/**
 * Replaces obj[key] with an accessor that records who writes it. Accessors inherited from a prototype
 * (document.title, document.onkeydown) keep working: reads and writes are forwarded to them.
 */
function watchProperty(obj, key, label) {
    if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return false;
    if (rec.watchGetters.has(label)) return true;
    const { d, own } = findDescriptor(obj, key);
    if (own && d && d.configurable === false) return false;
    const accessor = !!(d && (d.get || d.set));
    let value = d && !accessor ? d.value : undefined;
    const writers = [];
    rec.writers.set(label, writers);
    const get = function () {
        return accessor ? (d.get ? d.get.call(this) : undefined) : value;
    };
    const set = function (v) {
        try {
            const owner = ownerFromStack();
            writers.push(owner);
            log('write', label, owner);
        } catch (err) { note(err); }
        if (accessor) {
            if (d.set) d.set.call(this, v);
        } else {
            value = v;
        }
    };
    try {
        Object.defineProperty(obj, key, { configurable: true, enumerable: d ? d.enumerable : true, get, set });
    } catch (err) {
        note(err);
        rec.writers.delete(label);
        return false;
    }
    rec.watchGetters.set(label, [obj, key, get]);
    return true;
}

/** True while our accessor is still in place (a later Object.defineProperty removes it silently). */
export function watchIntact(label) {
    const w = rec.watchGetters.get(label);
    if (!w) return false;
    try {
        return Object.getOwnPropertyDescriptor(w[0], w[1])?.get === w[2];
    } catch {
        return false;
    }
}

/** "window.fetch", "XMLHttpRequest.prototype.open", "$.fn.x", "document.title" ... -> [object, key] */
export function patchTarget(label, ctx) {
    const m = String(label).match(/^(.*)\.([^.]+)$/);
    if (!m) return null;
    const [, base, key] = m;
    const g = globalThis;
    let obj = null;
    if (base === 'window') obj = g;
    else if (base === '$.fn' || base === 'jQuery.fn') obj = g.jQuery?.fn;
    else if (base === 'eventSource') obj = ctx?.eventSource;
    else if (base === 'Popup') obj = ctx?.Popup;
    else if (base === 'document') obj = g.document;
    else if (/^[A-Za-z]+\.prototype$/.test(base)) obj = g[base.split('.')[0]]?.prototype;
    else if (/^(toastr|console|history|SillyTavern)$/.test(base)) obj = g[base];
    return obj ? [obj, key] : null;
}

function fixMacroSource(def, owner, stack) {
    const src = def?.source;
    if (!src || typeof src !== 'object') return;
    if (owner === 'core') {
        // Same rule as ST's detectMacroSource for core code: the first script outside the registry
        let name = 'unknown';
        for (const line of String(stack).split('\n')) {
            if ((RT_PATH && line.includes(RT_PATH)) || /MacroRegistry\.js|macro-system\.js/.test(line) || !/\.js/.test(line)) continue;
            const mm = line.match(/\/((?:scripts\/)?(?:macros\/)?[^/]+\.js)/);
            if (mm) { name = mm[1]; break; }
        }
        Object.assign(src, { name, isExtension: false, isThirdParty: false });
    } else if (owner.startsWith('core:')) {
        Object.assign(src, { name: owner.slice(5), isExtension: true, isThirdParty: false });
    } else {
        // ST keeps the folder as it appears in the URL; alias entries share this same object
        Object.assign(src, { name: encodeURIComponent(owner).replace(/%2F/g, '/'), isExtension: true, isThirdParty: true });
    }
}

/**
 * Installs the hooks. Called once from index.js while the module graph is evaluated.
 * @param {{ watch?: { globals?: string[], settings?: string[], patches?: string[], interceptors?: string[] }, selfFolder?: string }} opts
 */
export function installRecorder(opts = {}) {
    if (rec.installed) return rec;
    const ctx = globalThis.SillyTavern?.getContext?.();
    if (!ctx) {
        rec.reason = 'no SillyTavern context';
        return rec;
    }
    rec.selfFolder = String(opts.selfFolder || '').replace(/^third-party\//, '');

    // Which third-party extensions were already loaded (their top-level code already ran)
    try {
        const seen = new Set();
        for (const s of document.querySelectorAll('script[src*="/scripts/extensions/third-party/"]')) {
            const m = (s.getAttribute('src') || '').match(/\/scripts\/extensions\/third-party\/([^/]+)\//);
            const folder = m ? dec(m[1]) : '';
            if (folder && folder !== rec.selfFolder) seen.add(folder);
        }
        rec.loadedBefore = [...seen];
    } catch (err) { note(err); }

    // 1. Slash commands: Proxy on the registry object, so no wrapper frame confuses ST's own source detection
    try {
        const P = ctx.SlashCommandParser;
        if (P && P.commands && typeof P.commands === 'object' && !rec.cmdProxy) {
            const target = P.commands;
            rec.cmdProxy = new Proxy(target, {
                set(t, key, value) {
                    try {
                        if (typeof key === 'string') log('command', key.toLowerCase(), ownerFromStack());
                    } catch (err) { note(err); }
                    t[key] = value;
                    return true;
                },
            });
            P.commands = rec.cmdProxy;
        }
    } catch (err) { note(err); }

    // 2. Macros (1.19 engine). Both the registry method and the pre-bound macros.register shorthand.
    // ST reads the macro's source from the stack and would now see this file first, so the real owner is put back.
    try {
        const reg = ctx.macros?.registry;
        if (reg && typeof reg.registerMacro === 'function') {
            const orig = reg.registerMacro;
            reg.registerMacro = function eccRegisterMacro(name, options) {
                let owner = 'core';
                let stack = '';
                try {
                    const lim = Error.stackTraceLimit;
                    try { Error.stackTraceLimit = 60; } catch { /* */ }
                    stack = String(new Error().stack || '');
                    try { Error.stackTraceLimit = lim; } catch { /* */ }
                    owner = ownerFromStack(stack);
                } catch (err) { note(err); }
                const def = orig.apply(this, arguments);
                try {
                    if (def) {
                        fixMacroSource(def, owner, stack);
                        log('macro', String(name).trim().toLowerCase(), owner);
                        for (const a of def.aliases || []) if (a?.alias) log('macro', String(a.alias).toLowerCase(), owner);
                    }
                } catch (err) { note(err); }
                return def;
            };
            if (typeof ctx.macros.register === 'function') {
                ctx.macros.register = function eccRegister(name, options) {
                    return reg.registerMacro(name, options);
                };
            }
        }
    } catch (err) { note(err); }

    // 3. Function tools: ST keeps no owner, so wrap the static method (getContext() binds it on every call)
    try {
        const TM = ctx.ToolManager;
        if (TM && typeof TM.registerFunctionTool === 'function') {
            const orig = TM.registerFunctionTool;
            TM.registerFunctionTool = function eccRegisterTool(def) {
                try {
                    const name = def && typeof def === 'object' ? def.name : def;
                    log('tool', String(name), ownerFromStack());
                } catch (err) { note(err); }
                return orig.apply(this, arguments);
            };
        }
    } catch (err) { note(err); }

    // 4. Events: who subscribed, in which order, and which listener changed a message or the prompt
    try {
        const es = ctx.eventSource;
        if (es && typeof es.on === 'function') {
            const wrappers = new WeakMap(); // original -> { event: wrapper }
            const wrapFor = (event, fn, owner) => {
                const kind = TRACKED[event];
                if (!kind || typeof fn !== 'function') return fn;
                let byEvent = wrappers.get(fn);
                if (byEvent?.[event]) return byEvent[event];
                const w = function (...args) {
                    const state = {};
                    let before;
                    try {
                        before = snapshot(kind, args, state);
                        if (before !== undefined) rec.calls.set(event, (rec.calls.get(event) || 0) + 1);
                    } catch (err) { note(err); }
                    const after = () => {
                        try {
                            if (before === undefined) return;
                            const now = snapshot(kind, args, state);
                            if (now !== before) addEffect(event, owner, kind);
                        } catch (err) { note(err); }
                    };
                    const r = fn.apply(this, args);
                    if (r && typeof r.then === 'function') return r.then(v => { after(); return v; }, e => { after(); throw e; });
                    after();
                    return r;
                };
                rec.listenerOwner.set(w, owner);
                if (!byEvent) {
                    byEvent = {};
                    wrappers.set(fn, byEvent);
                }
                byEvent[event] = w;
                return w;
            };
            for (const k of ['on', 'makeFirst', 'makeLast']) {
                const orig = es[k];
                if (typeof orig !== 'function') continue;
                es[k] = function (event, listener) {
                    let l = listener;
                    try {
                        const owner = ownerFromStack();
                        if (typeof listener === 'function' && !rec.listenerOwner.has(listener)) rec.listenerOwner.set(listener, owner);
                        l = wrapFor(event, listener, rec.listenerOwner.get(listener) ?? owner);
                        log(k === 'on' ? 'event' : k, String(event), owner);
                    } catch (err) {
                        note(err);
                        l = listener;
                    }
                    return orig.call(this, event, l);
                };
            }
            const origRemove = es.removeListener;
            if (typeof origRemove === 'function') {
                es.removeListener = function (event, listener) {
                    const w = typeof listener === 'function' ? wrappers.get(listener)?.[event] : undefined;
                    return origRemove.call(this, event, w || listener);
                };
            }
            rec.eventSource = es;
        }
    } catch (err) { note(err); }

    // 5. Watched names from the last static check: globals, settings keys, monkey patches, interceptors
    try {
        const w = opts.watch || {};
        for (const g of w.globals || []) if (/^[A-Za-z_$][\w$]*$/.test(g)) watchProperty(globalThis, g, `g:${g}`);
        for (const i of w.interceptors || []) if (/^[A-Za-z_$][\w$]*$/.test(i)) watchProperty(globalThis, i, `i:${i}`);
        if (ctx.extensionSettings) for (const s of w.settings || []) if (s && typeof s === 'string') watchProperty(ctx.extensionSettings, s, `s:${s}`);
        for (const p of w.patches || []) {
            const t = patchTarget(p, ctx);
            if (t) watchProperty(t[0], t[1], `p:${p}`);
        }
    } catch (err) { note(err); }

    // 6. Keyboard listeners (native and jQuery; jQuery attaches one native listener per element and type)
    try {
        const KEY = /\bkey(?:down|up|press)\b/;
        const addKey = (type) => {
            const owner = ownerFromStack();
            if (!rec.keyOwners.has(owner)) rec.keyOwners.set(owner, new Set());
            rec.keyOwners.get(owner).add(String(type));
        };
        const ET = globalThis.EventTarget?.prototype;
        if (ET && typeof ET.addEventListener === 'function') {
            const origAdd = ET.addEventListener;
            ET.addEventListener = function (type, fn, options) {
                if (typeof type === 'string' && KEY.test(type)) {
                    try { addKey(type); } catch (err) { note(err); }
                }
                return origAdd.apply(this, arguments);
            };
        }
        const $ = globalThis.jQuery;
        if ($?.event && typeof $.event.add === 'function') {
            const origJ = $.event.add;
            $.event.add = function (elem, types) {
                if (typeof types === 'string' && KEY.test(types)) {
                    try { addKey(types); } catch (err) { note(err); }
                }
                return origJ.apply(this, arguments);
            };
        }
    } catch (err) { note(err); }

    rec.installed = true;
    rec.reason = '';
    return rec;
}

// ---------------------------------------------------------------- reading the live page at check time

/** Third-party extension folders in the order their scripts were added (= load order). */
export function scriptOrder() {
    const out = [];
    try {
        for (const s of document.querySelectorAll('script[src*="/scripts/extensions/"]')) {
            const src = s.getAttribute('src') || '';
            let m = src.match(/\/scripts\/extensions\/third-party\/([^/]+)\//);
            if (m) out.push(dec(m[1]));
            else if ((m = src.match(/\/scripts\/extensions\/([^/]+)\//))) out.push(`core:${dec(m[1])}`);
        }
    } catch { /* no DOM */ }
    return out;
}

function commandOwner(ctx, name) {
    const cmds = ctx.SlashCommandParser?.commands;
    if (!cmds) return undefined;
    const key = Object.hasOwn(cmds, name) ? name : Object.keys(cmds).find(k => k.toLowerCase() === name);
    const c = key ? cmds[key] : null;
    if (!c) return null;
    if (c.isThirdParty) return dec(String(c.source || ''));
    if (c.isExtension) return `core:${c.source}`;
    return 'core';
}

function macroOwner(ctx, name) {
    const reg = ctx.macros?.registry;
    if (!reg?.getMacro) return undefined;
    const d = reg.getMacro(name);
    if (!d) return null;
    const s = d.source || {};
    if (s.isThirdParty) return dec(String(s.name || ''));
    if (s.isExtension) return `core:${s.name}`;
    return 'core';
}

function strip(sel) {
    return sel.replace(/::?(?:before|after|placeholder|selection|first-letter|first-line|marker|backdrop|-webkit-[\w-]+|-moz-[\w-]+)\b/g, '')
        .replace(/:(?:hover|focus|focus-within|focus-visible|active|visited)\b/g, '');
}

export function normSel(sel) {
    return String(sel).replace(/\s*([>+~,])\s*/g, '$1').replace(/\s+/g, ' ').trim();
}

/** !important rules of each extension stylesheet on the page: owner -> [{ sel, prop, value }] */
function liveImportantRules() {
    const out = new Map();
    const walk = (rules, owner) => {
        for (const r of rules) {
            if (r.cssRules && !r.style) {
                try { walk(r.cssRules, owner); } catch { /* */ }
                continue;
            }
            if (!r.style || !r.selectorText) continue;
            for (let i = 0; i < r.style.length; i++) {
                const prop = r.style[i];
                if (r.style.getPropertyPriority(prop) !== 'important') continue;
                for (const sel of r.selectorText.split(',')) {
                    if (!out.has(owner)) out.set(owner, []);
                    out.get(owner).push({ sel: normSel(sel), prop, value: r.style.getPropertyValue(prop) });
                }
            }
        }
    };
    try {
        for (const el of document.querySelectorAll('link[rel="stylesheet"][href*="/scripts/extensions/"], style[id]')) {
            let owner = '';
            const href = el.getAttribute('href') || '';
            let m = href.match(/\/scripts\/extensions\/third-party\/([^/]+)\//);
            if (m) owner = dec(m[1]);
            else if ((m = href.match(/\/scripts\/extensions\/([^/]+)\//))) owner = `core:${dec(m[1])}`;
            if (!owner) continue;
            try { walk(el.sheet?.cssRules || [], owner); } catch { /* cross-origin @import */ }
        }
    } catch { /* no DOM */ }
    return out;
}

function computedOf(prop, value) {
    const probe = document.createElement('div');
    probe.style.setProperty(prop, value);
    probe.style.display = probe.style.display || 'none';
    document.body.appendChild(probe);
    const v = getComputedStyle(probe).getPropertyValue(prop);
    probe.remove();
    return v;
}

const RANK = { confirmed: 4, partial: 3, unknown: 2, notseen: 1 };

function pick(states) {
    return states.sort((a, b) => RANK[b] - RANK[a])[0] || 'unknown';
}

/**
 * Adds f.rt = { state, text } to findings from the installed-extensions check.
 * state: confirmed (really overlapped) | partial (one side seen) | notseen (not overlapping now) | unknown
 * @param {object[]} findings each with kind, raw, parties (discover names)
 * @param {(ownerId: string) => string} labelOf
 */
export function annotateRuntime(findings, labelOf, ctxIn) {
    const ctx = ctxIn || globalThis.SillyTavern?.getContext?.();
    if (!ctx) return;
    const order = scriptOrder();
    const L = o => labelOf(o) || o;
    const before = new Set(rec.loadedBefore);
    const cssLive = findings.some(f => f.kind === 'css') ? liveImportantRules() : null;

    const caveat = (parties) => {
        const missed = parties.filter(p => before.has(p));
        if (!rec.installed) return ' 실행 중 기록이 꺼져 있어 등록 순간은 못 봤어요.';
        return missed.length ? ` ${missed.map(L).join(', ')} 쪽은 검사기보다 먼저 로드돼서 등록 순간은 기록 못 했어요.` : '';
    };
    const seq = (kind, name, parties) => {
        const out = [];
        for (const e of rec.log) {
            if (e.kind === kind && e.name === name && parties.includes(e.owner) && out[out.length - 1] !== e.owner) out.push(e.owner);
        }
        return out;
    };
    const loadHint = (parties) => {
        const pos = parties.map(p => [p, order.indexOf(p)]).filter(x => x[1] >= 0).sort((a, b) => a[1] - b[1]);
        return pos.length >= 2 ? ` 로드 순서는 ${pos.map(x => L(x[0])).join(' → ')}예요.` : '';
    };

    for (const f of findings) {
        const parties = (f.parties || []).map(ownerIdOf).filter(Boolean);
        if (!f.kind || parties.length < 2) continue;
        const states = [];
        const lines = [];
        try {
            if (f.kind === 'command' || f.kind === 'macro' || f.kind === 'tool') {
                const logKind = f.kind;
                for (const name of (f.raw || []).slice(0, 4)) {
                    const shown = f.kind === 'command' ? `/${name}` : f.kind === 'macro' ? `{{${name}}}` : name;
                    let final;
                    if (f.kind === 'command') final = commandOwner(ctx, name);
                    else if (f.kind === 'macro') final = macroOwner(ctx, name);
                    else {
                        // ToolDefinition keeps its name private; read it the way ST builds the request
                        const exists = ctx.ToolManager?.tools?.some?.(t => {
                            try { return (t.toFunctionOpenAI?.()?.function?.name ?? t.name) === name; } catch { return false; }
                        });
                        const all = rec.log.filter(e => e.kind === 'tool' && e.name === name);
                        final = exists ? (all.length ? all[all.length - 1].owner : undefined) : null;
                    }
                    const s = seq(logKind, name, parties);
                    if (s.length >= 2) {
                        states.push('confirmed');
                        lines.push(`${shown}: ${s.map(L).join(' → ')} 순서로 등록해서 지금은 ${L(final ?? s[s.length - 1])} 것이 남아 있어요.`);
                    } else if (final === null) {
                        states.push('notseen');
                        lines.push(`${shown}: 지금은 등록돼 있지 않아요.`);
                    } else if (final === undefined) {
                        states.push('unknown');
                        lines.push(`${shown}: 실행 중 상태를 읽지 못했어요.${caveat(parties)}`);
                    } else if (parties.includes(final)) {
                        const others = parties.filter(p => p !== final);
                        const unseen = others.filter(p => before.has(p) || !rec.installed);
                        if (unseen.length) {
                            states.push('partial');
                            lines.push(`${shown}: 지금은 ${L(final)} 것이 남아 있어요.${caveat(parties)}${loadHint(parties)}`);
                        } else {
                            states.push('notseen');
                            lines.push(`${shown}: 실행 중엔 ${L(final)}만 등록했어요. 지금은 안 부딪혀요(다른 쪽은 조건에 따라 등록할 수 있어요).`);
                        }
                    } else {
                        states.push('partial');
                        lines.push(`${shown}: 지금은 다른 곳(${L(final)}) 것이 남아 있어요.`);
                    }
                }
            } else if (['global', 'settings', 'patch', 'interceptor'].includes(f.kind)) {
                const prefix = { global: 'g', settings: 's', patch: 'p', interceptor: 'i' }[f.kind];
                for (const name of (f.raw || []).slice(0, 4)) {
                    const label = `${prefix}:${name}`;
                    const writers = rec.writers.get(label);
                    if (!writers) {
                        states.push('unknown');
                        lines.push(`${name}: 다음에 새로고침한 뒤 다시 검사하면 실제로 누가 썼는지 확인돼요.`);
                        continue;
                    }
                    const broken = watchIntact(label) ? '' : ' (중간에 누가 다시 정의해서 추적이 끊겼어요)';
                    const s = [];
                    for (const w of writers) if (parties.includes(w) && s[s.length - 1] !== w) s.push(w);
                    if (s.length >= 2) {
                        states.push('confirmed');
                        lines.push(`${name}: ${s.map(L).join(' → ')} 순서로 썼어요. 지금은 ${L(s[s.length - 1])} 값이 남아 있어요.${broken}`);
                    } else if (s.length === 1) {
                        const unseen = parties.filter(p => p !== s[0] && before.has(p));
                        states.push(unseen.length ? 'partial' : 'notseen');
                        lines.push(`${name}: 실행 중엔 ${L(s[0])}만 썼어요.${unseen.length ? caveat(parties) : ''}${broken}`);
                    } else {
                        states.push(parties.some(p => before.has(p)) ? 'unknown' : 'notseen');
                        lines.push(`${name}: 실행 중엔 아직 아무도 쓰지 않았어요.${caveat(parties)}${broken}`);
                    }
                }
            } else if (f.kind === 'domId') {
                for (const id of (f.raw || []).slice(0, 4)) {
                    const n = document.querySelectorAll(`[id="${String(id).replace(/["\\]/g, '\\$&')}"]`).length;
                    if (n >= 2) {
                        states.push('confirmed');
                        lines.push(`#${id}: 지금 화면에 같은 id가 실제로 ${n}개 있어요.`);
                    } else {
                        states.push('notseen');
                        lines.push(`#${id}: 지금 화면엔 ${n}개예요(다른 쪽은 아직 안 만들었거나 다른 창에서 만들 수 있어요).`);
                    }
                }
            } else if (f.kind === 'css') {
                for (const { sel, props } of (f.raw || []).slice(0, 4)) {
                    const ns = normSel(sel);
                    let els = [];
                    try { els = [...document.querySelectorAll(strip(sel) || sel)]; } catch { els = []; }
                    els = els.filter(el => !el.closest('.ecc-report'));
                    for (const prop of props) {
                        const decl = parties.map(p => [p, (cssLive?.get(p) || []).find(r => r.sel === ns && r.prop === prop)]).filter(x => x[1]);
                        if (decl.length < 2) {
                            states.push('unknown');
                            lines.push(`${sel} { ${prop} }: 지금 페이지에서 두 규칙을 다 찾진 못했어요(확장이 직접 넣은 스타일일 수 있어요).`);
                            continue;
                        }
                        if (!els.length) {
                            states.push('notseen');
                            lines.push(`${sel} { ${prop} }: 지금 화면엔 이 선택자에 맞는 요소가 없어요.`);
                            continue;
                        }
                        const shown = getComputedStyle(els[0]).getPropertyValue(prop);
                        const winner = decl.find(([, r]) => {
                            try { return computedOf(prop, r.value) === shown; } catch { return false; }
                        });
                        const same = new Set(decl.map(([, r]) => r.value.trim())).size === 1;
                        states.push(same ? 'notseen' : 'confirmed');
                        lines.push(same
                            ? `${sel} { ${prop} }: 둘 다 같은 값(${decl[0][1].value})이라 보이는 차이는 없어요.`
                            : `${sel} { ${prop} }: 화면에 맞는 요소 ${els.length}개, 실제로 보이는 값은 ${shown}${winner ? `(${L(winner[0])} 쪽)` : ''}이에요.`);
                    }
                }
            } else if (f.kind === 'firstLast') {
                for (const raw of (f.raw || []).slice(0, 3)) {
                    const [how, name] = String(raw).split(':');
                    const ev = ctx.event_types?.[name] || String(name).toLowerCase();
                    const list = ctx.eventSource?.events?.[ev] || [];
                    const owners = list.map(fn => rec.listenerOwner.get(fn) ?? '');
                    const mine = owners.filter(o => parties.includes(o));
                    const end = how === 'makeFirst' ? owners[0] : owners[owners.length - 1];
                    const endText = !owners.length ? '지금 이 이벤트에 등록된 리스너가 없어요'
                        : parties.includes(end) ? `실제로 ${how === 'makeFirst' ? '맨 앞' : '맨 뒤'}에서 도는 건 ${L(end)}예요`
                            : `실제로 ${how === 'makeFirst' ? '맨 앞' : '맨 뒤'}에서 도는 건 두 확장이 아닌 다른 리스너예요`;
                    states.push(new Set(mine).size >= 2 ? 'confirmed' : rec.installed ? 'partial' : 'unknown');
                    lines.push(`${name} (${how === 'makeFirst' ? '맨 앞' : '맨 뒤'} 요구): ${endText}. 두 확장 리스너 순서는 ${mine.map(L).join(' → ') || '없음'}이에요.`);
                }
            } else if (f.kind === 'eventWrite') {
                for (const { event, target } of (f.raw || []).slice(0, 4)) {
                    const ev = ctx.event_types?.[event] || String(event).toLowerCase();
                    const kind = target.startsWith('prompt.chat') ? 'promptChat' : target.startsWith('prompt.text') ? 'promptText' : target.startsWith('chat.') ? 'mes' : '';
                    if (!kind) {
                        states.push('unknown');
                        lines.push(`${event}: 화면 글자를 바꾸는 건 실행 중에 추적하지 않아요.`);
                        continue;
                    }
                    const eff = (rec.effects.get(ev) || []).filter(e => e.target === kind && parties.includes(e.owner));
                    const who = [...new Set(eff.map(e => e.owner))];
                    const calls = rec.calls.get(ev) || 0;
                    if (who.length >= 2) {
                        states.push('confirmed');
                        lines.push(`${event}: 실제로 ${who.map(L).join(', ')} 둘 다 값을 바꿨어요.`);
                    } else if (who.length === 1) {
                        states.push('partial');
                        lines.push(`${event}: 실제로는 ${L(who[0])}만 값을 바꾼 게 기록됐어요(이벤트 ${calls}번 관찰).`);
                    } else if (!calls) {
                        states.push('unknown');
                        lines.push(`${event}: 아직 이 이벤트가 일어나지 않아 확인 못 했어요. 메시지를 주고받은 뒤 다시 검사해 보세요.`);
                    } else {
                        states.push('notseen');
                        lines.push(`${event}: ${calls}번 일어났지만 둘 다 값을 바꾸진 않았어요.`);
                    }
                }
            } else if (f.kind === 'hotkey') {
                const who = parties.filter(p => rec.keyOwners.has(p));
                if (who.length >= 2) {
                    states.push('partial');
                    lines.push('둘 다 실제로 키 입력을 받고 있어요. 어떤 키 조합인지는 실행 중엔 알 수 없어요.');
                } else {
                    states.push('unknown');
                    lines.push(who.length ? `실행 중엔 ${L(who[0])}만 키 입력을 받는 게 보였어요.${caveat(parties)}` : `키 입력 등록이 기록되지 않았어요.${caveat(parties)}`);
                }
            }
        } catch (err) {
            note(err);
        }
        if (lines.length) f.rt = { state: pick(states), text: lines.join(' ') };
    }
}
