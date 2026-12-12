// Side-effect tier: source bytes -> DXF text. .dxf passes through; .dwg is converted IN-PROCESS by the CadCraft
// headless engine (pure JS, Apache-2.0, no native deps): CadSession.open(bytes) -> save('dxf2000').
//
// The engine is located by CADCRAFT_PKG (a copy of @getcadcraft/mcp, vendored into the image at vendor/cadcraft by
// deploy.sh) and loaded once per Cloud Run instance. Without it, DWG input fails with E_CONVERTER_MISSING
// (deterministic, not retried) and DXF input still works.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const isDwg = (bytes, name) => /\.dwg$/i.test(name || '') || (bytes.length > 6 && bytes.subarray(0, 4).toString('latin1') === 'AC10');

function err(code, message, details, retryable) { return Object.assign(new Error(message), { code, details: details || null, retryable: !!retryable }); }

function pkgDir() {
  const c = [process.env.CADCRAFT_PKG, path.resolve(__dirname, '..', 'vendor', 'cadcraft'), path.resolve(__dirname, '..', 'node_modules', '@getcadcraft', 'mcp')].filter(Boolean);
  return c.find((p) => fs.existsSync(path.join(p, 'cli', 'headless', 'cad.mjs'))) || null;
}

let engine = null;
async function loadEngine() {
  if (engine) return engine;
  const dir = pkgDir();
  if (!dir) return null;
  const { CadSession } = await import(pathToFileURL(path.join(dir, 'cli', 'headless', 'cad.mjs')).href);
  engine = { CadSession, dir };
  return engine;
}

// default converter; tests inject their own with the same signature
async function cadcraftConvert(bytes, name) {
  const e = await loadEngine();
  if (!e) throw err('E_CONVERTER_MISSING', '找不到 CadCraft 引擎：請設定 CADCRAFT_PKG 或把 @getcadcraft/mcp 放到 vendor/cadcraft', { name });
  let s;
  try { s = await e.CadSession.open(new Uint8Array(bytes), name || 'in.dwg'); } catch (x) {
    throw err('E_DWG_CONVERT', `DWG 無法讀取：${name}（${x.message}）`, { name }); // a bad file is deterministic
  }
  try {
    const r = s.save('dxf2000', { version: '2018' });
    return { text: Buffer.from(r.bytes).toString('utf8'), format: r.format };
  } catch (x) {
    throw err('E_DWG_CONVERT', `DWG 轉換失敗：${name}（${x.message}）`, { name }, true); // engine crash: transient
  }
}

// source = { name, base64 } | { name, text } -> { name, text, sha256, from }
async function toDxf(source, convert = cadcraftConvert) {
  if (!source || typeof source !== 'object' || !source.name) throw err('E_INPUT_SCHEMA', 'source 必須是 { name, base64 | text }');
  if (typeof source.text === 'string') return { name: source.name, text: source.text, sha256: sha256(Buffer.from(source.text)), from: 'dxf' };
  if (typeof source.base64 !== 'string') throw err('E_INPUT_SCHEMA', `source ${source.name} 缺少 base64`);
  const bytes = Buffer.from(source.base64, 'base64');
  if (!bytes.length) throw err('E_INPUT_SCHEMA', `source ${source.name} 是空檔`);
  if (!isDwg(bytes, source.name)) return { name: source.name, text: bytes.toString('utf8'), sha256: sha256(bytes), from: 'dxf' };
  const c = await convert(bytes, source.name);
  return { name: source.name, text: c.text, sha256: sha256(bytes), from: 'dwg', format: c.format || null };
}

module.exports = { toDxf, cadcraftConvert, isDwg, pkgDir };
