// Rendee: página, API de leads, agenda, aviso no WhatsApp e dashboard.
const express = require("express");
const path = require("path");
const crypto = require("crypto");
const { Pool } = require("pg");

const PORT = process.env.PORT || 3000;
const TZ = process.env.TZ_AGENDA || "America/Sao_Paulo";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const HORARIOS = (process.env.HORARIOS || "09:00,10:00,11:00,14:00,15:00,16:00,17:00,19:00").split(",").map(s => s.trim());
// Dias sem agenda. "MM-DD" bloqueia todo ano; "AAAA-MM-DD" bloqueia só aquela data. Natal vem bloqueado por padrão.
const BLOQUEIOS = (process.env.DIAS_BLOQUEADOS || "12-25").split(",").map(s => s.trim()).filter(Boolean);
const diaBloqueado = d => BLOQUEIOS.some(b => b.length === 5 ? d.slice(5) === b : d === b);

if (!process.env.DATABASE_URL) {
  console.error("Falta a variável DATABASE_URL (na Railway, adicione um banco Postgres ao projeto).");
  process.exit(1);
}
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSL === "disable" || /localhost|127\.0\.0\.1|railway\.internal/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false }
});

async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS events (
      id BIGSERIAL PRIMARY KEY,
      session TEXT NOT NULL,
      event TEXT NOT NULL,
      data JSONB DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS events_event_time ON events (event, created_at);
    CREATE INDEX IF NOT EXISTS events_session ON events (session);

    CREATE TABLE IF NOT EXISTS leads (
      id BIGSERIAL PRIMARY KEY,
      session TEXT UNIQUE,
      nome TEXT NOT NULL,
      whats TEXT NOT NULL,
      tem TEXT, situacao TEXT, vencimento TEXT, qtd TEXT,
      bairro TEXT, tipo TEXT, quartos TEXT,
      temperatura TEXT NOT NULL,
      calc JSONB, utm JSONB,
      status TEXT DEFAULT 'novo',
      notas TEXT DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS leads_time ON leads (created_at);
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS meta JSONB;

    CREATE TABLE IF NOT EXISTS meetings (
      id BIGSERIAL PRIMARY KEY,
      lead_id BIGINT REFERENCES leads(id) ON DELETE CASCADE,
      slot TEXT UNIQUE NOT NULL,          -- "2026-12-21 10:00" no fuso da agenda
      status TEXT DEFAULT 'marcada',
      created_at TIMESTAMPTZ DEFAULT now()
    );
  `);
}

const app = express();
app.set("trust proxy", true);
app.use(express.json({ limit: "32kb" }));

/* ---------- utilidades ---------- */
const str = (v, max = 120) => (typeof v === "string" ? v.trim().slice(0, max) : null);
const ALLOWED = {
  tem: ["sim", "nao"],
  situacao: ["vago", "vence_3m", "vence_mais", "ja_anuncia"],
  vencimento: ["3a6m", "6a12m", "mais1a"],
  qtd: ["1", "2-4", "5-10", "10+"],
  temperatura: ["quente", "morno", "frio"]
};
const pick = (v, list) => (list.includes(v) ? v : null);
function temperatura(situacao, vencimento) {
  if (["vago", "vence_3m", "ja_anuncia"].includes(situacao)) return "quente";
  if (vencimento === "3a6m") return "morno";
  return "frio";
}
function cleanJSON(obj, maxKeys = 20) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj).slice(0, maxKeys)) {
    if (["string", "number", "boolean"].includes(typeof v)) out[String(k).slice(0, 40)] = typeof v === "string" ? v.slice(0, 200) : v;
  }
  return out;
}
function todayInTZ() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
function nowSlotKey() {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date()).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}
const SLOT_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;

// limite simples por IP: 60 requisições por minuto na API pública
const hits = new Map();
function rateLimit(req, res, next) {
  const key = req.ip || "x"; const now = Date.now();
  const h = hits.get(key) || { n: 0, t: now };
  if (now - h.t > 60000) { h.n = 0; h.t = now; }
  h.n++; hits.set(key, h);
  if (h.n > 60) return res.status(429).json({ erro: "Muitas requisições. Tente de novo em um minuto." });
  next();
}
setInterval(() => { const now = Date.now(); for (const [k, h] of hits) if (now - h.t > 120000) hits.delete(k); }, 60000).unref();

/* ---------- aviso no WhatsApp ---------- */
async function notify(text) {
  const tasks = [];
  // Z-API (https://z-api.io)
  if (process.env.ZAPI_INSTANCE && process.env.ZAPI_TOKEN && process.env.NOTIFY_PHONE) {
    const headers = { "Content-Type": "application/json" };
    if (process.env.ZAPI_CLIENT_TOKEN) headers["Client-Token"] = process.env.ZAPI_CLIENT_TOKEN;
    tasks.push(fetch(`https://api.z-api.io/instances/${process.env.ZAPI_INSTANCE}/token/${process.env.ZAPI_TOKEN}/send-text`, {
      method: "POST", headers, body: JSON.stringify({ phone: process.env.NOTIFY_PHONE, message: text })
    }));
  }
  // CallMeBot (grátis, manda WhatsApp pra você mesmo): https://www.callmebot.com
  if (process.env.CALLMEBOT_APIKEY && process.env.NOTIFY_PHONE) {
    const q = new URLSearchParams({ phone: "+" + process.env.NOTIFY_PHONE.replace(/\D/g, ""), text, apikey: process.env.CALLMEBOT_APIKEY });
    tasks.push(fetch(`https://api.callmebot.com/whatsapp.php?${q}`));
  }
  // Telegram (grátis e oficial): crie um bot com o @BotFather
  if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) {
    tasks.push(fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: process.env.TELEGRAM_CHAT_ID, text, disable_web_page_preview: true })
    }));
  }
  // Qualquer outro serviço (Evolution API, n8n, Make, Zapier...): recebe JSON { text }
  if (process.env.NOTIFY_WEBHOOK_URL) {
    tasks.push(fetch(process.env.NOTIFY_WEBHOOK_URL, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, phone: process.env.NOTIFY_PHONE || null })
    }));
  }
  const results = await Promise.allSettled(tasks);
  results.forEach(r => {
    if (r.status === "rejected") console.error("Aviso falhou:", r.reason?.message);
    else if (!r.value.ok) console.error("Aviso falhou: HTTP", r.value.status);
  });
}
const LABEL = {
  situacao: { vago: "Vago agora", vence_3m: "Contrato acaba em até 3 meses", vence_mais: "Contrato acaba depois de 3 meses", ja_anuncia: "Já anuncia por temporada" },
  vencimento: { "3a6m": "3 a 6 meses", "6a12m": "6 meses a 1 ano", mais1a: "Mais de 1 ano" }
};
function leadText(l, extra = "") {
  const wa = `https://wa.me/55${l.whats}`;
  return [
    `${l.temperatura === "quente" ? "🔥" : l.temperatura === "morno" ? "🌤" : "❄️"} Lead ${l.temperatura.toUpperCase()} na Rendee`,
    `${l.nome} · ${wa}`,
    `${LABEL.situacao[l.situacao] || "-"}${l.vencimento ? ` (${LABEL.vencimento[l.vencimento]})` : ""}`,
    `Imóveis: ${l.qtd || "-"} · ${l.tipo || "-"} ${l.quartos || ""}q · ${l.bairro || "-"}`,
    extra
  ].filter(Boolean).join("\n");
}

/* ---------- Meta: API de Conversões ---------- */
const META_PIXEL_ID = process.env.META_PIXEL_ID || "1184243840759819";
const META_API_VERSION = process.env.META_API_VERSION || "v25.0";
const sha = v => crypto.createHash("sha256").update(String(v).trim().toLowerCase()).digest("hex");
function metaFrom(req, b) {
  const m = (b && typeof b.meta === "object" && b.meta) || {};
  return {
    fbp: str(m.fbp, 120), fbc: str(m.fbc, 200), url: str(m.url, 500),
    ip: req.ip || null, ua: str(req.get("user-agent") || "", 400)
  };
}
async function capi(eventName, lead, meta, custom = {}) {
  const token = process.env.META_CAPI_TOKEN;
  if (!token || !META_PIXEL_ID) return;
  const user_data = {
    ph: [sha("55" + lead.whats)],
    fn: [sha(lead.nome.split(" ")[0])],
    external_id: [sha(lead.session)],
    ct: [sha("brusque")], st: [sha("sc")], country: [sha("br")]
  };
  if (meta.ip) user_data.client_ip_address = meta.ip;
  if (meta.ua) user_data.client_user_agent = meta.ua;
  if (meta.fbp) user_data.fbp = meta.fbp;
  if (meta.fbc) user_data.fbc = meta.fbc;
  const body = {
    data: [{
      event_name: eventName,
      event_time: Math.floor(Date.now() / 1000),
      event_id: `${lead.session}-${eventName.toLowerCase()}`,   // o mesmo eventID do pixel no navegador
      action_source: "website",
      event_source_url: meta.url || undefined,
      user_data,
      custom_data: custom
    }]
  };
  if (process.env.META_TEST_EVENT_CODE) body.test_event_code = process.env.META_TEST_EVENT_CODE;
  try {
    const r = await fetch(`https://graph.facebook.com/${META_API_VERSION}/${META_PIXEL_ID}/events?access_token=${encodeURIComponent(token)}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
    });
    if (!r.ok) console.error("API de Conversões recusou", eventName, r.status, (await r.text()).slice(0, 300));
  } catch (e) { console.error("API de Conversões falhou:", e.message); }
}

/* ---------- API pública ---------- */
app.post("/api/events", rateLimit, async (req, res) => {
  const b = req.body || {};
  const session = str(b.session, 64), event = str(b.event, 40);
  if (!session || !event) return res.status(400).json({ erro: "Evento inválido." });
  const { session: _s, event: _e, ts: _t, ...rest } = b;
  await pool.query("INSERT INTO events (session, event, data) VALUES ($1,$2,$3)", [session, event, cleanJSON(rest)]);
  res.json({ ok: true });
});

app.post("/api/leads", rateLimit, async (req, res) => {
  const b = req.body || {};
  const session = str(b.session, 64);
  const nome = str(b.nome, 80);
  const whats = (str(b.whats, 20) || "").replace(/\D/g, "");
  if (!session || !nome || nome.length < 2) return res.status(400).json({ erro: "Nome obrigatório." });
  if (whats.length < 10 || whats.length > 11) return res.status(400).json({ erro: "WhatsApp inválido." });
  const situacao = pick(b.situacao, ALLOWED.situacao);
  const vencimento = situacao === "vence_mais" ? pick(b.vencimento, ALLOWED.vencimento) : null;
  const lead = {
    session, nome, whats,
    tem: pick(b.tem, ALLOWED.tem), situacao, vencimento,
    qtd: pick(b.qtd, ALLOWED.qtd),
    bairro: str(b.bairro, 80), tipo: str(b.tipo, 40), quartos: str(b.quartos, 4),
    temperatura: temperatura(situacao, vencimento),   // calculado no servidor, não confia no navegador
    calc: cleanJSON(b.calc, 6), utm: cleanJSON(b.utm, 12)
  };
  const meta = metaFrom(req, b);
  const r = await pool.query(
    `INSERT INTO leads (session,nome,whats,tem,situacao,vencimento,qtd,bairro,tipo,quartos,temperatura,calc,utm,meta)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     ON CONFLICT (session) DO UPDATE SET nome=EXCLUDED.nome, whats=EXCLUDED.whats, situacao=EXCLUDED.situacao,
       vencimento=EXCLUDED.vencimento, qtd=EXCLUDED.qtd, bairro=EXCLUDED.bairro, tipo=EXCLUDED.tipo,
       quartos=EXCLUDED.quartos, temperatura=EXCLUDED.temperatura
     RETURNING id, (xmax = 0) AS novo`,
    [lead.session, lead.nome, lead.whats, lead.tem, lead.situacao, lead.vencimento, lead.qtd, lead.bairro, lead.tipo, lead.quartos, lead.temperatura, lead.calc, lead.utm, meta]
  );
  const { id, novo } = r.rows[0];
  if (novo) capi("Lead", lead, meta, { lead_type: lead.temperatura, imoveis: lead.qtd || "" });
  if (novo) notify(leadText(lead, lead.temperatura === "frio" ? "Contrato longo: chamar perto do vencimento." : "Está escolhendo horário. Se não marcar em 10 minutos, chama no WhatsApp.")).catch(() => {});
  res.json({ ok: true, id, temperatura: lead.temperatura });
});

app.get("/api/slots", rateLimit, async (req, res) => {
  const dias = Math.min(14, Math.max(1, parseInt(req.query.dias) || 7));
  const r = await pool.query("SELECT slot FROM meetings WHERE status <> 'cancelada' AND slot >= $1", [todayInTZ()]);
  res.json({ horarios: HORARIOS, ocupados: r.rows.map(x => x.slot), bloqueados: BLOQUEIOS, agora: nowSlotKey(), dias });
});

app.post("/api/meetings", rateLimit, async (req, res) => {
  const b = req.body || {};
  const session = str(b.session, 64), slot = str(b.horario, 16);
  if (!session || !slot || !SLOT_RE.test(slot)) return res.status(400).json({ erro: "Horário inválido." });
  const hora = slot.slice(11);
  if (!HORARIOS.includes(hora) || slot <= nowSlotKey() || diaBloqueado(slot.slice(0, 10))) return res.status(400).json({ erro: "Esse horário não está disponível." });
  const l = await pool.query("SELECT * FROM leads WHERE session=$1", [session]);
  if (!l.rows.length) return res.status(400).json({ erro: "Preencha o formulário antes de agendar." });
  const lead = l.rows[0];
  if (lead.temperatura === "frio") return res.status(400).json({ erro: "Esse horário não está disponível." });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("UPDATE meetings SET status='cancelada' WHERE lead_id=$1 AND status='marcada'", [lead.id]); // remarcação
    await client.query("DELETE FROM meetings WHERE slot=$1 AND status='cancelada'", [slot]);
    await client.query("INSERT INTO meetings (lead_id, slot) VALUES ($1,$2)", [lead.id, slot]);
    await client.query("UPDATE leads SET status='agendado' WHERE id=$1", [lead.id]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    if (e.code === "23505") return res.status(409).json({ erro: "Alguém acabou de pegar esse horário. Escolha outro." });
    throw e;
  } finally { client.release(); }
  const [d, h] = slot.split(" ");
  const quando = new Date(d + "T12:00:00").toLocaleDateString("pt-BR", { weekday: "long", day: "numeric", month: "long" });
  notify(leadText(lead, `📅 Reunião marcada: ${quando} às ${h}`)).catch(() => {});
  capi("Schedule", lead, { ...(lead.meta || {}), ...Object.fromEntries(Object.entries(metaFrom(req, b)).filter(([, v]) => v)) }, { imoveis: lead.qtd || "" });
  res.json({ ok: true });
});

/* ---------- área do dono (dashboard) ---------- */
function auth(req, res, next) {
  if (!ADMIN_PASSWORD) return res.status(503).send("Defina a variável ADMIN_PASSWORD para liberar o painel.");
  const h = req.headers.authorization || "";
  const [type, b64] = h.split(" ");
  if (type === "Basic" && b64) {
    const pass = Buffer.from(b64, "base64").toString().split(":").slice(1).join(":");
    const a = Buffer.from(pass), b = Buffer.from(ADMIN_PASSWORD);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return next();
  }
  res.set("WWW-Authenticate", 'Basic realm="Rendee", charset="UTF-8"').status(401).send("Acesso restrito.");
}
function since(req) {
  const d = parseInt(req.query.dias);
  return Number.isFinite(d) && d > 0 ? new Date(Date.now() - d * 864e5) : new Date(0);
}

app.get("/api/admin/stats", auth, async (req, res) => {
  const t = since(req);
  const ev = await pool.query(
    `SELECT event, COUNT(DISTINCT session)::int AS n FROM events WHERE created_at >= $1 GROUP BY event`, [t]);
  const e = Object.fromEntries(ev.rows.map(r => [r.event, r.n]));
  const ld = await pool.query(
    `SELECT temperatura, COUNT(*)::int n FROM leads WHERE created_at >= $1 GROUP BY temperatura`, [t]);
  const L = Object.fromEntries(ld.rows.map(r => [r.temperatura, r.n]));
  const mt = await pool.query(
    `SELECT COUNT(*)::int n FROM meetings m WHERE m.status <> 'cancelada' AND m.created_at >= $1`, [t]);
  const big = await pool.query(
    `SELECT COUNT(*)::int n FROM leads WHERE created_at >= $1 AND qtd IN ('5-10','10+')`, [t]);
  const iniciaram = e.form_start || 0;
  const leads = (L.quente || 0) + (L.morno || 0) + (L.frio || 0);
  // última etapa que cada pessoa viu antes de sair sem concluir (ignora quem disse que não tem imóvel)
  const ab = await pool.query(
    `SELECT step, COUNT(*)::int n FROM (
       SELECT DISTINCT ON (e.session) e.session, COALESCE(e.data->>'step','tem') AS step
       FROM events e
       WHERE e.created_at >= $1 AND e.event IN ('form_start','form_step')
         AND e.session IN (SELECT session FROM events WHERE event='form_start' AND created_at >= $1)
         AND e.session NOT IN (SELECT session FROM leads WHERE session IS NOT NULL)
         AND e.session NOT IN (SELECT session FROM events WHERE event='sem_imovel')
       ORDER BY e.session, e.created_at DESC, e.id DESC
     ) t GROUP BY step ORDER BY n DESC`, [t]);
  const daily = await pool.query(
    `SELECT to_char(date_trunc('day', created_at AT TIME ZONE $2),'YYYY-MM-DD') d,
            COUNT(*)::int leads,
            COUNT(*) FILTER (WHERE temperatura <> 'frio')::int qualificados
     FROM leads WHERE created_at >= $1 GROUP BY 1 ORDER BY 1`, [t, TZ]);
  const mdaily = await pool.query(
    `SELECT to_char(date_trunc('day', created_at AT TIME ZONE $2),'YYYY-MM-DD') d, COUNT(*)::int n
     FROM meetings WHERE status <> 'cancelada' AND created_at >= $1 GROUP BY 1`, [t, TZ]);
  res.json({
    visitas: e.page_view || 0,
    usaram_calculadora: e.calc_use || 0,
    iniciaram,
    leads,
    quentes: L.quente || 0, mornos: L.morno || 0, frios: L.frio || 0,
    qualificados: (L.quente || 0) + (L.morno || 0),
    agendadas: mt.rows[0].n,
    abandonaram: ab.rows.reduce((a, r) => a + r.n, 0),
    sem_imovel: e.sem_imovel || 0,
    peixes_grandes: big.rows[0].n,
    abandono_por_etapa: ab.rows,
    por_dia: daily.rows,
    reunioes_por_dia: mdaily.rows
  });
});

app.get("/api/admin/leads", auth, async (req, res) => {
  const t = since(req);
  const r = await pool.query(
    `SELECT l.*, m.slot AS reuniao FROM leads l
     LEFT JOIN meetings m ON m.lead_id = l.id AND m.status <> 'cancelada'
     WHERE l.created_at >= $1 ORDER BY l.created_at DESC LIMIT 1000`, [t]);
  res.json(r.rows);
});

app.get("/api/admin/meetings", auth, async (req, res) => {
  const r = await pool.query(
    `SELECT m.slot, m.status, l.id AS lead_id, l.nome, l.whats, l.qtd, l.bairro, l.temperatura FROM meetings m
     JOIN leads l ON l.id = m.lead_id WHERE m.status <> 'cancelada' AND m.slot >= $1 ORDER BY m.slot`, [todayInTZ()]);
  res.json(r.rows);
});

app.patch("/api/admin/leads/:id", auth, async (req, res) => {
  const STATUS = ["novo", "agendado", "conversou", "fechou", "perdido"];
  const status = pick(req.body?.status, STATUS);
  const notas = str(req.body?.notas, 2000);
  if (!status && notas === null) return res.status(400).json({ erro: "Nada para atualizar." });
  await pool.query("UPDATE leads SET status=COALESCE($2,status), notas=COALESCE($3,notas) WHERE id=$1", [req.params.id, status, notas]);
  res.json({ ok: true });
});

app.get("/api/admin/export.csv", auth, async (req, res) => {
  const r = await pool.query(
    `SELECT l.created_at, l.nome, l.whats, l.temperatura, l.situacao, l.vencimento, l.qtd, l.bairro, l.tipo, l.quartos,
            l.status, m.slot AS reuniao, l.utm->>'utm_source' AS origem, l.utm->>'utm_campaign' AS campanha, l.utm->>'utm_content' AS criativo
     FROM leads l LEFT JOIN meetings m ON m.lead_id=l.id AND m.status<>'cancelada' ORDER BY l.created_at DESC`);
  const cols = Object.keys(r.rows[0] || { created_at: 0 });
  const esc = v => { if (v == null) return ""; const s = v instanceof Date ? v.toISOString() : String(v); return /[",;\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const csv = "\uFEFF" + [cols.join(";"), ...r.rows.map(row => cols.map(c => esc(row[c])).join(";"))].join("\n");
  res.set("Content-Type", "text/csv; charset=utf-8").set("Content-Disposition", 'attachment; filename="rendee-leads.csv"').send(csv);
});

app.get("/admin", auth, (req, res) => res.sendFile(path.join(__dirname, "admin.html")));
app.get("/health", async (req, res) => { await pool.query("SELECT 1"); res.send("ok"); });

// Página: procura em public/index.html e, se não achar, em index.html na raiz do projeto
const fs = require("fs");
const PAGE = [path.join(__dirname, "public", "index.html"), path.join(__dirname, "index.html")].find(f => fs.existsSync(f));
console.log(PAGE ? `Página encontrada em ${path.relative(__dirname, PAGE)}` : "ATENÇÃO: index.html não encontrado. Confira se a pasta public subiu pro GitHub.");
app.get(["/", "/index.html"], (req, res) => PAGE ? res.sendFile(PAGE) : res.status(404).send("Página não encontrada: suba o arquivo public/index.html."));
app.use(express.static(path.join(__dirname, "public"), { extensions: ["html"], maxAge: "5m" }));

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ erro: "Erro interno." });
});

migrate()
  .then(() => app.listen(PORT, () => console.log(`Rendee no ar na porta ${PORT}`)))
  .catch(e => { console.error("Falha ao preparar o banco:", e); process.exit(1); });
