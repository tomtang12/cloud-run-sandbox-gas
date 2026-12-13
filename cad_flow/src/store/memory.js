'use strict';

// E_CONFLICT: the key exists (putIfAbsent) or changed since it was read (putV / delV: details.current = live version)
const conflict = (key, current) => Object.assign(new Error(current === undefined ? `已存在或已被修改：${key}` : `版本衝突：${key}（目前版本 ${current}）`), { code: 'E_CONFLICT', status: 409, details: current === undefined ? null : { current } });
const toBuf = (d) => (Buffer.isBuffer(d) ? Buffer.from(d) : Buffer.from(typeof d === 'string' ? d : JSON.stringify(d)));

class MemoryStore {
  constructor() { this.kind = 'memory'; this.map = new Map(); this.gen = new Map(); this.g = 0; this.ops = []; }
  async get(key) { this.ops.push(['get', key]); return this.map.has(key) ? Buffer.from(this.map.get(key)) : null; }
  async put(key, data) { this.ops.push(['put', key]); this.map.set(key, toBuf(data)); this.gen.set(key, ++this.g); }
  async putIfAbsent(key, data) { this.ops.push(['putIfAbsent', key]); if (this.map.has(key)) throw conflict(key); this.map.set(key, toBuf(data)); }
  async del(key) { this.ops.push(['del', key]); this.map.delete(key); }
  async getV(key) { this.ops.push(['getV', key]); return this.map.has(key) ? { data: Buffer.from(this.map.get(key)), version: String(this.gen.get(key)) } : null; }
  async putV(key, data, ifVersion) {
    this.ops.push(['putV', key]);
    const cur = this.map.has(key) ? String(this.gen.get(key)) : '0';
    if (String(ifVersion) !== cur) throw conflict(key, cur);
    this.map.set(key, toBuf(data));
    this.gen.set(key, ++this.g);
    return String(this.g);
  }
  async delV(key, ifVersion) {
    const cur = this.map.has(key) ? String(this.gen.get(key)) : '0';
    if (cur === '0' || String(ifVersion) !== cur) throw conflict(key, cur);
    this.map.delete(key);
    this.gen.delete(key);
  }
  async list(prefix) { return [...this.map.keys()].filter((k) => k.startsWith(prefix)).sort(); }
  describe() { return 'memory:'; }
}

module.exports = { MemoryStore, conflict };
