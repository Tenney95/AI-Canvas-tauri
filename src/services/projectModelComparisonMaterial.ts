/** 比较材料与凭据边界的纯编码；独立于已清理的旧迁移备份代码，旧 journal 字节不变。 */
const error = (code: string) => new Error('项目模型隔离暂存被阻止：' + code);

const RECORD_BYTES_LIMIT = 128 * 1024 * 1024;
const CREDENTIAL_MAX_VALUES = 4_000_000;
const CREDENTIAL_MAX_DEPTH = 64;
const secretFields = new Set([
  'apikey', 'xapikey', 'xauthtoken', 'secretaccesskey', 'accesskeyid', 'authorization', 'proxyauthorization',
  'password', 'accesstoken', 'refreshtoken', 'sessiontoken', 'clientsecret', 'privatekey', 'token',
]);

export interface ProjectModelBackupIndex {
  name: string;
  keyPath: string | string[];
  unique: boolean;
  multiEntry: boolean;
}
export interface ProjectModelBackupStoreManifest {
  name: string;
  keyPath: string | string[] | null;
  autoIncrement: boolean;
  indexes: ProjectModelBackupIndex[];
  recordCount: number;
  chunks: string[];
}
export interface ProjectModelBackupFile {
  path: string;
  kind: 'records' | 'binary' | 'localStorage';
  bytes: number;
  sha256: string;
}
export interface ProjectModelBackupManifest {
  format: 'project-model-backup-v1' | 'project-model-fixture-backup-v2';
  operationId: string;
  createdAt: number;
  databaseName: string;
  schemaVersion: number;
  databaseStoreNames: string[];
  stores: ProjectModelBackupStoreManifest[];
  localStorage: Array<{ key: 'ai_canvas_pending_tasks'; path: string }>;
  files: ProjectModelBackupFile[];
  totalBytes: number;
}
export interface ProjectModelBackupPort {
  writeExclusive(path: string, bytes: Uint8Array): Promise<void>;
  read(path: string, maxBytes: number): Promise<Uint8Array>;
  publishComplete(path: string, bytes: Uint8Array): Promise<void>;
}

/** 同步估算 raw structured-clone 的驻留体积，不在活跃 IDB 事务中 await 编码/哈希。 */
export function estimateLegacyBackupValueBytes(value: unknown, maxBytes = RECORD_BYTES_LIMIT): number {
  let bytes = 0;
  const seen = new WeakSet<object>();
  const add = (count: number) => {
    bytes += count;
    if (!Number.isSafeInteger(bytes) || bytes > maxBytes) throw new Error('项目恢复材料超过只读准备容量，请分批处理');
  };
  const string = (text: string) => {
    for (let index = 0; index < text.length; index += 1) {
      const character = text.charCodeAt(index);
      if (character < 0x80) add(1);
      else if (character < 0x800) add(2);
      else if (character >= 0xd800 && character <= 0xdbff
        && index + 1 < text.length && text.charCodeAt(index + 1) >= 0xdc00 && text.charCodeAt(index + 1) <= 0xdfff) {
        add(4); index += 1;
      } else add(3);
    }
  };
  const visit = (item: unknown, depth: number): void => {
    if (depth > 64) throw new Error('项目恢复材料嵌套过深');
    if (typeof item === 'string') { string(item); return; }
    if (item === null || item === undefined || typeof item === 'boolean') { add(4); return; }
    if (typeof item === 'number' || typeof item === 'bigint') { add(8); return; }
    if (typeof item !== 'object') throw new Error('项目恢复材料包含不支持的值类型');
    if (seen.has(item)) { add(8); return; }
    seen.add(item); add(16);
    if (typeof Blob !== 'undefined' && item instanceof Blob) { add(item.size); return; }
    if (item instanceof ArrayBuffer) { add(item.byteLength); return; }
    if (ArrayBuffer.isView(item)) { add(item.byteLength); return; }
    if (item instanceof Date) { add(8); return; }
    if (item instanceof Map) { for (const [key, entry] of item) { visit(key, depth + 1); visit(entry, depth + 1); } return; }
    if (item instanceof Set) { for (const entry of item) visit(entry, depth + 1); return; }
    if (Array.isArray(item)) { for (const entry of item) visit(entry, depth + 1); return; }
    if (Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) {
      throw new Error('项目恢复材料包含不支持的对象类型');
    }
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(item))) {
      if (!('value' in descriptor)) throw new Error('项目恢复材料包含访问器字段');
      string(key); visit(descriptor.value, depth + 1);
    }
  };
  visit(value, 0);
  return bytes;
}

/** 新模型业务写入凭据字段边界，不把密钥藏入任意节点/正文扩展对象。 */
export function assertNoProjectModelCredentials(value: unknown): void {
  const fail = (code: string): never => { throw new Error('项目迁移备份不可用：' + code); };
  const seen = new WeakSet<object>();
  let visited = 0;
  const entry = (key: unknown, child: unknown) => {
    if (typeof key === 'string' && secretFields.has(key.replace(/[_-]/g, '').toLowerCase())
      && child !== undefined && child !== null && child !== '') fail('plaintext_credential_field');
  };
  const visit = (item: unknown, depth: number): void => {
    if (++visited > CREDENTIAL_MAX_VALUES || depth > CREDENTIAL_MAX_DEPTH) fail('value_limit');
    if (!item || typeof item !== 'object' || seen.has(item)) return;
    seen.add(item);
    if (item instanceof Map) {
      for (const [key, child] of item) { entry(key, child); visit(key, depth + 1); visit(child, depth + 1); }
    } else if (item instanceof Set) {
      for (const child of item) visit(child, depth + 1);
    } else if (!(item instanceof ArrayBuffer) && !ArrayBuffer.isView(item)
      && !(typeof Blob !== 'undefined' && item instanceof Blob) && !(item instanceof Date)) {
      for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(item))) {
        if (!('value' in descriptor)) fail('unsupported_accessor');
        entry(key, descriptor.value); visit(descriptor.value, depth + 1);
      }
    }
  };
  visit(value, 0);
}

/** 同步、带类型的精确比较材料；Blob 不能在活跃 IDB 事务内读字节，故明确阻断。 */
export function projectModelSourceToken(value: unknown): string {
  estimateLegacyBackupValueBytes(value, 128 * 1024 * 1024);
  const seen = new Map<object, number>();
  const active = new Set<object>();
  let count = 0;
  function encode(item: unknown, depth: number): unknown {
    if (++count > 4_000_000 || depth > 64) throw error('source-capacity');
    if (item === undefined) return ['undefined'];
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return [typeof item, item];
    if (typeof item === 'number') return ['number', Number.isNaN(item) ? 'NaN' : Object.is(item, -0) ? '-0' : String(item)];
    if (typeof item === 'bigint') return ['bigint', String(item)];
    if (typeof item !== 'object' || item === null) throw error('unsupported-source-type');
    if (active.has(item)) throw error('cyclic-source');
    if (seen.has(item)) return ['ref', seen.get(item)];
    const id = seen.size; seen.set(item, id); active.add(item);
    let result: unknown;
    if (item instanceof Date) result = ['date', id, String(item.getTime())];
    else if (item instanceof ArrayBuffer) result = ['buffer', id, Array.from(new Uint8Array(item))];
    else if (ArrayBuffer.isView(item)) result = ['view', id, Object.getPrototypeOf(item).constructor.name,
      item.byteOffset, item.byteLength, encode(item.buffer, depth + 1)];
    else if (item instanceof Map) result = ['map', id, Array.from(item, ([key, entry]) => [encode(key, depth + 1), encode(entry, depth + 1)])];
    else if (item instanceof Set) result = ['set', id, Array.from(item, (entry) => encode(entry, depth + 1))];
    else if (Array.isArray(item)) {
      count += item.length;
      if (count > 4_000_000) throw error('source-capacity');
      if (Object.getOwnPropertySymbols(item).length) throw error('unsupported-source-type');
      const descriptors = Object.getOwnPropertyDescriptors(item);
      result = ['array', id, item.length, Object.keys(descriptors).filter((key) => key !== 'length').sort().map((key) => {
        const descriptor = descriptors[key];
        if (!('value' in descriptor)) throw error('unsupported-source-type');
        return [key, encode(descriptor.value, depth + 1)];
      })];
    } else {
      if (![Object.prototype, null].includes(Object.getPrototypeOf(item))) throw error('unsupported-source-type');
      if (Object.getOwnPropertySymbols(item).length) throw error('unsupported-source-type');
      const descriptors = Object.getOwnPropertyDescriptors(item);
      result = ['object', id, Object.keys(descriptors).sort().map((key) => {
        const descriptor = descriptors[key];
        if (!('value' in descriptor)) throw error('unsupported-source-type');
        return [key, encode(descriptor.value, depth + 1)];
      })];
    }
    active.delete(item); return result;
  }
  const encoded = JSON.stringify(encode(value, 0));
  if (encoded.length > 256 * 1024 * 1024) throw error('source-capacity');
  return encoded;
}

/** 仅重建旧journal已冻结的比较证据；严格重编码相等，不修补或生成新材料。 */
export function readProjectModelSourceToken(input: unknown): unknown {
  if (typeof input !== 'string' || input.length > 256 * 1024 * 1024) throw error('invalid-source-material');
  const references = new Map<number, unknown>(), declared = new Set<number>(); let values = 0;
  const invalid = (): never => { throw error('invalid-source-material'); };
  const number = (value: unknown): number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : invalid();
  const list = (value: unknown): unknown[] => Array.isArray(value) ? value : invalid();
  function read(value: unknown, depth: number): unknown {
    if (++values > 4_000_000 || depth > 64) return invalid();
    const node = list(value), tag = node[0];
    if (tag === 'undefined' && node.length === 1) return undefined;
    if (tag === 'object' && node.length === 2 && node[1] === null) return null;
    if ((tag === 'string' || tag === 'boolean') && node.length === 2 && typeof node[1] === tag) return node[1];
    if (tag === 'number' && node.length === 2 && typeof node[1] === 'string') return Number(node[1]);
    if (tag === 'bigint' && node.length === 2 && typeof node[1] === 'string' && /^-?(?:0|[1-9][0-9]*)$/.test(node[1])) return BigInt(node[1]);
    const id = number(node[1]);
    if (tag === 'ref' && node.length === 2) return references.has(id) ? references.get(id) : invalid();
    if (declared.has(id)) return invalid(); declared.add(id);
    let result: unknown;
    if (tag === 'date' && node.length === 3 && typeof node[2] === 'string') result = new Date(Number(node[2]));
    else if (tag === 'buffer' && node.length === 3) {
      const bytes = list(node[2]);
      if (bytes.length > 128 * 1024 * 1024 || bytes.some((byte) => typeof byte !== 'number' || !Number.isInteger(byte) || byte < 0 || byte > 255)) return invalid();
      result = Uint8Array.from(bytes as number[]).buffer;
    } else if (tag === 'view' && node.length === 6 && typeof node[2] === 'string') {
      const buffer = read(node[5], depth + 1), offset = number(node[3]), bytes = number(node[4]);
      if (!(buffer instanceof ArrayBuffer)) return invalid();
      const types = { Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array,
        Float32Array, Float64Array, BigInt64Array, BigUint64Array };
      if (node[2] === 'DataView') result = new DataView(buffer, offset, bytes);
      else if (Object.hasOwn(types, node[2])) {
        const Type = types[node[2] as keyof typeof types];
        if (bytes % Type.BYTES_PER_ELEMENT !== 0) return invalid();
        result = new Type(buffer, offset, bytes / Type.BYTES_PER_ELEMENT);
      } else return invalid();
    } else if ((tag === 'object' && node.length === 3) || (tag === 'array' && node.length === 4)) {
      const length = tag === 'array' ? number(node[2]) : 0;
      if (tag === 'array') { values += length; if (values > 4_000_000) return invalid(); }
      const target = tag === 'array' ? new Array(length) : {};
      const keys = new Set<string>();
      for (const entry of list(node[tag === 'array' ? 3 : 2])) {
        const pair = list(entry), key = pair[0];
        if (pair.length !== 2 || typeof key !== 'string' || keys.has(key) || ['__proto__', 'prototype', 'constructor'].includes(key)
          || tag === 'array' && (key === 'length' || /^(?:0|[1-9][0-9]*)$/.test(key) && Number(key) >= length)) return invalid();
        keys.add(key); Object.defineProperty(target, key, { value: read(pair[1], depth + 1), enumerable: true, writable: true, configurable: true });
      }
      result = target;
    } else if (tag === 'map' && node.length === 3) {
      const target = new Map<unknown, unknown>();
      for (const entry of list(node[2])) { const pair = list(entry); if (pair.length !== 2) return invalid();
        const key = read(pair[0], depth + 1); if (target.has(key)) return invalid(); target.set(key, read(pair[1], depth + 1)); }
      result = target;
    } else if (tag === 'set' && node.length === 3) {
      const target = new Set<unknown>();
      for (const entry of list(node[2])) { const child = read(entry, depth + 1); if (target.has(child)) return invalid(); target.add(child); }
      result = target;
    } else return invalid();
    references.set(id, result); return result;
  }
  let result: unknown;
  try { result = read(JSON.parse(input), 0); } catch { return invalid(); }
  if (projectModelSourceToken(result) !== input) return invalid();
  return result;
}
