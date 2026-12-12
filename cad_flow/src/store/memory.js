'use strict';

const conflict = (key) => Object.assign(new Error(`已存在：${key}`), { code: 'E_CONFLICT', status: 409 });
const toBuf = (d) => (Buffer.isBuffer(d) ? Buffer.from(d) : Buffer.from(typeof d === 'string' ? d : JSON.stringify(d)));

class MemoryStore {
  constructor() { this.kind = 'memory'; this.map = new Map(); this.ops = []; }
  async get(key) { this.ops.push(['get', key]); return this.map.has(key) ? Buffer.from(this.map.get(key)) : null; }
  async put(key, data) { this.ops.push(['put', key]); this.map.set(key, toBuf(data)); }
  async putIfAbsent(key, data) { this.ops.push(['putIfAbsent', key]); if (this.map.has(key)) throw conflict(key); this.map.set(key, toBuf(data)); }
  async del(key) { this.ops.push(['del', key]); this.map.delete(key); }
  async list(prefix) { return [...this.map.keys()].filter((k) => k.startsWith(prefix)).sort(); }
  describe() { return 'memory:'; }
}

module.exports = { MemoryStore, conflict };
