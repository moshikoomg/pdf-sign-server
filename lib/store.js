// Storage: Supabase (REST) when env is set, otherwise a local JSON file
// (demo only — on Vercel the filesystem is ephemeral, use Supabase there).
const fs = require('fs');
const path = require('path');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const useSupabase = Boolean(SUPABASE_URL && SUPABASE_KEY);
const TABLE = process.env.SUPABASE_TABLE || 'pdf_forms';

if (!useSupabase) {
  console.warn('[pdf-sign-server] WARNING: SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set — using local file storage (demo only, data may be lost on Vercel).');
}

async function sb(method, query, body) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${TABLE}${query}`, {
    method,
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`Supabase ${res.status}: ${await res.text()}`);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

// ---- local file fallback ----
const FILE = process.env.DATA_FILE || path.join(__dirname, '..', 'data', 'forms.json');
let cache = null;
function loadFile() {
  if (cache) return cache;
  try { cache = JSON.parse(fs.readFileSync(FILE, 'utf8')); }
  catch { cache = {}; }
  return cache;
}
function saveFile() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(cache));
  } catch (e) { console.warn('[pdf-sign-server] cannot persist file storage:', e.message); }
}

async function create(record) {
  if (useSupabase) { await sb('POST', '', record); return record; }
  loadFile()[record.id] = record; saveFile(); return record;
}
async function get(id) {
  if (useSupabase) {
    const rows = await sb('GET', `?id=eq.${encodeURIComponent(id)}&select=*`);
    return rows && rows[0] ? rows[0] : null;
  }
  return loadFile()[id] || null;
}
async function update(id, patch) {
  if (useSupabase) {
    const rows = await sb('PATCH', `?id=eq.${encodeURIComponent(id)}`, patch);
    return rows && rows[0] ? rows[0] : null;
  }
  const all = loadFile();
  if (!all[id]) return null;
  Object.assign(all[id], patch); saveFile(); return all[id];
}
// Children of a mode:"many" template carry pack._parentId (no schema change).
async function listByParent(parentId) {
  if (useSupabase) {
    const key = encodeURIComponent('pack->>_parentId');
    const rows = await sb('GET', `?${key}=eq.${encodeURIComponent(parentId)}&select=id,status,created_at,opened_at,completed_at&order=created_at.asc`);
    return rows || [];
  }
  return Object.values(loadFile())
    .filter((r) => r.pack && r.pack._parentId === parentId)
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
}

module.exports = { create, get, update, listByParent, useSupabase };
