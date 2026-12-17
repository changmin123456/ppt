const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const PASSWORD = process.env.ADMIN_PASSWORD || 'admin';
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const FILES = path.join(DATA, 'files');
fs.mkdirSync(FILES, { recursive: true });

const db = new DatabaseSync(path.join(DATA, 'app.db'));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS decks (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, file TEXT NOT NULL,
  pages INTEGER NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS videos (
  id TEXT PRIMARY KEY, deck_id TEXT NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
  after_page INTEGER NOT NULL, kind TEXT NOT NULL, src TEXT NOT NULL, title TEXT NOT NULL,
  created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS links (
  id TEXT PRIMARY KEY, deck_id TEXT NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
  name TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS visits (
  id TEXT PRIMARY KEY, link_id TEXT NOT NULL REFERENCES links(id) ON DELETE CASCADE,
  started_at INTEGER NOT NULL, last_seen INTEGER NOT NULL, ua TEXT);
CREATE TABLE IF NOT EXISTS durations (
  visit_id TEXT NOT NULL REFERENCES visits(id) ON DELETE CASCADE,
  key TEXT NOT NULL, seconds INTEGER NOT NULL, PRIMARY KEY (visit_id, key));
`);

for (const sql of [
  'ALTER TABLE videos ADD COLUMN x REAL NOT NULL DEFAULT 0.2',
  'ALTER TABLE videos ADD COLUMN y REAL NOT NULL DEFAULT 0.2',
  'ALTER TABLE videos ADD COLUMN w REAL NOT NULL DEFAULT 0.6',
  'ALTER TABLE videos ADD COLUMN h REAL NOT NULL DEFAULT 0.6',
  'ALTER TABLE visits ADD COLUMN referrer TEXT',
]) { try { db.exec(sql); } catch { /* 이미 추가된 컬럼 */ } }

const newId = (n = 9) => crypto.randomBytes(n).toString('base64url');
const now = () => Date.now();
const rm = (name) => fs.promises.unlink(path.join(FILES, path.basename(name))).catch(() => {});

// ---------- 관리자 인증 ----------
const sign = (v) => crypto.createHmac('sha256', PASSWORD).update(v).digest('hex');
const AUTH = sign('deckshare-admin');
const safeEq = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};
const cookie = (req, name) => {
  const m = (req.headers.cookie || '').match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
  return m ? m[1] : '';
};
const admin = (req, res, next) =>
  safeEq(cookie(req, 'auth'), AUTH) ? next() : res.status(401).json({ error: '로그인이 필요해요' });

// ---------- 파일 처리 ----------
const upload = multer({
  storage: multer.diskStorage({
    destination: FILES,
    filename: (req, file, cb) => cb(null, newId(12) + path.extname(file.originalname).toLowerCase()),
  }),
  limits: { fileSize: 1024 * 1024 * 1024 },
});

function toPdf(file) {
  // PPT/PPTX → PDF (LibreOffice). 동시 변환 충돌을 막기 위해 프로필을 분리해요.
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-'));
  return new Promise((resolve, reject) => {
    execFile('soffice', ['-env:UserInstallation=file://' + profile, '--headless', '--convert-to', 'pdf',
      '--outdir', FILES, path.join(FILES, file)], { timeout: 180000 }, (err) => {
      fs.rm(profile, { recursive: true, force: true }, () => {});
      const out = file.replace(/\.[^.]+$/, '.pdf');
      if (err || !fs.existsSync(path.join(FILES, out))) return reject(err || new Error('convert failed'));
      resolve(out);
    });
  });
}

async function countPages(file) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const data = new Uint8Array(await fs.promises.readFile(path.join(FILES, file)));
  const doc = await pdfjs.getDocument({ data, useSystemFonts: true }).promise;
  const n = doc.numPages;
  await doc.destroy();
  return n;
}

const pubVideo = (v) => ({ id: v.id, page: v.after_page, kind: v.kind, title: v.title,
  src: v.kind === 'file' ? '/files/' + v.src : v.src, x: v.x, y: v.y, w: v.w, h: v.h });
const frac = (v, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : d; };

const youtubeId = (url) => {
  const m = String(url || '').match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/))([\w-]{11})/);
  return m ? m[1] : null;
};

const app = express();
app.set('trust proxy', true);
app.use(express.json({ type: ['application/json', 'text/plain'], limit: '100kb' }));
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

app.post('/api/login', (req, res) => {
  if (!safeEq(req.body?.password, PASSWORD)) return res.status(401).json({ error: '비밀번호가 맞지 않아요' });
  res.setHeader('Set-Cookie', `auth=${AUTH}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`);
  res.json({ ok: true });
});
app.post('/api/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'auth=; Path=/; HttpOnly; Max-Age=0');
  res.json({ ok: true });
});
app.get('/api/me', admin, (req, res) => res.json({ ok: true }));

// ---------- 자료 ----------
app.get('/api/decks', admin, (req, res) => {
  res.json(db.prepare(`
    SELECT d.*,
      (SELECT COUNT(*) FROM links l WHERE l.deck_id = d.id) AS links,
      (SELECT COUNT(*) FROM visits v JOIN links l ON l.id = v.link_id WHERE l.deck_id = d.id) AS visits,
      (SELECT MAX(v.last_seen) FROM visits v JOIN links l ON l.id = v.link_id WHERE l.deck_id = d.id) AS last_seen
    FROM decks d ORDER BY d.created_at DESC`).all());
});

app.post('/api/decks', admin, upload.single('file'), wrap(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: '파일을 선택해 주세요' });
  let file = req.file.filename;
  const ext = path.extname(file);
  try {
    if (['.ppt', '.pptx'].includes(ext)) {
      const pdf = await toPdf(file);
      await rm(file);
      file = pdf;
    } else if (ext !== '.pdf') {
      throw new Error('type');
    }
    const pages = await countPages(file);
    const original = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
    const title = (req.body.title || '').trim() || original.replace(/\.[^.]+$/, '');
    const id = newId();
    db.prepare('INSERT INTO decks (id, title, file, pages, created_at) VALUES (?,?,?,?,?)').run(id, title, file, pages, now());
    res.json({ id });
  } catch (e) {
    await rm(file); await rm(req.file.filename);
    res.status(400).json({ error: e.message === 'type' ? 'PPT, PPTX, PDF 파일만 올릴 수 있어요' : '파일을 변환하지 못했어요. 다른 파일로 시도해 주세요' });
  }
}));

app.get('/api/decks/:id', admin, (req, res) => {
  const deck = db.prepare('SELECT * FROM decks WHERE id = ?').get(req.params.id);
  if (!deck) return res.status(404).json({ error: '자료를 찾을 수 없어요' });
  const links = db.prepare(`
    SELECT l.*,
      (SELECT COUNT(*) FROM visits v WHERE v.link_id = l.id) AS visits,
      (SELECT MAX(v.last_seen) FROM visits v WHERE v.link_id = l.id) AS last_seen,
      (SELECT COALESCE(SUM(d.seconds), 0) FROM durations d JOIN visits v ON v.id = d.visit_id
        WHERE v.link_id = l.id AND d.key NOT LIKE 'w%') AS seconds,
      (SELECT COUNT(DISTINCT d.key) FROM durations d JOIN visits v ON v.id = d.visit_id
        WHERE v.link_id = l.id AND d.key LIKE 'p%') AS pages_seen,
      (SELECT COALESCE(SUM(d.seconds), 0) FROM durations d JOIN visits v ON v.id = d.visit_id
        WHERE v.link_id = l.id AND d.key LIKE 'w%') AS video_seconds
    FROM links l WHERE l.deck_id = ? ORDER BY l.created_at DESC`).all(deck.id);
  const videos = db.prepare('SELECT * FROM videos WHERE deck_id = ? ORDER BY after_page, created_at').all(deck.id);
  const visits = db.prepare(`
    SELECT v.id, v.link_id, v.started_at, v.last_seen, v.ua, v.referrer, l.name
    FROM visits v JOIN links l ON l.id = v.link_id WHERE l.deck_id = ? ORDER BY v.started_at DESC`).all(deck.id);
  const q = db.prepare('SELECT key, seconds FROM durations WHERE visit_id = ?');
  for (const v of visits) v.durations = q.all(v.id);
  res.json({ deck: { ...deck, file: '/files/' + deck.file }, links, videos: videos.map(pubVideo), visits });
});

app.delete('/api/decks/:id', admin, wrap(async (req, res) => {
  const deck = db.prepare('SELECT * FROM decks WHERE id = ?').get(req.params.id);
  if (deck) {
    const vids = db.prepare("SELECT src FROM videos WHERE deck_id = ? AND kind = 'file'").all(deck.id);
    db.prepare('DELETE FROM decks WHERE id = ?').run(deck.id);
    await rm(deck.file);
    for (const v of vids) await rm(v.src);
  }
  res.json({ ok: true });
}));

// ---------- 공유 링크 ----------
app.post('/api/decks/:id/links', admin, (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 80);
  if (!name) return res.status(400).json({ error: '받는 사람 이름을 입력해 주세요' });
  if (!db.prepare('SELECT 1 FROM decks WHERE id = ?').get(req.params.id)) return res.status(404).json({ error: '자료를 찾을 수 없어요' });
  const id = newId(12);
  db.prepare('INSERT INTO links (id, deck_id, name, created_at) VALUES (?,?,?,?)').run(id, req.params.id, name, now());
  res.json({ id });
});
app.delete('/api/links/:id', admin, (req, res) => {
  db.prepare('DELETE FROM links WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// ---------- 영상 ----------
app.post('/api/decks/:id/videos', admin, upload.single('file'), wrap(async (req, res) => {
  const deck = db.prepare('SELECT * FROM decks WHERE id = ?').get(req.params.id);
  const fail = async (code, error) => { if (req.file) await rm(req.file.filename); res.status(code).json({ error }); };
  if (!deck) return fail(404, '자료를 찾을 수 없어요');
  const page = parseInt(req.body.page, 10);
  if (!(page >= 1 && page <= deck.pages)) return fail(400, `슬라이드 번호는 1~${deck.pages} 사이로 입력해 주세요`);
  let kind, src;
  if (req.file) {
    if (!['.mp4', '.webm', '.mov', '.m4v'].includes(path.extname(req.file.filename))) return fail(400, 'MP4, WebM, MOV 영상만 올릴 수 있어요');
    kind = 'file'; src = req.file.filename;
  } else {
    src = youtubeId(req.body.url);
    if (!src) return fail(400, '유튜브 링크를 확인해 주세요');
    kind = 'youtube';
  }
  const title = String(req.body.title || '').trim().slice(0, 80) || '영상';
  const id = newId();
  db.prepare('INSERT INTO videos (id, deck_id, after_page, kind, src, title, created_at, x, y, w, h) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, deck.id, page, kind, src, title, now(), frac(req.body.x, 0.2), frac(req.body.y, 0.2), frac(req.body.w, 0.6), frac(req.body.h, 0.6));
  res.json({ id });
}));
app.patch('/api/videos/:id', admin, (req, res) => {
  const v = db.prepare('SELECT * FROM videos WHERE id = ?').get(req.params.id);
  if (!v) return res.status(404).json({ error: '영상을 찾을 수 없어요' });
  const b = req.body || {};
  db.prepare('UPDATE videos SET x = ?, y = ?, w = ?, h = ? WHERE id = ?')
    .run(frac(b.x, v.x), frac(b.y, v.y), Math.max(0.05, frac(b.w, v.w)), Math.max(0.05, frac(b.h, v.h)), v.id);
  res.json({ ok: true });
});
app.delete('/api/videos/:id', admin, wrap(async (req, res) => {
  const v = db.prepare('SELECT * FROM videos WHERE id = ?').get(req.params.id);
  if (v) {
    db.prepare('DELETE FROM videos WHERE id = ?').run(v.id);
    if (v.kind === 'file') await rm(v.src);
  }
  res.json({ ok: true });
}));

// ---------- 열람(공개) ----------
const linkOf = (token) => db.prepare(`
  SELECT l.id AS link_id, d.* FROM links l JOIN decks d ON d.id = l.deck_id WHERE l.id = ?`).get(token);

const viewInfo = (d) => ({ title: d.title, pages: d.pages, file: '/files/' + d.file,
  videos: db.prepare('SELECT * FROM videos WHERE deck_id = ? ORDER BY after_page, created_at').all(d.id).map(pubVideo) });

app.get('/api/view/:token', (req, res) => {
  const d = linkOf(req.params.token);
  if (!d) return res.status(404).json({ error: '링크가 만료되었거나 존재하지 않아요' });
  res.json(viewInfo(d));
});
// 관리자 미리보기: 열람 기록을 남기지 않아요
app.get('/api/preview/:id', admin, (req, res) => {
  const d = db.prepare('SELECT * FROM decks WHERE id = ?').get(req.params.id);
  if (!d) return res.status(404).json({ error: '자료를 찾을 수 없어요' });
  res.json(viewInfo(d));
});
app.post('/api/view/:token/visit', (req, res) => {
  const d = linkOf(req.params.token);
  if (!d) return res.status(404).json({ error: 'not found' });
  const id = newId(12);
  let ref = '';
  try { ref = new URL(String(req.body?.referrer || '')).hostname.slice(0, 100); } catch { /* 직접 방문 */ }
  db.prepare('INSERT INTO visits (id, link_id, started_at, last_seen, ua, referrer) VALUES (?,?,?,?,?,?)')
    .run(id, d.link_id, now(), now(), String(req.headers['user-agent'] || '').slice(0, 300), ref);
  res.json({ visitId: id });
});
app.post('/api/view/:token/track', (req, res) => {
  const { visitId, durations } = req.body || {};
  const visit = db.prepare('SELECT * FROM visits WHERE id = ? AND link_id = ?').get(String(visitId), req.params.token);
  if (!visit || typeof durations !== 'object' || !durations) return res.status(400).end();
  const up = db.prepare(`INSERT INTO durations VALUES (?,?,?)
    ON CONFLICT(visit_id, key) DO UPDATE SET seconds = seconds + excluded.seconds`);
  for (const [key, sec] of Object.entries(durations).slice(0, 50)) {
    const s = Math.min(Math.floor(Number(sec)), 120);
    if (/^[pw][\w-]{1,20}$/.test(key) && s > 0) up.run(visit.id, key, s);
  }
  db.prepare('UPDATE visits SET last_seen = ? WHERE id = ?').run(now(), visit.id);
  res.status(204).end();
});

// ---------- 정적 파일 ----------
const pdfjsDir = path.dirname(require.resolve('pdfjs-dist/package.json'));
app.use('/pdfjs', express.static(pdfjsDir, { maxAge: '7d' }));
app.use('/files', express.static(FILES, { maxAge: '1d', index: false }));
app.get(['/v/:token', '/p/:id'], (req, res) => res.sendFile(path.join(__dirname, 'public', 'view.html')));
app.use(express.static(path.join(__dirname, 'public')));
app.use((err, req, res, next) => {
  console.error(err);
  res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 500).json({ error: err.code === 'LIMIT_FILE_SIZE' ? '파일이 너무 커요 (최대 1GB)' : '문제가 생겼어요. 잠시 후 다시 시도해 주세요' });
});

app.listen(PORT, () => {
  console.log(`deckshare → http://localhost:${PORT}`);
  if (!process.env.ADMIN_PASSWORD) console.warn('ADMIN_PASSWORD가 설정되지 않아 기본 비밀번호(admin)를 쓰고 있어요. 배포 전에 꼭 바꿔 주세요.');
});
