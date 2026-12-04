// POST /api/lead — recebe o lead da LP Reforma BRC, cria/atualiza o card no Bitrix (funil 13)
// e avisa a Naiara no Telegram. Nenhum segredo fica no código: tudo vem de variáveis de ambiente.
//
// Envs:
//   TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID           -> aviso imediato
//   BITRIX_WEBHOOK                                 -> https://<portal>/rest/<user>/<token>/  (sem ele, só avisa no Telegram)
//   BITRIX_CATEGORY_ID   (padrão 13)
//   BITRIX_STAGE_ID      (opcional; se vazio, procura a etapa "Validação Estratégica" no funil)
//   BITRIX_RESPONSAVEL_ID(opcional; se vazio, usa o usuário dono do webhook)
//   BITRIX_CAMPO_ESTRATEGIA (opcional; se vazio, procura o campo "Estratégia de Atuação")

const ORIGENS_OK = [
  /^https:\/\/brc-reforma-tributaria[a-z0-9-]*\.vercel\.app$/,
  /^https:\/\/naiara-costa\.github\.io$/,
];
const ORIGEM_LP = "LP Reforma BRC";

function cors(req, res) {
  const o = req.headers.origin || "";
  if (ORIGENS_OK.some((r) => r.test(o))) {
    res.setHeader("Access-Control-Allow-Origin", o);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

async function lerCorpo(req) {
  if (req.body && typeof req.body === "object") return req.body;
  let raw = typeof req.body === "string" ? req.body : "";
  if (!raw) {
    raw = await new Promise((ok) => {
      let s = "";
      req.on("data", (c) => { s += c; if (s.length > 20000) req.destroy(); });
      req.on("end", () => ok(s));
      req.on("error", () => ok(""));
    });
  }
  try { return JSON.parse(raw || "{}"); } catch { return {}; }
}

const limpa = (v, max = 300) => String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const soDigitos = (s) => String(s || "").replace(/\D/g, "");

// ---------- Bitrix ----------
function bitrixBase() {
  const w = (process.env.BITRIX_WEBHOOK || "").trim();
  if (!w) return null;
  return w.endsWith("/") ? w : w + "/";
}
async function bx(metodo, params) {
  const r = await fetch(bitrixBase() + metodo + ".json", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params || {}),
  });
  const j = await r.json().catch(() => ({}));
  if (j.error) throw new Error(metodo + ": " + j.error + " " + (j.error_description || ""));
  return j.result;
}
const norm = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();

async function descobrirEtapa(cat) {
  if (process.env.BITRIX_STAGE_ID) return process.env.BITRIX_STAGE_ID;
  const etapas = await bx("crm.status.list", { filter: { ENTITY_ID: "DEAL_STAGE_" + cat } });
  const alvo = (etapas || []).find((e) => norm(e.NAME).includes("validacao estrategica"));
  return alvo ? alvo.STATUS_ID : null; // null = etapa inicial padrão do funil
}
async function descobrirCampoEstrategia() {
  if (process.env.BITRIX_CAMPO_ESTRATEGIA) return process.env.BITRIX_CAMPO_ESTRATEGIA;
  const campos = await bx("crm.deal.fields", {});
  for (const [cod, f] of Object.entries(campos || {})) {
    const rot = [f.title, f.formLabel, f.listLabel, f.filterLabel].map(norm).join(" | ");
    if (rot.includes("estrategia de atuacao")) return cod;
  }
  return null;
}
function responsavelPadrao() {
  if (process.env.BITRIX_RESPONSAVEL_ID) return Number(process.env.BITRIX_RESPONSAVEL_ID);
  const m = (process.env.BITRIX_WEBHOOK || "").match(/\/rest\/(\d+)\//);
  return m ? Number(m[1]) : undefined;
}

async function criarNoBitrix(d) {
  const cat = Number(process.env.BITRIX_CATEGORY_ID || 13);
  const responsavel = responsavelPadrao();
  const [etapa, campo] = await Promise.all([
    descobrirEtapa(cat).catch(() => null),
    descobrirCampoEstrategia().catch(() => null),
  ]);

  // contato: reaproveita por e-mail ou telefone
  let contatoId = null;
  try {
    const porEmail = d.email ? await bx("crm.contact.list", { filter: { EMAIL: d.email }, select: ["ID"] }) : [];
    contatoId = porEmail && porEmail[0] && porEmail[0].ID;
    if (!contatoId && d.whatsapp) {
      const tel = soDigitos(d.whatsapp);
      const dup = await bx("crm.duplicate.findbycomm", { entity_type: "CONTACT", type: "PHONE", values: [tel, "+55" + tel] });
      contatoId = dup && dup.CONTACT && dup.CONTACT[0];
    }
  } catch (_) {}
  if (!contatoId) {
    const partes = d.nome.split(/\s+/);
    contatoId = await bx("crm.contact.add", {
      fields: {
        NAME: partes[0], LAST_NAME: partes.slice(1).join(" "), POST: d.cargo,
        EMAIL: d.email ? [{ VALUE: d.email, VALUE_TYPE: "WORK" }] : undefined,
        PHONE: d.whatsapp ? [{ VALUE: d.whatsapp, VALUE_TYPE: "WORK" }] : undefined,
        SOURCE_ID: "WEB", SOURCE_DESCRIPTION: ORIGEM_LP, ASSIGNED_BY_ID: responsavel,
      },
    });
  }

  const estrategia = `${ORIGEM_LP} [${d.canal}] ${d.acao === "LIGAR" ? "PEDIU LIGAÇÃO (" + d.periodo + ")" : "via " + d.acao} | ${d.resumoCurto}${d.cargo ? " | " + d.cargo : ""}`.slice(0, 250);
  const comentario = [
    `<b>Lead da ${ORIGEM_LP}</b>`,
    `Empresa: ${esc(d.empresa)}`, `Cargo: ${esc(d.cargo || "-")}`,
    `E-mail: ${esc(d.email)}`, `WhatsApp: ${esc(d.whatsapp || "-")}`,
    `Resultado do teste: ${esc(d.resultado)}`,
    `Canal: ${esc(d.canal)}`,
    `Pedido: ${d.acao === "LIGAR" ? "quer que liguem (" + esc(d.periodo) + ")" : esc(d.acao)}`,
    d.pagina ? `Página: ${esc(d.pagina)}` : "",
  ].filter(Boolean).join("<br>");

  const fields = {
    TITLE: `${ORIGEM_LP} – ${d.empresa}`,
    CATEGORY_ID: cat,
    ASSIGNED_BY_ID: responsavel,
    CONTACT_ID: contatoId,
    SOURCE_ID: "WEB",
    SOURCE_DESCRIPTION: `${ORIGEM_LP} [${d.canal}]`,
    COMMENTS: comentario,
  };
  if (etapa) fields.STAGE_ID = etapa;
  if (campo) fields[campo] = estrategia;

  let dealId;
  const cardInformado = Number(soDigitos(d.card));
  if (cardInformado) {
    try {
      const existente = await bx("crm.deal.get", { id: cardInformado });
      const fechado = existente && /:(WON|LOSE)$|^(WON|LOSE)$/.test(String(existente.STAGE_ID || ""));
      if (existente && fechado) {
        // card antigo já realizado/descartado: abre card novo (oportunidade de ERP) e cita o antigo
        fields.COMMENTS = comentario + `<br>Card anterior: #${cardInformado} (${existente.STAGE_ID})`;
        if (existente.COMPANY_ID) fields.COMPANY_ID = existente.COMPANY_ID;
      } else if (existente && String(existente.CATEGORY_ID) === String(cat)) {
        const upd = { COMMENTS: (existente.COMMENTS ? existente.COMMENTS + "<br><br>" : "") + comentario };
        if (campo) upd[campo] = estrategia;
        await bx("crm.deal.update", { id: cardInformado, fields: upd });
        dealId = cardInformado;
      }
    } catch (_) {}
  }
  if (!dealId) dealId = await bx("crm.deal.add", { fields, params: { REGISTER_SONET_EVENT: "Y" } });

  if (responsavel) {
    const portal = new URL(bitrixBase()).origin;
    await bx("im.notify.system.add", {
      USER_ID: responsavel,
      MESSAGE: `🔥 Lead novo da ${ORIGEM_LP}: ${d.nome} (${d.empresa}). Contato imediato. [URL=${portal}/crm/deal/details/${dealId}/]Abrir card #${dealId}[/URL]`,
    }).catch(() => {});
  }
  return { dealId, etapaEncontrada: !!etapa, campoEncontrado: !!campo };
}

// ---------- Telegram ----------
async function avisarTelegram(d, bitrix) {
  const token = process.env.TELEGRAM_BOT_TOKEN, chat = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chat) return { enviado: false, motivo: "sem_config" };
  const tel = soDigitos(d.whatsapp);
  const wa = tel ? (tel.length <= 11 ? "55" + tel : tel) : "";
  const linhas = [
    d.acao === "LIGAR" ? `📞 <b>PEDIU LIGAÇÃO na ${ORIGEM_LP} (${esc(d.periodo)}). Perfil ${d.classe}</b>` :
    d.classe === "A" ? `🔥 <b>Lead PRIORITÁRIO na ${ORIGEM_LP}. Ligar agora</b>` :
    d.classe === "B" ? `🔔 <b>Lead novo na ${ORIGEM_LP} (aderente). Ligar hoje</b>` :
    `🔔 <b>Lead novo na ${ORIGEM_LP} (sem teste preenchido, qualificar na ligação)</b>`,
    "",
    `<b>${esc(d.nome)}</b>${d.cargo ? " · " + esc(d.cargo) : ""}`,
    `🏢 ${esc(d.empresa)}`,
    wa ? `📱 <a href="https://wa.me/${wa}">${esc(d.whatsapp)}</a>` : "📱 sem WhatsApp",
    `✉️ ${esc(d.email)}`,
    "",
    `📊 ${esc(d.resultado)}`,
    `📣 Canal: ${esc(d.canal)} · ação: ${esc(d.acao)}`,
  ];
  if (bitrix && bitrix.dealId) {
    const portal = new URL(bitrixBase()).origin;
    linhas.push("", `🗂 <a href="${portal}/crm/deal/details/${bitrix.dealId}/">Card #${bitrix.dealId} no Bitrix</a>`);
  } else if (bitrix && bitrix.erro) {
    linhas.push("", "⚠️ O card no Bitrix não foi criado. Confira a conexão.");
  }
  const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chat, text: linhas.join("\n"), parse_mode: "HTML", disable_web_page_preview: true }),
  });
  return { enviado: r.ok, status: r.status };
}

module.exports = async (req, res) => {
  cors(req, res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ ok: false, erro: "metodo" });

  const b = await lerCorpo(req);
  if (b.site) return res.status(200).json({ ok: true }); // honeypot: robô preencheu campo oculto

  const d = {
    nome: limpa(b.nome, 120), email: limpa(b.email, 160), empresa: limpa(b.empresa, 160),
    cargo: limpa(b.cargo, 120), whatsapp: limpa(b.whatsapp, 40), resultado: limpa(b.resultado, 600),
    resumoCurto: limpa(b.resumoCurto, 200) || "teste preenchido", card: limpa(b.card, 20), acao: ({ ligar: "LIGAR", agenda: "agenda", whatsapp: "WhatsApp" })[limpa(b.acao, 12)] || "form", periodo: limpa(b.periodo, 20),
    canal: limpa(b.canal, 60).replace(/[^\w:./-]/g, "") || "direto", pagina: limpa(b.pagina, 300),
  };
  // perfil (repete no servidor a regra da página)
  const q = b.perfil && typeof b.perfil === "object" ? b.perfil : null;
  d.classe = !q ? "?" :
    (q.func === "ate99" || ["ate39", "ate30", "31-39", "ate20", "20-40", "ate50"].includes(q.fat) || q.inv === "sem") ? "C" :
    q.fat === "40-50" ? "B" :
    (q.inv === "aprovado" || q.inv === "6m") ? "A" : "B";
  if (!d.nome || !d.empresa || !/^\S+@\S+\.\S+$/.test(d.email)) {
    return res.status(400).json({ ok: false, erro: "Preencha nome, e-mail e empresa." });
  }

  if (d.classe === "C") return res.status(200).json({ ok: true, card_id: null, perfil: "fora" });

  let bitrix = null;
  if (bitrixBase()) {
    try { bitrix = await criarNoBitrix(d); }
    catch (e) { bitrix = { erro: true }; console.error("bitrix_falhou", String(e.message).replace(/https?:\/\/\S+/g, "[url]")); }
  }
  let tg = { enviado: false };
  try { tg = await avisarTelegram(d, bitrix); } catch (e) { console.error("telegram_falhou"); }

  return res.status(200).json({
    ok: true,
    card_id: bitrix && bitrix.dealId ? bitrix.dealId : null,
    bitrix: bitrix ? (bitrix.erro ? "erro" : "ok") : "desligado",
    telegram: tg.enviado ? "ok" : "falhou",
  });
};
