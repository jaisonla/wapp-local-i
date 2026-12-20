/* Bateria do celular que roda o robô.
   O app "Bateria do Robô" (pasta app-bateria do repositório Wapp_LF), instalado no mesmo celular,
   manda a leitura para POST /bateria (de hora em hora e quando o carregador é ligado ou tirado).
   Aqui a leitura é guardada em dados/bateria.json, aparece no status_whatsapp e, quando uma regra
   dispara, o robô avisa pelo WhatsApp os números do campo "Notificar" do app. */
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { alertar } from './alerta.js';

const PASTA = process.env.PASTA_DADOS || 'dados';
const ARQ = path.join(PASTA, 'bateria.json');
const MAX_NOTIFICAR = 2;

let st = carregar();          // { ultima, anterior, notificar, alertas: { baixa, tomada, quente, silencio }, ultimoTeste }
let enviarFn = null, estadoWhats = null;

function carregar() {
  try { return { alertas: {}, notificar: [], ...JSON.parse(fs.readFileSync(ARQ, 'utf8')) }; }
  catch { return { ultima: null, anterior: null, notificar: [], alertas: {}, ultimoTeste: 0 }; }
}
function salvar() {
  try { fs.mkdirSync(PASTA, { recursive: true }); fs.writeFileSync(ARQ, JSON.stringify(st, null, 2)); }
  catch (e) { console.error('[bateria] não foi possível salvar:', e.message); }
}

export function iniciar({ enviar, estado }) {
  enviarFn = enviar; estadoWhats = estado;
  const t = setInterval(verificarSilencio, 15 * 60 * 1000);
  t.unref?.();
}

export const ativo = () => !!config.bateriaToken;

/* ---------- leitura recebida do app ---------- */
const TOMADAS = ['nenhuma', 'ac', 'usb', 'sem_fio', 'dock', 'desconhecida'];

function validar(c) {
  const nivel = Number(c.nivel);
  if (!Number.isFinite(nivel) || nivel < 0 || nivel > 100) throw new Error('Campo "nivel" deve ser um número de 0 a 100.');
  const temperatura = c.temperatura === undefined || c.temperatura === null ? null : Number(c.temperatura);
  if (temperatura !== null && (!Number.isFinite(temperatura) || temperatura < -30 || temperatura > 100)) throw new Error('Campo "temperatura" inválido.');
  const tomada = TOMADAS.includes(c.tomada) ? c.tomada : 'desconhecida';
  const curto = (v, n = 40) => (v === undefined || v === null ? null : String(v).slice(0, n));
  let notificar = null;
  if (c.notificar !== undefined) {
    if (!Array.isArray(c.notificar)) throw new Error('Campo "notificar" deve ser uma lista de números.');
    notificar = [...new Set(c.notificar.map(n => String(n).replace(/\D/g, '')).filter(Boolean))];
    if (notificar.length > MAX_NOTIFICAR) throw new Error(`No máximo ${MAX_NOTIFICAR} números em "notificar".`);
    for (const n of notificar) if (n.length < 10 || n.length > 13) throw new Error(`Número "${n}" inválido: use DDD + número (com ou sem 55).`);
  }
  let limite = null;
  if (c.limite !== undefined && c.limite !== null && c.limite !== '') {
    limite = Number(c.limite);
    if (!Number.isInteger(limite) || limite < 5 || limite > 95) throw new Error('Campo "limite" deve ser um número inteiro de 5 a 95 (%).');
  }
  return {
    limite,
    leitura: {
      nivel: Math.round(nivel),
      carregando: !!c.carregando,
      tomada,
      temperatura: temperatura === null ? null : Math.round(temperatura * 10) / 10,
      saude: curto(c.saude),
      motivo: curto(c.motivo),
      aparelho: curto(c.aparelho, 60),
      app: curto(c.app, 20),
      recebidaEm: new Date().toISOString()
    },
    notificar,
    teste: c.teste === true
  };
}

export async function receber(corpo) {
  const { leitura, notificar, teste, limite } = validar(corpo || {});
  st.anterior = st.ultima;
  st.ultima = leitura;
  if (notificar) st.notificar = notificar;
  if (limite !== null) st.limite = limite;
  const avisos = avaliar(st.anterior, leitura);
  salvar();

  for (const a of avisos) avisar(a).catch(() => {});      // alertas não seguram a resposta ao app

  const resposta = {
    recebido: true,
    robo: config.bateriaNome,
    whatsapp: estadoWhats?.status || null,
    notificar: destinos(),
    limite: limiteAtual(),
    alertas: avisos.map(a => a.tipo)
  };
  if (teste) resposta.teste = await mandarTeste(leitura);
  return resposta;
}

/* ---------- regras ---------- */
function avaliar(ant, l) {
  const out = [], al = st.alertas;
  const min = limiteAtual(), tmax = config.bateriaTempMax;

  // Voltou a dar notícia depois de um alerta de silêncio
  if (al.silencio) { al.silencio = false; out.push({ tipo: 'voltou', texto: `✅ ${config.bateriaNome}: o app da bateria voltou a dar notícia. ${resumoTexto(l)}` }); }

  // Bateria abaixo do limite e sem carregar (avisa uma vez; libera quando carrega ou volta a limite + 5)
  if (l.nivel < min && !l.carregando) {
    if (!al.baixa) { al.baixa = true; out.push({ tipo: 'baixa', texto: `🪫 ${config.bateriaNome}: bateria em ${l.nivel}% (abaixo de ${min}%) e fora da tomada. Coloque o celular para carregar.` }); }
  } else if (l.carregando || l.nivel >= min + 5) al.baixa = false;

  // Carregador tirado / colocado de volta
  const estavaNaTomada = ant ? ant.carregando || (ant.tomada !== 'nenhuma' && ant.tomada !== 'desconhecida') : null;
  const estaNaTomada = l.carregando || (l.tomada !== 'nenhuma' && l.tomada !== 'desconhecida');
  if (!config.bateriaAvisarTomada) al.tomada = false;
  else if (estavaNaTomada === true && !estaNaTomada) {
    if (!al.tomada) { al.tomada = true; out.push({ tipo: 'tomada', texto: `🔌 ${config.bateriaNome}: o celular saiu da tomada (bateria em ${l.nivel}%).` }); }
  } else if (estaNaTomada && al.tomada) {
    al.tomada = false; out.push({ tipo: 'tomada_ok', texto: `🔌 ${config.bateriaNome}: o celular voltou para a tomada (bateria em ${l.nivel}%).` });
  }

  // Temperatura alta (libera quando cai 3 °C abaixo do limite)
  if (tmax > 0 && l.temperatura !== null) {
    if (l.temperatura >= tmax) {
      if (!al.quente) { al.quente = true; out.push({ tipo: 'quente', texto: `🌡️ ${config.bateriaNome}: bateria a ${l.temperatura} °C (limite ${tmax} °C). Verifique ventilação e carregador.` }); }
    } else if (l.temperatura < tmax - 3) al.quente = false;
  }
  return config.bateriaAlerta ? out : [];
}

function verificarSilencio() {
  if (!config.bateriaAlerta || !st.ultima || st.alertas.silencio) return;
  const horas = (Date.now() - Date.parse(st.ultima.recebidaEm)) / 3600000;
  if (horas < config.bateriaSemNoticiaH) return;
  st.alertas.silencio = true; salvar();
  avisar({ tipo: 'silencio', texto: `❓ ${config.bateriaNome}: o app da bateria está há ${Math.floor(horas)} h sem mandar leitura. Última: ${resumoTexto(st.ultima)}` }).catch(() => {});
}

/* ---------- envio ---------- */
function limiteAtual() { return st.limite || config.bateriaMin; }
function destinos() { return st.notificar.length ? st.notificar : config.bateriaAvisar; }

async function avisar({ texto }) {
  const lista = destinos();
  if (!lista.length || !enviarFn) { await alertar(texto); return; }
  for (const para of lista) {
    try { await enviarFn({ para, texto }); }
    catch (e) { console.error(`[bateria] não foi possível avisar ${para}:`, e.message); await alertar(`${texto} (não foi pelo WhatsApp: ${e.message})`); }
  }
}

async function mandarTeste(l) {
  const lista = destinos();
  if (!lista.length) return { enviado: [], erros: ['Nenhum número em "Notificar".'] };
  if (Date.now() - (st.ultimoTeste || 0) < 2 * 60 * 1000) return { enviado: [], erros: ['Espere 2 minutos entre um teste e outro.'] };
  st.ultimoTeste = Date.now(); salvar();
  const texto = `🔋 ${config.bateriaNome}: teste do app da bateria. ${resumoTexto(l)}`;
  const enviado = [], erros = [];
  for (const para of lista) {
    try { await enviarFn({ para, texto }); enviado.push(para); }
    catch (e) { erros.push(`${para}: ${e.message}`); }
  }
  return { enviado, erros };
}

/* ---------- consulta ---------- */
const TOMADA_TXT = { nenhuma: 'fora da tomada', ac: 'na tomada', usb: 'no USB', sem_fio: 'no carregador sem fio', dock: 'na base', desconhecida: '' };

function resumoTexto(l) {
  if (!l) return 'sem leitura';
  const partes = [`${l.nivel}%`, l.carregando ? 'carregando' : TOMADA_TXT[l.tomada] || 'sem carregar'];
  if (l.temperatura !== null) partes.push(`${String(l.temperatura).replace('.', ',')} °C`);
  const hora = new Date(l.recebidaEm).toLocaleString('pt-BR', { timeZone: 'America/Porto_Velho', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  return `${partes.filter(Boolean).join(', ')} (${hora})`;
}

/** Resumo para o status_whatsapp. */
export function resumo() {
  if (!ativo()) return { configurada: false, como: 'Preencha BATERIA_TOKEN no .env e instale o app Bateria do Robô no celular.' };
  if (!st.ultima) return { configurada: true, leitura: null, aviso: 'Nenhuma leitura recebida do app ainda.' };
  const min = Math.round((Date.now() - Date.parse(st.ultima.recebidaEm)) / 60000);
  const ativos = Object.entries(st.alertas).filter(([, v]) => v).map(([k]) => k);
  return {
    configurada: true,
    resumo: resumoTexto(st.ultima),
    nivel: st.ultima.nivel, carregando: st.ultima.carregando, tomada: st.ultima.tomada,
    temperatura: st.ultima.temperatura, saude: st.ultima.saude, aparelho: st.ultima.aparelho,
    recebidaEm: st.ultima.recebidaEm, haMinutos: min,
    alertasLigados: config.bateriaAlerta, limite: limiteAtual(), notificar: destinos(), alertasAtivos: ativos
  };
}
