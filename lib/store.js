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

async function sb(method, query, body, minimal) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${TABLE}${query}`, {
    method,
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: minimal ? 'return=minimal' : 'return=representation',
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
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
  if (useSupabase) { await sb('POST', '', record, true); return record; }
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
    await sb('PATCH', `?id=eq.${encodeURIComponent(id)}`, patch, true);
    return null; // callers fall back to record+patch; avoids re-downloading the pack
  }
  const all = loadFile();
  if (!all[id]) return null;
  Object.assign(all[id], patch); saveFile(); return all[id];
}
// Children of a mode:"many" template carry pack._parentId (no schema change).
async function listByParent(parentId, full) {
  if (useSupabase) {
    const key = encodeURIComponent('pack->>_parentId');
    const cols = full
      ? 'id,status,created_at,opened_at,completed_at,to_phone,sender_name,pack,signed_pack'
      : 'id,status,created_at,opened_at,completed_at,to_phone,sender_name';
    const rows = await sb('GET', `?${key}=eq.${encodeURIComponent(parentId)}&select=${cols}&order=created_at.asc`);
    return rows || [];
  }
  return Object.values(loadFile())
    .filter((r) => r.pack && r.pack._parentId === parentId)
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
}

// Forms created by this creator phone (pack._creatorPhone, no
// schema change). Light columns only — never the pack/PDF itself,
// except the mode/parent/template flags read out of the pack.
async function listByCreatorPhone(phone) {
  if (useSupabase) {
    const cols = 'id,status,title,created_at,opened_at,completed_at,to_phone,' +
      'mode:pack->>_mode,parent:pack->>_parentId';
    const rows = await sb('GET', `?sender_name=ilike.${encodeURIComponent('*creator:' + phone + '*')}&select=${cols}&order=created_at.desc&limit=300`);
    return rows || [];
  }
  return Object.values(loadFile())
    .filter((r) => r.pack && r.pack._creatorPhone === phone);
}

async function listByPhoneParent(phone, parentId) {
  if (useSupabase) {
    const cols = 'id,status,created_at,opened_at,completed_at,to_phone,sender_name,pack,signed_pack';
    const rows = await sb('GET', `?to_phone=eq.${encodeURIComponent(phone)}&select=${cols}&order=created_at.asc&limit=50`);
    return (rows || []).filter((r) => r.pack && r.pack._parentId === parentId);
  }
  return Object.values(loadFile())
    .filter((r) => r.to_phone === phone && r.pack && r.pack._parentId === parentId);
}
async function listByMarker(marker, parentId) {
  if (useSupabase) {
    const cols = 'id,status,created_at,opened_at,completed_at,to_phone,sender_name,pack,signed_pack';
    const rows = await sb('GET', `?sender_name=ilike.${encodeURIComponent('*' + marker + '*')}&select=${cols}&order=created_at.asc&limit=50`);
    return (rows || []).filter((r) => r.pack && r.pack._parentId === parentId);
  }
  return Object.values(loadFile())
    .filter((r) => String(r.sender_name || '').includes(marker) &&
      r.pack && r.pack._parentId === parentId);
}
module.exports = { create, get, update, listByParent, listByCreatorPhone, listByPhoneParent, listByMarker, useSupabase };
