/**
 * Pure, zero-dependency, DoS-hardened read-only MessagePack + `msgpackr` decoder
 * for NovelAI Editor V2 `.story` documents (`content.document`).
 */

const MSGPACK_LIMITS = Object.freeze({
    maxBytes: 25 * 1024 * 1024,
    maxDepth: 64,
    maxValues: 500000,
    maxCollectionLen: 50000,
    maxStructures: 4096,
});

const WRITE_EXTENSIONS = new Set([20, 30, 31, 40, 41, 42, 101, 120]);
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

export class MsgpackExt {
    constructor(type, value) {
        this.type = type;
        this.value = value;
    }
}

function fail(message) {
    return Object.assign(new Error(message), { status: 400 });
}

export function base64ToUint8Array(b64, maxBytes = MSGPACK_LIMITS.maxBytes) {
    const clean = String(b64 ?? '').replace(/\s+/g, '');
    if (!clean) throw fail('Empty base64 NovelAI document payload.');
    const estBytes = Math.floor((clean.length * 3) / 4);
    if (estBytes > maxBytes + 64) throw fail('NovelAI document exceeds the 25 MB size limit.');
    const NodeBuffer = globalThis.Buffer;
    if (typeof NodeBuffer === 'function' && typeof NodeBuffer.from === 'function') {
        const buf = NodeBuffer.from(clean, 'base64');
        if (buf.byteLength > maxBytes) throw fail('NovelAI document exceeds the 25 MB size limit.');
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    const bin = atob(clean);
    if (bin.length > maxBytes) throw fail('NovelAI document exceeds the 25 MB size limit.');
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

export function unpackMsgpack(bytes, limits = MSGPACK_LIMITS) {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) throw fail('Empty MessagePack payload.');
    const maxBytes = limits.maxBytes ?? MSGPACK_LIMITS.maxBytes;
    const maxDepth = limits.maxDepth ?? MSGPACK_LIMITS.maxDepth;
    const maxValues = limits.maxValues ?? MSGPACK_LIMITS.maxValues;
    const maxCollectionLen = limits.maxCollectionLen ?? MSGPACK_LIMITS.maxCollectionLen;
    const maxStructures = limits.maxStructures ?? MSGPACK_LIMITS.maxStructures;
    if (bytes.byteLength > maxBytes) throw fail('NovelAI document exceeds the maximum binary size limit.');

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const textDecoder = new TextDecoder('utf-8', { fatal: false });
    const structures = new Map();
    let p = 0;
    let valueCount = 0;

    const need = (n) => {
        if (n < 0 || p + n > bytes.byteLength) {
            throw fail('NovelAI document is truncated or malformed (unexpected end of MessagePack data).');
        }
    };
    const u8 = () => { need(1); return bytes[p++]; };
    const u16 = () => { need(2); const v = view.getUint16(p); p += 2; return v; };
    const u32 = () => { need(4); const v = view.getUint32(p); p += 4; return v; };
    const str = (n) => { need(n); const s = textDecoder.decode(bytes.subarray(p, p + n)); p += n; return s; };
    const bin = (n) => { need(n); const b = bytes.slice(p, p + n); p += n; return b; };
    const checkLen = (n, kind) => {
        if (n > maxCollectionLen) throw fail(`NovelAI document ${kind} length (${n}) exceeds safety limit.`);
    };

    const readRecord = (keys, depth) => {
        if (depth > maxDepth) throw fail('NovelAI document nesting depth exceeds safety limit.');
        const obj = {};
        for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            const val = read(depth + 1);
            if (!FORBIDDEN_KEYS.has(k)) obj[k] = val;
        }
        return obj;
    };

    const defineRecord = (slot, high, depth) => {
        const rawKeys = read(depth + 1);
        if (!Array.isArray(rawKeys) || rawKeys.length > maxCollectionLen) throw fail('Malformed msgpackr record schema.');
        const keys = rawKeys.map(k => String(k ?? ''));
        const key = high === undefined ? slot : (slot < 32 ? -(slot + (high << 5)) : slot + (high << 5));
        if (!structures.has(key) && structures.size >= maxStructures) {
            throw fail('NovelAI document record schema count exceeds safety limit.');
        }
        structures.set(key, { keys, highByte: high });
        return readRecord(keys, depth);
    };

    const readRecordRef = (slot, depth) => {
        const s = structures.get(slot);
        if (!s) return slot | 0x40;
        if (s.highByte === 0) {
            const high = u8();
            if (high !== 0) {
                const other = structures.get(slot < 32 ? -(slot + (high << 5)) : slot + (high << 5));
                if (!other) throw fail(`NovelAI document references undefined record ${slot}/${high}.`);
                return readRecord(other.keys, depth);
            }
        }
        return readRecord(s.keys, depth);
    };

    const readTimestamp = (data) => {
        const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
        if (data.byteLength === 4) return new Date(dv.getUint32(0) * 1000);
        if (data.byteLength === 8) {
            const nsec = dv.getUint32(0) >>> 2;
            const sec = (dv.getUint32(0) & 3) * 4294967296 + dv.getUint32(4);
            return new Date(sec * 1000 + nsec / 1e6);
        }
        if (data.byteLength === 12) return new Date(Number(dv.getBigInt64(4)) * 1000 + dv.getUint32(0) / 1e6);
        return new Date(NaN);
    };

    const readExt = (n, depth) => {
        need(1);
        const type = view.getInt8(p++);
        if (n === 1 && type === 0) { need(1); p++; return undefined; }
        if (n === 1 && (WRITE_EXTENSIONS.has(type) || type === 115)) {
            need(1);
            p++;
            const inner = read(depth + 1);
            return type === 115 ? new Set(Array.isArray(inner) ? inner : []) : new MsgpackExt(type, inner);
        }
        const data = bin(n);
        return type === -1 ? readTimestamp(data) : new MsgpackExt(type, data);
    };

    const readMap = (n, depth) => {
        checkLen(n, 'map');
        if (depth > maxDepth) throw fail('NovelAI document nesting depth exceeds safety limit.');
        const m = new Map();
        for (let i = 0; i < n; i++) m.set(read(depth + 1), read(depth + 1));
        return m;
    };

    const readArr = (n, depth) => {
        checkLen(n, 'array');
        if (depth > maxDepth) throw fail('NovelAI document nesting depth exceeds safety limit.');
        const a = new Array(n);
        for (let i = 0; i < n; i++) a[i] = read(depth + 1);
        return a;
    };

    function read(depth) {
        if (depth > maxDepth) throw fail('NovelAI document nesting depth exceeds safety limit.');
        if (++valueCount > maxValues) throw fail('NovelAI document value count exceeds safety limit.');
        const b = u8();
        if (b < 0x40) return b;
        if (b < 0x80) return readRecordRef(b & 0x3f, depth);
        if (b < 0x90) return readMap(b & 0x0f, depth);
        if (b < 0xa0) return readArr(b & 0x0f, depth);
        if (b < 0xc0) return str(b & 0x1f);
        if (b >= 0xe0) return b - 0x100;
        switch (b) {
            case 0xc0: return null;
            case 0xc2: return false;
            case 0xc3: return true;
            case 0xc4: return bin(u8());
            case 0xc5: return bin(u16());
            case 0xc6: return bin(u32());
            case 0xc7: return readExt(u8(), depth);
            case 0xc8: return readExt(u16(), depth);
            case 0xc9: return readExt(u32(), depth);
            case 0xca: { need(4); const v = view.getFloat32(p); p += 4; return v; }
            case 0xcb: { need(8); const v = view.getFloat64(p); p += 8; return v; }
            case 0xcc: return u8();
            case 0xcd: return u16();
            case 0xce: return u32();
            case 0xcf: { need(8); const v = Number(view.getBigUint64(p)); p += 8; return v; }
            case 0xd0: { need(1); const v = view.getInt8(p); p += 1; return v; }
            case 0xd1: { need(2); const v = view.getInt16(p); p += 2; return v; }
            case 0xd2: { need(4); const v = view.getInt32(p); p += 4; return v; }
            case 0xd3: { need(8); const v = Number(view.getBigInt64(p)); p += 8; return v; }
            case 0xd4:
                need(1);
                if (bytes[p] === 0x72) { p++; return defineRecord(u8() & 0x3f, undefined, depth); }
                return readExt(1, depth);
            case 0xd5:
                need(1);
                if (bytes[p] === 0x72) { p++; const slot = u8() & 0x3f; return defineRecord(slot, u8(), depth); }
                return readExt(2, depth);
            case 0xd6: return readExt(4, depth);
            case 0xd7: return readExt(8, depth);
            case 0xd8: return readExt(16, depth);
            case 0xd9: return str(u8());
            case 0xda: return str(u16());
            case 0xdb: return str(u32());
            case 0xdc: return readArr(u16(), depth);
            case 0xdd: return readArr(u32(), depth);
            case 0xde: return readMap(u16(), depth);
            case 0xdf: return readMap(u32(), depth);
            default: throw fail(`Unsupported MessagePack opcode 0x${b.toString(16)}.`);
        }
    }

    return read(0);
}
