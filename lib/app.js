// Personal-link + tracking API for the PDF signing app.
// Flow: sender fills his side -> POST /api/forms -> gets {id, link, ownerToken}
//       other side opens link -> GET /api/forms/:id (marks opened)
//       other side finishes   -> POST /api/forms/:id/complete (green/completed)
//       sender tracks         -> GET /api/forms/:id/status  (owner token)
//       sender downloads      -> GET /api/forms/:id/download (owner token)
const crypto = require('crypto');
const store = require('./store');

const APP_URL = (process.env.APP_URL || 'https://moshikoomg.github.io/pdf-sign/').replace(/\/?$/, '/');
const MAX_BODY = 15 * 1024 * 1024; // 15MB (pack includes base64 PDF)

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': process.env.CORS_ORIGIN || '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Owner-Token',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) reject(new Error('too_large')); else chunks.push(c); });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { const v = JSON.parse(raw); resolve(v && typeof v === 'object' ? v : {}); } catch { reject(new Error('bad_json')); }
    });
    req.on('error', reject);
  });
}

const isTemplate = (r) => Boolean(r && r.pack && r.pack._template === true);

// Creator phone: registered once by whoever creates the form, stored
// inside the pack (no schema change). It is the creator's key back
// to his forms. Israeli mobile only, normalized to 05xxxxxxxx.
function cleanCreatorPhone(v) {
  let d = String(v || '').replace(/\D/g, '');
  if (d.startsWith('00972')) d = '0' + d.slice(5);
  else if (d.startsWith('972')) d = '0' + d.slice(3);
  return /^05\d{8}$/.test(d) ? d : '';
}
const clone = (o) => JSON.parse(JSON.stringify(o));
// what a link opener may see: never the creator's phone or visitor id
function publicPack(p) {
  if (!p || typeof p !== 'object') return p;
  const c = clone(p);
  delete c._creatorPhone; delete c._visitor;
  return c;
}
const validPack = (p) => Boolean(p && typeof p === 'object' && p.app === 'vrk-pdf' && typeof p.pdfBase64 === 'string' && p.pdfBase64.length > 100);

// filled-field count of a child copy (for picking the real slot
// among duplicates): signed_pack wins, it holds the latest values
function filledCount(r) {
  const pack = (r && (r.signed_pack || r.pack)) || {};
  return (Array.isArray(pack.fields) ? pack.fields : [])
    .filter((f) => f && f.value && (f.value.text || f.value.checked || f.value.dataUrl)).length;
}
// duplicate slots of the same person (same phone, same general
// link) collapse to one visible row: completed first, then the
// copy with the most filled fields, then the earliest
const isMerged = (r) => r && (r.status === 'merged' ||
  String(r.sender_name || '').includes('|merged'));
function dedupeChildren(kids) {
  const byPhone = new Map(); const out = [];
  for (const k of kids) {
    if (isMerged(k)) continue;
    const phone = cleanCreatorPhone(k.to_phone);
    if (!phone) { out.push(k); continue; }
    const prev = byPhone.get(phone);
    if (!prev) { byPhone.set(phone, k); out.push(k); continue; }
    const score = (r) => (r.status === 'completed' ? 100000 : 0) + filledCount(r) * 10;
    if (score(k) > score(prev)) out[out.indexOf(prev)] = k, byPhone.set(phone, k);
  }
  return out;
}

function statusView(r) {
  const done = r.status === 'completed';
  return {
    id: r.id,
    mode: (r.pack && r.pack._mode) || 'one',
    status: r.status, // sent | opened | completed
    color: done ? 'green' : 'orange',
    sideA: 'מלא',
    sideB: done ? 'מלא' : 'בטיפול',
    message: done ? 'הצד השני מילא וחתם ✓' : r.status === 'opened' ? 'הצד השני פתח את הטופס' : 'נשלח לצד השני, ממתין',
    title: r.title || null,
    to_phone: r.to_phone || null,
    to_email: r.to_email || null,
    created_at: r.created_at,
    opened_at: r.opened_at || null,
    completed_at: r.completed_at || null,
    can_download: done,
    pack: r.signed_pack || null,
  };
}

function ownerOk(req, url, r) {
  const token = req.headers['x-owner-token'] || url.searchParams.get('token');
  if (!token || !r.owner_token) return false;
  const a = Buffer.from(String(token)); const b = Buffer.from(String(r.owner_token));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function templateStatus(r) {
  const kids = dedupeChildren(await store.listByParent(r.id, true));
  const children = kids.map((k) => ({
    id: k.id,
    status: k.status,
    created_at: k.created_at || null,
    opened_at: k.opened_at || null,
    completed_at: k.completed_at || null,
    can_download: k.status === 'completed',
  }));
  const completed = children.filter((c) => c.status === 'completed').length;
  const opened = children.filter((c) => c.status === 'opened').length;
  return {
    ...statusView(r),
    mode: 'many',
    message: children.length
      ? `${completed} השלימו, ${opened} פתחו וממלאים (מתוך ${children.length})`
      : 'הקישור מוכן לשליחה להרבה אנשים, עדיין לא נפתח',
    children,
    summary: { total: children.length, opened, completed },
    can_download: completed > 0,
  };
}

async function handler(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean); // ['api','forms',id?,action?]
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (parts[0] !== 'api' || parts[1] !== 'forms') {
    if (url.pathname === '/' || url.pathname === '/health') {
      return send(res, 200, { ok: true, service: 'pdf-sign-server', storage: store.useSupabase ? 'supabase' : 'local-file-demo' });
    }
    return send(res, 404, { error: 'not_found' });
  }

  try {
    // POST /api/forms — create personal link
    if (req.method === 'POST' && parts.length === 2) {
      const body = await readBody(req);
      const pack = body.pack || body;
      if (!pack || pack.app !== 'vrk-pdf' || !(pack.pdfBase64 || body.pdfBase64)) {
        return send(res, 400, { error: 'bad_pack', message: 'צריך pack של האפליקציה עם pdfBase64' });
      }
      if (!pack.pdfBase64 && body.pdfBase64) pack.pdfBase64 = body.pdfBase64;
      const many = body.mode === 'many' || pack.mode === 'many';
      const storedPack = clone(pack);
      delete storedPack._template; delete storedPack._parentId;
      delete storedPack._visitor; delete storedPack._creatorPhone;
      if (!many) delete storedPack._mode;
      let creatorPhone = '';
      if (body.creatorPhone && String(body.creatorPhone).trim()) {
        creatorPhone = cleanCreatorPhone(body.creatorPhone);
        if (!creatorPhone) return send(res, 400, { error: 'bad_creator_phone', message: 'רשמו מספר נייד תקין, למשל 050-1234567' });
        storedPack._creatorPhone = creatorPhone;
      }
      if (many) { storedPack._mode = 'many'; storedPack._template = true; }
      const now = new Date().toISOString();
      const record = {
        id: crypto.randomBytes(16).toString('hex'),
        owner_token: crypto.randomBytes(24).toString('hex'),
        status: 'sent',
        title: body.title || pack.name || null,
        to_phone: body.toPhone || body.to_phone || null,
        to_email: body.toEmail || body.to_email || null,
        // creator marker in a light column: searching the heavy
        // pack JSON timed out on Supabase; this keeps lookup fast.
        sender_name: [String(body.senderName || '').replace(/creator:\s*\d+/gi, '').trim() || null, creatorPhone ? `creator:${creatorPhone}` : null]
          .filter(Boolean).join(' · ') || null,
        pack: storedPack,
        signed_pack: null,
        signed_pdf_base64: null,
        created_at: now, opened_at: null, completed_at: null,
      };
      await store.create(record);
      return send(res, 201, {
        id: record.id,
        mode: many ? 'many' : 'one',
        link: `${APP_URL}?form=${record.id}`,
        ownerToken: record.owner_token,
        status: 'sent',
        message: many ? 'קישור אחד מוכן לשליחה להרבה אנשים' : 'נשלח לצד השני',
        tracking: statusView(record),
      });
    }

    // GET /api/forms/mine?phone=05... — the creator's own forms:
    // links + who filled. Status only: never the owner token,
    // never the document/pack itself.
    if (req.method === 'GET' && parts[2] === 'mine') {
      const phone = cleanCreatorPhone(url.searchParams.get('phone'));
      if (!phone) return send(res, 400, { error: 'bad_phone', message: 'רשמו מספר נייד תקין, למשל 050-1234567' });
      let rows = (await store.listByCreatorPhone(phone))
        .filter((r) => !(r.pack && r.pack._parentId) && !r.parent)
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      // background link preparation creates intermediate copies of
      // the same form; show only the newest unopened copy per
      // title+mode, keep everything anyone opened or completed
      const seenUnopened = new Set();
      rows = rows.filter((r) => {
        if (r.status !== 'sent') return true;
        const key = `${r.title || ''}|${(r.pack && r.pack._mode) || r.mode || 'one'}`;
        if (seenUnopened.has(key)) return false;
        seenUnopened.add(key); return true;
      }).slice(0, 50);
      const forms = [];
      for (const r of rows) {
        const mode = (r.pack && r.pack._mode) || r.mode || 'one';
        const item = {
          id: r.id, title: r.title || null, mode,
          status: r.status, link: `${APP_URL}?form=${r.id}`,
          created_at: r.created_at, opened_at: r.opened_at || null,
          completed_at: r.completed_at || null,
          fillers: [], summary: null,
        };
        if (mode === 'many' || (r.pack && r.pack._template) || r.template) {
          const kids = dedupeChildren(await store.listByParent(r.id, true));
          item.summary = {
            total: kids.length,
            opened: kids.filter((k) => k.status === 'opened').length,
            completed: kids.filter((k) => k.status === 'completed').length,
          };
          item.fillers = [...new Set(kids.map((k) => k.to_phone).filter(Boolean))];
        } else if (r.to_phone) item.fillers = [r.to_phone];
        forms.push(item);
      }
      return send(res, 200, { ok: true, forms });
    }

    const id = parts[2];
    if (!id) return send(res, 404, { error: 'not_found' });
    const record = await store.get(id);
    if (!record) return send(res, 404, { error: 'form_not_found' });
    const action = parts[3];

    // GET /api/forms/:id — other side opens (marks opened), returns pack.
    // A mode:"many" template spawns a fresh child copy on every open, so one
    // link can go to many people without overwriting each other.
    if (req.method === 'GET' && !action) {
      if (isTemplate(record)) {
        const visitor = String(url.searchParams.get('visitor') || '').slice(0, 64);
        const phone = cleanCreatorPhone(url.searchParams.get('phone'));
        if (visitor || phone) {
          // same phone + same general link = same slot, what was
          // filled waits; visitor token is the device fallback.
          // Direct phone/marker queries: scanning pack JSON times out.
          let mine = null;
          if (phone) mine = dedupeChildren(
            await store.listByPhoneParent(phone, record.id))[0] || null;
          if (!mine && visitor) mine = dedupeChildren(
            await store.listByMarker('visitor:' + visitor, record.id))[0] || null;
          if (mine) {
            return send(res, 200, { id: mine.id, templateId: record.id, mode: 'many',
              status: mine.status, resumed: true, phone: mine.to_phone || null,
              pack: publicPack(mine.signed_pack || mine.pack) });
          }
        }
        const now = new Date().toISOString();
        const childPack = clone(record.pack);
        delete childPack._template;
        childPack._mode = 'many';
        childPack._parentId = record.id;
        if (visitor) childPack._visitor = visitor;
        const child = {
          id: crypto.randomBytes(16).toString('hex'),
          owner_token: record.owner_token, // owner tracks/downloads children with the template token
          status: 'opened',
          title: record.title,
          to_phone: null,
          to_email: null,
          sender_name: [record.sender_name, 'parent:' + record.id, visitor ? 'visitor:' + visitor : null].filter(Boolean).join(' | '),
          pack: childPack,
          signed_pack: null,
          signed_pdf_base64: null,
          created_at: now, opened_at: now, completed_at: null,
        };
        await store.create(child);
        return send(res, 200, { id: child.id, templateId: record.id, mode: 'many', status: 'opened', pack: publicPack(childPack) });
      }
      let r = record;
      if (r.status === 'sent') r = await store.update(id, { status: 'opened', opened_at: new Date().toISOString() }) || r;
      return send(res, 200, { id: r.id, status: r.status, pack: publicPack(r.signed_pack || r.pack), phone: r.to_phone });
    }

    // POST /api/forms/:id/resume — general link + phone: return the
    // slot this phone already opened (merging duplicates), so
    // re-entering never spawns a ghost row or loses filled fields.
    // body: {phone, currentId} — currentId is the fresh empty copy
    // this visit just created; it is retired when an older slot wins.
    if (req.method === 'POST' && action === 'resume') {
      if (!isTemplate(record)) return send(res, 409, { error: 'not_template' });
      const body = await readBody(req);
      const phone = cleanCreatorPhone(body.phone);
      if (!phone) return send(res, 400, { error: 'bad_phone', message: 'רשמו מספר נייד תקין' });
      const mine = (await store.listByPhoneParent(phone, record.id))
        .filter((k) => !isMerged(k));
      let current = null;
      if (body.currentId && body.currentId !== record.id) {
        const cur = await store.get(body.currentId);
        if (cur && cur.pack && cur.pack._parentId === record.id && !isMerged(cur)) current = cur;
      }
      if (!mine.length) {
        // first time with this phone: claim the current copy
        if (current && current.status !== 'completed')
          await store.update(current.id, { to_phone: phone });
        return send(res, 200, { ok: true, id: current ? current.id : null, resumed: false });
      }
      const winner = dedupeChildren(mine)[0];
      // merge filled values from the losing copies into the winner
      const winPack = clone(winner.signed_pack || winner.pack || {});
      let mergedAny = false;
      for (const loser of mine) {
        if (loser.id === winner.id) continue;
        const lp = loser.signed_pack || loser.pack || {};
        const byId = new Map((Array.isArray(lp.fields) ? lp.fields : []).map((f) => [f.id, f]));
        for (const f of (Array.isArray(winPack.fields) ? winPack.fields : [])) {
          const lf = byId.get(f.id);
          if (!f.value && lf && lf.value) { f.value = lf.value; mergedAny = true; }
        }
        await store.update(loser.id, { sender_name: String(loser.sender_name || '') + '|merged', to_phone: null });
      }
      if (current && current.id !== winner.id && !mine.some((k) => k.id === current.id)
          && filledCount(current) === 0 && current.status !== 'completed')
        await store.update(current.id, { sender_name: String(current.sender_name || '') + '|merged' });
      if (mergedAny && winner.status !== 'completed')
        await store.update(winner.id, { signed_pack: winPack, to_phone: phone });
      else if (!cleanCreatorPhone(winner.to_phone))
        await store.update(winner.id, { to_phone: phone });
      return send(res, 200, { ok: true, id: winner.id, templateId: record.id,
        resumed: true, status: winner.status, phone,
        pack: publicPack(mergedAny ? winPack : (winner.signed_pack || winner.pack)) });
    }

    // POST /api/forms/:id/progress — autosave partial fill to server
    if (req.method === 'POST' && action === 'progress') {
      if (isTemplate(record)) return send(res, 409, { error: 'template' });
      if (record.status === 'completed') return send(res, 409, { error: 'already_completed', message: 'הטופס כבר הושלם ונעול' });
      const body = await readBody(req);
      if (!validPack(body.pack)) return send(res, 400, { error: 'bad_pack', message: 'חסר pack תקין לשמירה' });
      const patch = { signed_pack: body.pack, to_phone: cleanCreatorPhone(body.phone) || body.phone || record.to_phone, status: 'opened', opened_at: record.opened_at || new Date().toISOString() };
      const r = await store.update(id, patch);
      return send(res, 200, { ok: true, saved_at: new Date().toISOString() });
    }
    // POST /api/forms/:id/complete — other side finished (green)
    if (req.method === 'POST' && action === 'complete') {
      if (isTemplate(record)) return send(res, 409, { error: 'template_not_completable', message: 'זו תבנית להרבה אנשים — משלימים את העותק שנפתח מהקישור' });
      const body = await readBody(req);
      if (!validPack(body.pack)) return send(res, 400, { error: 'bad_pack', message: 'אי אפשר להשלים בלי pack תקין' });
      if (record.status === 'completed') return send(res, 409, { error: 'already_completed', message: 'הטופס כבר הושלם ונעול' });
      // creator-marked required fields of a finished side block
      // completion; everything else may stay empty (סיימתי/דלג)
      const filledBy = Array.isArray(body.filledBy) ? body.filledBy
        : ((body.pack.meta && body.pack.meta.filledBy) || []);
      const missingReq = (Array.isArray(body.pack.fields) ? body.pack.fields : [])
        .filter((f) => f && f.required && !f.value &&
          (!filledBy.length || filledBy.includes(f.signer)));
      if (missingReq.length)
        return send(res, 422, { error: 'required_missing', remaining: missingReq.length,
          message: `נשארו ${missingReq.length} שדות חובה` });
      const pdf64 = body.signedPdfBase64 || body.signed_pdf_base64 || null;
      if (pdf64 && !/^[A-Za-z0-9+/=\s]+$/.test(String(pdf64).slice(0, 4096))) {
        return send(res, 400, { error: 'bad_pdf', message: 'הקובץ החתום לא תקין' });
      }
      const patch = {
        status: 'completed',
        completed_at: new Date().toISOString(),
        signed_pack: body.pack,
        signed_pdf_base64: pdf64,
        to_phone: cleanCreatorPhone(body.phone) || body.phone || record.to_phone,
      };
      const r = await store.update(id, patch);
      return send(res, 200, { ok: true, ...statusView(r || { ...record, ...patch }) });
    }

    // GET /api/forms/:id/status — sender tracking (owner token)
    if (req.method === 'GET' && action === 'status') {
      if (!ownerOk(req, url, record)) return send(res, 403, { error: 'bad_owner_token' });
      if (isTemplate(record)) return send(res, 200, await templateStatus(record));
      return send(res, 200, statusView(record));
    }

    // GET /api/forms/:id/download — signed PDF if present, else signed pack JSON
    if (req.method === 'GET' && action === 'download') {
      if (!ownerOk(req, url, record)) return send(res, 403, { error: 'bad_owner_token' });
      if (isTemplate(record)) return send(res, 409, { error: 'template_download_child', message: 'מורידים עותק שהושלם, לא את התבנית', ...(await templateStatus(record)) });
      if (record.status !== 'completed') return send(res, 409, { error: 'not_completed_yet', ...statusView(record) });
      if (record.signed_pdf_base64) {
        const buf = Buffer.from(record.signed_pdf_base64, 'base64');
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="${encodeURIComponent(record.title || 'signed')}.pdf"`,
          'Access-Control-Allow-Origin': process.env.CORS_ORIGIN || '*',
        });
        return res.end(buf);
      }
      return send(res, 200, { id: record.id, pack: record.signed_pack || record.pack });
    }

    // POST /api/forms/:id/email — send signed form to an email (needs RESEND_API_KEY)
    if (req.method === 'POST' && action === 'email') {
      if (!ownerOk(req, url, record)) return send(res, 403, { error: 'bad_owner_token' });
      const body = await readBody(req);
      if (record.status !== 'completed' && !isTemplate(record)) return send(res, 409, { error: 'not_completed_yet' });
      const to = body.to || record.to_email;
      if (!to) return send(res, 400, { error: 'no_email' });
      if (!process.env.RESEND_API_KEY) {
        return send(res, 501, { error: 'email_not_configured', message: 'חסר RESEND_API_KEY בשרת — ראו README' });
      }
      const payload = {
        from: process.env.EMAIL_FROM || 'PDF Sign <onboarding@resend.dev>',
        to: [to],
        subject: `טופס חתום: ${record.title || 'מסמך'}`,
        text: `הטופס הושלם. סטטוס: ${statusView(record).message}`,
      };
      if (record.signed_pdf_base64) {
        payload.attachments = [{ filename: 'signed.pdf', content: record.signed_pdf_base64 }];
      }
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) return send(res, 502, { error: 'email_failed', detail: await r.text() });
      return send(res, 200, { ok: true, sentTo: to });
    }

    return send(res, 404, { error: 'not_found' });
  } catch (e) {
    if (e.message === 'too_large') return send(res, 413, { error: 'too_large' });
    if (e.message === 'bad_json') return send(res, 400, { error: 'bad_json' });
    console.error(e);
    return send(res, 500, { error: 'server_error', detail: String(e && e.message || e).slice(0,300) });
  }
}

module.exports = handler;
