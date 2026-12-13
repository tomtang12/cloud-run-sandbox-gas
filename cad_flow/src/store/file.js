'use strict';
const fs = require('fs');
const path = require('path');
const { conflict } = require('./memory');

const hashOf = (b) => require('crypto').createHash('sha256').update(b).digest('hex').slice(0, 16);
const toBuf = (d) => (Buffer.isBuffer(d) ? d : Buffer.from(typeof d === 'string' ? d : JSON.stringify(d)));

class FileStore {
  constructor(root) { this.kind = 'file'; this.root = path.resolve(root); }
  file(key) {
    const f = path.resolve(this.root, key);
    if (!f.startsWith(this.root + path.sep)) throw Object.assign(new Error(`key 超出 store 根目錄：${key}`), { code: 'E_INPUT_SCHEMA' });
    return f;
  }
  async get(key) { try { return fs.readFileSync(this.file(key)); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } }
  async put(key, data) {
    const f = this.file(key);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, toBuf(data));
    fs.renameSync(tmp, f); // atomic replace: a reader never sees half a snapshot
  }
  async putIfAbsent(key, data) {
    const f = this.file(key);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    try { fs.writeFileSync(f, toBuf(data), { flag: 'wx' }); } catch (e) { if (e.code === 'EEXIST') throw conflict(key); throw e; }
  }
  async del(key) { fs.rmSync(this.file(key), { force: true }); }
  async getV(key) { const b = await this.get(key); return b ? { data: b, version: hashOf(b) } : null; }
  async putV(key, data, ifVersion) {
    const b = await this.get(key);
    const cur = b ? hashOf(b) : '0';
    if (String(ifVersion) !== cur) throw conflict(key, cur);
    await this.put(key, data);
    return hashOf(toBuf(data));
  }
  async delV(key, ifVersion) {
    const b = await this.get(key);
    const cur = b ? hashOf(b) : '0';
    if (cur === '0' || String(ifVersion) !== cur) throw conflict(key, cur);
    await this.del(key);
  }
  async list(prefix) {
    const out = [];
    const walk = (d) => { if (!fs.existsSync(d)) return; for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else out.push(path.relative(this.root, p).split(path.sep).join('/')); } };
    walk(this.root);
    return out.filter((k) => k.startsWith(prefix) && !/\.tmp-/.test(k)).sort();
  }
  describe() { return `file://${this.root}`; }
}

module.exports = { FileStore };
