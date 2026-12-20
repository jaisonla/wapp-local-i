/* Registro das mensagens de todas as conversas e grupos do robô, para o Claude poder ler.
   Cada mensagem (texto, legenda de foto ou vídeo, nome de documento, localização, enquete, reação,
   edição, apagada) vira uma linha em dados/mensagens/AAAA-MM-DD.jsonl, um arquivo por dia no fuso
   de Porto Velho. Fotos, áudios e documentos não são baixados: fica só o tipo, a legenda e o nome.
   Arquivos com mais de MENSAGENS_DIAS dias são apagados sozinhos.

   Dos áudios fica também o necessário para baixar de novo (endereço e chave do arquivo no WhatsApp),
   para o Claude pedir a transcrição de um áudio específico (transcrever_audio) só quando precisar.

   Pensado para rodar num celular antigo: só texto, gravação em lote e leitura dia a dia,
   do mais recente para o mais antigo, parando quando já tem o que foi pedido. */
import fs from 'node:fs';
import path from 'node:path';
import { normalizeMessageContent, getContentType, downloadMediaMessage } from 'baileys';
import { config } from './config.js';
import * as agenda from './agenda.js';
import { foiEnviadaPeloScript } from './enviadas.js';
import { transcrever, transcricaoGastos } from './gastos.js';
import * as cota from './cotaGroq.js';

const FUSO = 'America/Porto_Velho';
const OFFSET = '-04:00';                          // Porto Velho não tem horário de verão
const MAX_TEXTO = 4000;
const PASTA = path.join(process.env.PASTA_DADOS || 'dados', 'mensagens');

export const ativo = () => config.mensagensGuardar;
if (ativo()) fs.mkdirSync(PASTA, { recursive: true });

/* ---------- datas ---------- */
const diaLocal = ms => new Date(ms).toLocaleDateString('en-CA', { timeZone: FUSO });
const horaLocal = ms => new Date(ms).toLocaleString('sv-SE', { timeZone: FUSO }).slice(0, 16);
const segundos = v => { const n = Number(v?.low ?? v ?? 0); return n > 1e12 ? Math.round(n / 1000) : n; };
const arquivoDoDia = dia => path.join(PASTA, dia + '.jsonl');

/** "2026-12-10" (dia inteiro no horário de Porto Velho) ou data e hora ISO → milissegundos. */
function lerData(v, fimDoDia = false) {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v).trim();
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(s)
    ? Date.parse(`${s}T${fimDoDia ? '23:59:59.999' : '00:00:00'}${OFFSET}`)
    : Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? s : s + OFFSET);
  if (!Number.isFinite(ms)) throw new Error(`Data inválida: "${s}". Use AAAA-MM-DD ou AAAA-MM-DDTHH:MM.`);
  return ms;
}

/* ---------- conversa e autor ---------- */
const numeroLimpo = jid => jid && jid.endsWith('@s.whatsapp.net') ? jid.split('@')[0].split(':')[0] : null;
const ignorar = id => !id || id === 'status@broadcast' || id.endsWith('@newsletter') || id.endsWith('@broadcast');

function idConversa(id) {
  if (!id) return id;
  const limpo = id.includes(':') && !id.endsWith('@g.us') ? id.replace(/:\d+@/, '@') : id;
  return agenda.porId(limpo)?.id || limpo;
}

function ignorada(id) {
  if (!config.mensagensIgnorar.length) return false;
  const r = agenda.porId(id), num = r?.numero || numeroLimpo(id);
  const nome = String(agenda.nomeDe(r) || '').toLowerCase();
  return config.mensagensIgnorar.some(x => x === id || (num && x.replace(/\D/g, '') === num) || (nome && x.toLowerCase() === nome));
}

function autorDe(m, sock) {
  const k = m.key || {};
  if (k.fromMe) return { autor: 'Robô (eu)', numero: numeroLimpo((sock?.user?.id || '').replace(/:\d+@/, '@')) || config.numeroRobo || null };
  const grupo = (k.remoteJid || '').endsWith('@g.us');
  const candidatos = grupo ? [k.participantAlt, k.participant, m.participant] : [k.remoteJidAlt, k.remoteJid];
  let numero = null;
  for (const c of candidatos.filter(Boolean)) { numero = numeroLimpo(c) || agenda.porId(c)?.numero || null; if (numero) break; }
  const r = numero ? agenda.porNumero(numero) : null;
  const nome = (r && (agenda.nomeManual(numero) || r.nomeAgenda)) || m.pushName || (r && agenda.nomeDe(r)) || (numero ? '+' + numero : 'Desconhecido');
  return { autor: nome, numero };
}

/* ---------- conteúdo ---------- */
const corta = s => { s = String(s || ''); return s.length > MAX_TEXTO ? s.slice(0, MAX_TEXTO) + '…' : s; };

function extrair(m) {
  const c = normalizeMessageContent(m.message);
  if (!c) return null;
  const tipo = getContentType(c);
  if (!tipo) return null;
  const v = c[tipo] || {};
  const respondendo = v.contextInfo?.stanzaId || null;
  const r = (t, extra = {}) => ({ tipo: t, respondendo, ...extra });
  switch (tipo) {
    case 'conversation': return r('texto', { texto: corta(c.conversation) });
    case 'extendedTextMessage': return r('texto', { texto: corta(v.text) });
    case 'imageMessage': return r('imagem', { texto: corta(v.caption) });
    case 'videoMessage': return r(v.gifPlayback ? 'gif' : 'video', { texto: corta(v.caption), duracaoSeg: v.seconds || undefined });
    case 'audioMessage': return r('audio', { duracaoSeg: v.seconds || undefined });
    case 'documentMessage': return r('documento', { texto: corta(v.caption), arquivo: v.fileName || undefined });
    case 'documentWithCaptionMessage': return extrair({ message: v.message });
    case 'stickerMessage': return r('figurinha');
    case 'locationMessage': case 'liveLocationMessage':
      return r('localizacao', { texto: corta([v.name, v.address].filter(Boolean).join(' – ')), lat: v.degreesLatitude, lon: v.degreesLongitude });
    case 'contactMessage': return r('contato', { texto: corta(v.displayName) });
    case 'contactsArrayMessage': return r('contato', { texto: corta((v.contacts || []).map(x => x.displayName).join(', ')) });
    case 'pollCreationMessage': case 'pollCreationMessageV2': case 'pollCreationMessageV3':
      return r('enquete', { texto: corta(`${v.name}: ${(v.options || []).map(o => o.optionName).join(' / ')}`) });
    case 'eventMessage': return r('evento', { texto: corta([v.name, v.description].filter(Boolean).join(' – ')) });
    case 'buttonsResponseMessage': return r('texto', { texto: corta(v.selectedDisplayText) });
    case 'listResponseMessage': return r('texto', { texto: corta(v.title) });
    case 'templateButtonReplyMessage': return r('texto', { texto: corta(v.selectedDisplayText) });
    case 'reactionMessage': return { tipo: 'reacao', alvo: v.key?.id || null, texto: v.text || '' };
    case 'protocolMessage': {
      if (v.editedMessage) {
        const e = normalizeMessageContent(v.editedMessage);
        const t = e?.conversation || e?.extendedTextMessage?.text || e?.imageMessage?.caption || e?.videoMessage?.caption || '';
        return { tipo: 'edicao', alvo: v.key?.id || null, texto: corta(t) };
      }
      if (v.type === 0) return { tipo: 'apagada', alvo: v.key?.id || null };
      return null;
    }
    default: return null;   // chaves de criptografia, avisos do sistema etc.
  }
}

/* ---------- áudio: o que é preciso para baixar de novo ---------- */
const b64 = v => !v ? undefined : (typeof v === 'string' ? v : Buffer.from(v).toString('base64'));
const deB64 = v => v ? Buffer.from(v, 'base64') : undefined;

function midiaDoAudio(m) {
  const a = normalizeMessageContent(m.message)?.audioMessage;
  if (!a || !a.mediaKey || !(a.directPath || a.url)) return null;
  const k = m.key || {};
  return {
    jid: k.remoteJid, fromMe: !!k.fromMe, participant: k.participant || undefined,
    url: a.url || undefined, directPath: a.directPath || undefined, mediaKey: b64(a.mediaKey),
    fileEncSha256: b64(a.fileEncSha256), fileSha256: b64(a.fileSha256),
    fileLength: a.fileLength ? Number(a.fileLength?.low ?? a.fileLength) : undefined,
    mimetype: a.mimetype || 'audio/ogg; codecs=opus', ptt: a.ptt || undefined
  };
}

function mensagemDoAudio(id, md) {
  return {
    key: { remoteJid: md.jid, id, fromMe: md.fromMe, ...(md.participant ? { participant: md.participant } : {}) },
    message: { audioMessage: { url: md.url, directPath: md.directPath, mediaKey: deB64(md.mediaKey),
      fileEncSha256: deB64(md.fileEncSha256), fileSha256: deB64(md.fileSha256), fileLength: md.fileLength,
      mimetype: md.mimetype, ptt: md.ptt } }
  };
}

/* ---------- gravação ---------- */
const vistos = new Set();
const ordemVistos = [];
function marcarVisto(id) {
  if (vistos.has(id)) return false;
  vistos.add(id); ordemVistos.push(id);
  while (ordemVistos.length > 20000) vistos.delete(ordemVistos.shift());
  return true;
}

(function carregarVistos() {
  if (!ativo()) return;
  const hoje = Date.now();
  for (const dia of [diaLocal(hoje - 86400000), diaLocal(hoje)]) {
    try {
      for (const l of fs.readFileSync(arquivoDoDia(dia), 'utf8').split('\n')) {
        if (!l) continue;
        try { const r = JSON.parse(l); if (r.id) marcarVisto(r.chat + '|' + r.id); } catch {}
      }
    } catch {}
  }
})();

function montar(m, sock) {
  const k = m.key || {};
  if (!k.id || ignorar(k.remoteJid)) return null;
  const chat = idConversa(k.remoteJid);
  if (ignorar(chat) || ignorada(chat)) return null;
  const conteudo = extrair(m);
  if (!conteudo) return null;
  const ts = segundos(m.messageTimestamp) || Math.round(Date.now() / 1000);
  if (Date.now() / 1000 - ts > config.mensagensDias * 86400) return null;
  if (!marcarVisto(chat + '|' + k.id)) return null;
  const reg = { id: k.id, chat, ts, ...autorDe(m, sock), ...(k.fromMe ? { deMim: true } : {}),
    ...(k.fromMe && foiEnviadaPeloScript(k.id) ? { peloRobo: true } : {}), ...conteudo };
  if (reg.tipo === 'audio') { const midia = midiaDoAudio(m); if (midia) reg.midia = midia; }
  for (const c of Object.keys(reg)) if (reg[c] === undefined || reg[c] === null || reg[c] === '') delete reg[c];
  return reg;
}

/** Grava um lote de mensagens do Baileys (messages.upsert ou sincronização inicial). Devolve quantas entraram. */
export function registrarLote(messages = [], sock, gravadas = null) {
  const porDia = new Map();
  for (const m of messages) {
    try {
      const reg = montar(m, sock);
      if (!reg) continue;
      const dia = diaLocal(reg.ts * 1000);
      if (!porDia.has(dia)) porDia.set(dia, []);
      porDia.get(dia).push(JSON.stringify(reg));
      if (gravadas) gravadas.push(reg);
    } catch (e) { console.error('[mensagens] mensagem ignorada:', e.message); }
  }
  let n = 0;
  for (const [dia, linhas] of porDia) {
    try { fs.appendFileSync(arquivoDoDia(dia), linhas.join('\n') + '\n'); n += linhas.length; }
    catch (e) { console.error('[mensagens] falha ao gravar:', e.message); }
  }
  return n;
}

/** Apaga os arquivos de dias mais antigos que MENSAGENS_DIAS. */
export function limpar() {
  if (!ativo()) return 0;
  const corte = diaLocal(Date.now() - config.mensagensDias * 86400000);
  let n = 0;
  for (const f of diasGuardados()) if (f < corte) { try { fs.unlinkSync(arquivoDoDia(f)); n++; } catch {} }
  return n;
}

function diasGuardados() {
  try { return fs.readdirSync(PASTA).filter(f => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).map(f => f.slice(0, 10)).sort(); }
  catch { return []; }
}

/* ---------- leitura ---------- */
/** Acha a conversa pedida sem precisar de conexão: id, número ou nome. */
export function resolverConversa(termo) {
  const p = String(termo || '').trim();
  if (!p) return { resolvido: false, erro: 'Informe a conversa: nome, número com DDD ou id.' };
  if (/@(g\.us|s\.whatsapp\.net|lid)$/.test(p)) {
    const r = agenda.porId(p);
    return { resolvido: true, conversa: r ? agenda.resumo(r) : { nome: p, tipo: p.endsWith('@g.us') ? 'grupo' : 'pessoa', id: p } };
  }
  const d = p.replace(/\D/g, '');
  if (/^[\d\s+().-]+$/.test(p)) {
    if (d.length < 8) return { resolvido: false, erro: `Número incompleto (${d.length} dígitos). Informe DDD + número.`, candidatos: d.length >= 4 ? agenda.buscar(d, { tipo: 'pessoa' }) : [] };
    const r = agenda.porNumero(d.length <= 11 ? '55' + d : d);
    if (r) return { resolvido: true, conversa: agenda.resumo(r) };
    const c = agenda.buscar(d, { tipo: 'pessoa', limite: 6 });
    return c.length === 1 ? { resolvido: true, conversa: c[0] } : { resolvido: false, erro: `Nenhuma conversa com o número ${p}.`, candidatos: c };
  }
  const c = agenda.buscar(p, { limite: 6 });
  if (!c.length) return { resolvido: false, erro: `Nenhuma conversa ou grupo encontrado para "${p}".`, candidatos: [] };
  const exatos = c.filter(x => x.semelhanca === 1);
  const fortes = c.filter(x => x.semelhanca >= 0.92);
  const unico = exatos.length === 1 ? exatos[0] : (!exatos.length && fortes.length === 1 && c.filter(x => x.semelhanca >= 0.75).length === 1 ? fortes[0] : null);
  if (!unico) return { resolvido: false, erro: `"${p}" não identifica uma única conversa. Escolha um dos candidatos e passe o id.`, candidatos: c };
  return { resolvido: true, conversa: unico };
}

/**
 * Lê mensagens guardadas, das mais recentes para as mais antigas, e devolve em ordem de conversa
 * (mais antiga primeiro). Sem `conversa`, lê de todas as conversas.
 */
export function lerMensagens({ conversa, desde, ate, horas, busca, limite = 50 } = {}) {
  if (!ativo()) return { erro: 'O registro de mensagens está desligado (MENSAGENS_GUARDAR=nao no .env).' };
  let alvo = null;
  if (conversa) {
    const r = resolverConversa(conversa);
    if (!r.resolvido) return r;
    alvo = r.conversa;
  }
  let ini = lerData(desde), fim = lerData(ate, true);
  if (horas) ini = Math.max(ini || 0, Date.now() - Number(horas) * 3600000);
  if (!alvo && ini === null && fim === null) ini = Date.now() - 24 * 3600000;   // sem conversa: últimas 24 h
  if (ini !== null && fim !== null && ini > fim) return { erro: '"desde" é depois de "ate".' };
  const q = busca ? agenda.normalizar(busca) : null;
  const idsAlvo = alvo ? new Set([alvo.id, agenda.porId(alvo.id)?.lid].filter(Boolean)) : null;

  const dias = diasGuardados().filter(d => (ini === null || d >= diaLocal(ini)) && (fim === null || d <= diaLocal(fim))).reverse();
  const base = [], mods = new Map(), ids = new Set();
  let diasLidos = 0;
  for (const dia of dias) {
    diasLidos++;
    let linhas = [];
    try { linhas = fs.readFileSync(arquivoDoDia(dia), 'utf8').split('\n'); } catch { continue; }
    const doDia = [];
    for (const l of linhas) {
      if (!l) continue;
      let r; try { r = JSON.parse(l); } catch { continue; }
      const chat = idConversa(r.chat);
      if (idsAlvo && !idsAlvo.has(chat) && !idsAlvo.has(r.chat)) continue;
      r.chat = chat;
      if (r.alvo) { if (!mods.has(r.alvo)) mods.set(r.alvo, []); mods.get(r.alvo).push(r); continue; }
      const ms = r.ts * 1000;
      if ((ini !== null && ms < ini) || (fim !== null && ms > fim)) continue;
      if (ids.has(chat + '|' + r.id)) continue;
      ids.add(chat + '|' + r.id);
      doDia.push(r);
    }
    base.push(...doDia.reverse());
    if (!q && base.length >= limite) break;
  }

  // aplica edições, exclusões e reações
  for (const r of base) {
    for (const x of (mods.get(r.id) || []).sort((a, b) => a.ts - b.ts)) {
      if (x.tipo === 'edicao') { r.textoOriginal ??= r.texto; r.texto = x.texto; r.editada = true; }
      else if (x.tipo === 'apagada') r.apagada = true;
      else if (x.tipo === 'transcricao') r.transcricao = x.texto;
      else if (x.tipo === 'reacao') {
        r.reacoes = (r.reacoes || []).filter(y => y.autor !== x.autor);
        if (x.texto) r.reacoes.push({ autor: x.autor, emoji: x.texto });
        if (!r.reacoes.length) delete r.reacoes;
      }
    }
  }

  let lista = q ? base.filter(r => agenda.normalizar([r.texto, r.textoOriginal, r.arquivo, r.autor].join(' ')).includes(q)) : base;
  const total = lista.length;
  lista = lista.slice(0, limite).reverse();
  const nomes = new Map();
  const nomeConversa = id => { if (!nomes.has(id)) nomes.set(id, agenda.nomeDe(agenda.porId(id)) || id); return nomes.get(id); };

  return {
    conversa: alvo,
    periodo: { desde: ini ? horaLocal(ini) : 'início do registro', ate: fim ? horaLocal(fim) : 'agora', fuso: FUSO },
    guardadasDesde: diasGuardados()[0] || null,
    total, devolvidas: lista.length, maisAntigasNaoDevolvidas: total > lista.length || (!q && diasLidos < dias.length),
    mensagens: lista.map(r => {
      const { chat, ts, alvo: _, midia, ...resto } = r;
      if (resto.tipo === 'audio' && !resto.transcricao && midia && !resto.apagada) resto.podeTranscrever = true;
      return { ...(alvo ? {} : { conversa: nomeConversa(chat), conversaId: chat }), quando: horaLocal(ts * 1000), ...resto };
    })
  };
}

/* ---------- transcrição sob demanda ---------- */
let sockAtual = null;
let filaTranscricao = Promise.resolve();

/** Acha os registros de áudio pelos ids, com a transcrição já feita, se houver. */
function acharAudios(ids, idsAlvo) {
  const faltam = new Set(ids), achados = new Map(), feitas = new Map();
  for (const dia of diasGuardados().reverse()) {
    let linhas = [];
    try { linhas = fs.readFileSync(arquivoDoDia(dia), 'utf8').split('\n'); } catch { continue; }
    for (const l of linhas) {
      if (!l || !ids.some(id => l.includes(id))) continue;
      let r; try { r = JSON.parse(l); } catch { continue; }
      const chat = idConversa(r.chat);
      if (idsAlvo && !idsAlvo.has(chat) && !idsAlvo.has(r.chat)) continue;
      if (r.tipo === 'transcricao' && ids.includes(r.alvo)) feitas.set(r.alvo, r.texto);
      else if (!r.alvo && faltam.has(r.id)) { achados.set(r.id, { ...r, chat }); faltam.delete(r.id); }
    }
    if (!faltam.size) break;
  }
  return { achados, feitas };
}

async function transcreverUm(id, r, feita) {
  const base = { id, quando: horaLocal(r.ts * 1000), autor: r.autor, conversa: agenda.nomeDe(agenda.porId(r.chat)) || r.chat, duracaoSeg: r.duracaoSeg };
  if (r.tipo !== 'audio') return { ...base, erro: `A mensagem é do tipo "${r.tipo}", não é áudio.` };
  if (feita) return { ...base, transcricao: feita, fonte: 'já transcrito antes' };
  const doGrupo = transcricaoGastos(id);
  if (doGrupo) return { ...base, transcricao: doGrupo, fonte: 'grupo de gastos' };
  if (!r.midia) return { ...base, erro: 'Este áudio chegou antes da versão que guarda o necessário para baixar de novo. Só os áudios novos podem ser transcritos.' };
  if (r.duracaoSeg && r.duracaoSeg > config.audioMaxSegLeitura) return { ...base, erro: `Áudio com ${r.duracaoSeg} s, acima do limite de ${config.audioMaxSegLeitura} s (AUDIO_MAX_SEG_LEITURA).` };
  if (!config.groqKey) return { ...base, erro: 'GROQ_API_KEY não está configurada no .env do robô.' };
  if (!sockAtual) return { ...base, erro: 'O WhatsApp do robô ainda não conectou. Tente de novo em instantes.' };
  try { cota.verificar(cota.segCobrados(r.duracaoSeg)); } catch (e) { return { ...base, erro: e.message }; }
  try {
    const msg = mensagemDoAudio(id, r.midia);
    const buffer = await downloadMediaMessage(msg, 'buffer', {}, { reuploadRequest: sockAtual.updateMediaMessage, logger: console });
    const texto = await transcrever(buffer, r.midia.mimetype, 'Conversa de WhatsApp em português do Brasil.', { seg: r.duracaoSeg });
    if (!texto) return { ...base, erro: 'A transcrição voltou vazia (áudio sem fala?).' };
    const linha = { id: 'transcricao:' + id, alvo: id, chat: r.chat, ts: Math.round(Date.now() / 1000), tipo: 'transcricao', texto: corta(texto) };
    fs.appendFileSync(arquivoDoDia(diaLocal(Date.now())), JSON.stringify(linha) + '\n');
    return { ...base, transcricao: linha.texto, fonte: 'transcrito agora' };
  } catch (e) {
    const s = e?.output?.statusCode || e?.status;
    return { ...base, erro: (s === 404 || s === 410) ? 'O WhatsApp não tem mais este áudio para baixar (apagado ou antigo demais).' : 'Não consegui baixar ou transcrever: ' + (e.message || e) };
  }
}

/**
 * Transcreve áudios pelo id (os ids que ler_mensagens devolve), um por vez, pela Groq.
 * Guarda o texto para que ler_mensagens já traga a transcrição nas próximas leituras.
 */
export function transcreverAudios({ ids, conversa, confirmar = false } = {}) {
  if (!ativo()) return Promise.resolve({ erro: 'O registro de mensagens está desligado (MENSAGENS_GUARDAR=nao no .env).' });
  ids = [...new Set((ids || []).map(String).map(s => s.trim()).filter(Boolean))];
  if (!ids.length) return Promise.resolve({ erro: 'Informe os ids dos áudios (campo id do ler_mensagens).' });
  let idsAlvo = null;
  if (conversa) {
    const c = resolverConversa(conversa);
    if (!c.resolvido) return Promise.resolve(c);
    idsAlvo = new Set([c.conversa.id, agenda.porId(c.conversa.id)?.lid].filter(Boolean));
  }
  const tarefa = filaTranscricao.then(async () => {
    const { achados, feitas } = acharAudios(ids, idsAlvo);
    // Custo previsto na Groq (só os que ainda não foram transcritos). Acima de GROQ_CONFIRMAR_MIN, pede confirmação.
    const vaoParaGroq = ids.map(id => achados.get(id)).filter(r => r && r.tipo === 'audio' && r.midia && !feitas.has(r.id) && !r.apagada);
    const previstoSeg = vaoParaGroq.reduce((s, r) => s + cota.segCobrados(r.duracaoSeg), 0);
    const uso = cota.usoHoje();
    if (!confirmar && config.groqConfirmarMin && previstoSeg > config.groqConfirmarMin * 60) {
      return {
        precisaConfirmar: true,
        minutosPrevistos: Math.round(previstoSeg / 6) / 10,
        groqHoje: uso,
        aviso: `Estes ${vaoParaGroq.length} áudios somam uns ${Math.round(previstoSeg / 6) / 10} min na Groq (acima de ${config.groqConfirmarMin} min). ` +
          'Confirme com o usuário e chame de novo com confirmar=true, ou escolha menos áudios.',
        audios: vaoParaGroq.map(r => ({ id: r.id, quando: horaLocal(r.ts * 1000), autor: r.autor, duracaoSeg: r.duracaoSeg }))
      };
    }
    const audios = [];
    for (const id of ids) {
      const r = achados.get(id);
      audios.push(r ? await transcreverUm(id, r, feitas.get(id)) : { id, erro: 'Mensagem não encontrada nas mensagens guardadas' + (conversa ? ' desta conversa.' : '.') });
    }
    return { audios, groqHoje: cota.usoHoje() };
  });
  filaTranscricao = tarefa.catch(() => {});
  return tarefa;
}

/* ---------- carregar histórico antigo do celular (sob demanda) ---------- */
// Pede ao celular principal mensagens anteriores à mais antiga guardada de uma conversa (fetchMessageHistory do Baileys).
// A resposta chega pelo evento messaging-history.set; aqui só esperamos por ela. Áudios vêm só marcados:
// nada é mandado para a Groq (para transcrever, use transcrever_audio com os ids escolhidos).
const esperas = new Set();
let carregando = false;
const POR_PEDIDO = 50, MAX_TOTAL = 200, ESPERA_MS = 30000;

function avisarEsperas(messages, novas) {
  if (!esperas.size) return;
  for (const w of esperas) {
    const brutas = messages.filter(m => { const j = m.key?.remoteJid; return j && (w.ids.has(j) || w.ids.has(idConversa(j))); });
    if (!brutas.length) continue;
    w.brutas.push(...brutas);
    w.novas.push(...novas.filter(r => w.ids.has(r.chat) || w.ids.has(idConversa(r.chat))));
    clearTimeout(w.timer);
    w.timer = setTimeout(w.fim, 2500);          // o celular pode mandar em mais de um pedaço
  }
}

function esperarResposta(ids) {
  return new Promise(resolve => {
    const w = { ids, brutas: [], novas: [] };
    w.fim = () => { esperas.delete(w); clearTimeout(w.timer); clearTimeout(w.limite); resolve(w); };
    w.limite = setTimeout(w.fim, ESPERA_MS);
    esperas.add(w);
  });
}

/** Mensagem mais antiga guardada da conversa (precisa de uma para pedir as anteriores). */
function maisAntigaGuardada(ids) {
  for (const dia of diasGuardados()) {
    let linhas = [];
    try { linhas = fs.readFileSync(arquivoDoDia(dia), 'utf8').split('\n'); } catch { continue; }
    let menor = null;
    for (const l of linhas) {
      if (!l) continue;
      let r; try { r = JSON.parse(l); } catch { continue; }
      if (r.alvo || !r.id || !r.ts || (!ids.has(r.chat) && !ids.has(idConversa(r.chat)))) continue;
      for (const id of [r.id]) marcarVisto(idConversa(r.chat) + '|' + id);
      if (!menor || r.ts < menor.ts) menor = r;
    }
    if (menor) {
      // marca como vistas as dos dias seguintes também, para não gravar repetido
      for (const d of diasGuardados().filter(x => x > dia)) {
        try {
          for (const l of fs.readFileSync(arquivoDoDia(d), 'utf8').split('\n')) {
            if (!l) continue;
            try { const r = JSON.parse(l); if (!r.alvo && r.id && (ids.has(r.chat) || ids.has(idConversa(r.chat)))) marcarVisto(idConversa(r.chat) + '|' + r.id); } catch {}
          }
        } catch {}
      }
      return menor;
    }
  }
  return null;
}

export async function carregarHistorico({ conversa, quantidade = 50 } = {}) {
  if (!ativo()) return { erro: 'O registro de mensagens está desligado (MENSAGENS_GUARDAR=nao no .env).' };
  if (!sockAtual?.user || typeof sockAtual.fetchMessageHistory !== 'function') return { erro: 'O WhatsApp do robô não está conectado.' };
  if (carregando) return { erro: 'Já existe um carregamento em andamento. Espere terminar.' };
  const c = resolverConversa(conversa);
  if (!c.resolvido) return c;
  const alvo = c.conversa;
  const ids = new Set([alvo.id, agenda.porId(alvo.id)?.lid].filter(Boolean));
  quantidade = Math.max(1, Math.min(MAX_TOTAL, Math.round(Number(quantidade) || 50)));

  const inicio = maisAntigaGuardada(ids);
  if (!inicio) return { erro: `Não há nenhuma mensagem guardada de "${alvo.nome || alvo.id}". O WhatsApp só entrega o histórico anterior a uma mensagem conhecida: espere chegar (ou mande) uma mensagem nessa conversa e tente de novo.` };

  carregando = true;
  const novas = [];
  let ref = { key: { remoteJid: inicio.chat, fromMe: !!inicio.deMim, id: inicio.id }, ts: inicio.ts };
  let pedidos = 0, recebidas = 0, antigasDemais = 0, motivoFim = 'quantidade pedida atingida';
  const corte = Date.now() / 1000 - config.mensagensDias * 86400;
  try {
    while (novas.length < quantidade) {
      const n = Math.min(POR_PEDIDO, quantidade - novas.length);
      const espera = esperarResposta(ids);
      pedidos++;
      await sockAtual.fetchMessageHistory(n, ref.key, ref.ts * 1000);
      const w = await espera;
      if (!w.brutas.length) { motivoFim = pedidos === 1 ? 'o celular principal não respondeu (precisa estar ligado e com internet)' : 'o celular parou de responder'; break; }
      recebidas += w.brutas.length;
      novas.push(...w.novas);
      let menor = null;
      for (const m of w.brutas) {
        const ts = segundos(m.messageTimestamp);
        if (ts && ts < corte) antigasDemais++;
        if (ts && m.key?.id && (!menor || ts < menor.ts)) menor = { key: { remoteJid: m.key.remoteJid, fromMe: !!m.key.fromMe, id: m.key.id }, ts };
      }
      if (!menor || menor.ts >= ref.ts) { motivoFim = 'chegou ao início da conversa'; break; }
      if (w.brutas.length < n) { motivoFim = 'chegou ao início da conversa (ou ao que o celular guarda)'; break; }
      if (menor.ts < corte) { motivoFim = `chegou ao limite de ${config.mensagensDias} dias que o robô guarda (MENSAGENS_DIAS)`; break; }
      ref = menor;
      await new Promise(r => setTimeout(r, 3000));
    }
  } catch (e) {
    motivoFim = 'erro ao pedir ao WhatsApp: ' + (e.message || e);
  } finally { carregando = false; }

  return { conversa: alvo, ...resumoCarregadas(novas), pedidos, recebidasDoCelular: recebidas,
    ...(antigasDemais ? { naoGuardadas: `${antigasDemais} com mais de ${config.mensagensDias} dias (MENSAGENS_DIAS) não foram guardadas` } : {}),
    fim: motivoFim,
    proximo: novas.length ? 'Leia com ler_mensagens (conversa e desde). Áudios não foram transcritos: escolha os ids e use transcrever_audio (gasta a cota da Groq).' : undefined };
}

function resumoCarregadas(novas) {
  const base = novas.filter(r => !r.alvo);
  if (!base.length) return { guardadas: 0 };
  const ts = base.map(r => r.ts).sort((a, b) => a - b);
  const porTipo = {};
  for (const r of base) porTipo[r.tipo] = (porTipo[r.tipo] || 0) + 1;
  const audios = base.filter(r => r.tipo === 'audio').sort((a, b) => a.ts - b.ts);
  const seg = audios.reduce((s, r) => s + (r.duracaoSeg || 0), 0);
  return {
    guardadas: base.length,
    periodo: { de: horaLocal(ts[0] * 1000), ate: horaLocal(ts[ts.length - 1] * 1000) },
    porTipo,
    ...(audios.length ? { audios: {
      quantidade: audios.length,
      minutosTotal: Math.round(seg / 6) / 10,
      maiorSeg: Math.max(...audios.map(r => r.duracaoSeg || 0)),
      transcritos: 0,
      lista: audios.slice(0, 40).map(r => ({ id: r.id, quando: horaLocal(r.ts * 1000), autor: r.autor, duracaoSeg: r.duracaoSeg }))
    } } : {})
  };
}

export const contagem = () => ({ ativo: ativo(), dias: diasGuardados().length, desde: diasGuardados()[0] || null });

/* ---------- ligação com o socket ---------- */
export function ouvir(sock) {
  if (!ativo()) return;
  sockAtual = sock;
  sock.ev.on('messages.upsert', ({ messages = [] }) => registrarLote(messages, sock));
  sock.ev.on('messaging-history.set', ({ messages = [] }) => {
    const gravadas = [];
    const n = registrarLote(messages, sock, gravadas);
    avisarEsperas(messages, gravadas);
    if (n) console.log(`[mensagens] sincronização: ${n} mensagens antigas guardadas`);
  });
}

if (ativo()) {
  const n = limpar();
  if (n) console.log(`[mensagens] ${n} arquivos com mais de ${config.mensagensDias} dias apagados`);
  setInterval(limpar, 6 * 3600000).unref();
  console.log(`[mensagens] guardando mensagens de todas as conversas por ${config.mensagensDias} dias em ${PASTA}`);
}
