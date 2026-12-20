/* Controle de quanto áudio foi mandado para a Groq por dia (fuso de Porto Velho), para não estourar a cota.
   Conta toda transcrição do robô: as automáticas do grupo e as pedidas pelo transcrever_audio.
   A Groq cobra no mínimo 10 s por áudio, então áudios curtos contam como 10 s.
   GROQ_MINUTOS_DIA=0 desliga o limite (só conta). Fica em dados/groq-uso.json. */
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

const ARQ = path.join(process.env.PASTA_DADOS || 'dados', 'groq-uso.json');
const hoje = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Porto_Velho' });

let uso = carregar();
function carregar() {
  try { const u = JSON.parse(fs.readFileSync(ARQ, 'utf8')); return u.dia === hoje() ? u : { dia: hoje(), seg: 0, audios: 0 }; }
  catch { return { dia: hoje(), seg: 0, audios: 0 }; }
}
function virarDia() { if (uso.dia !== hoje()) uso = { dia: hoje(), seg: 0, audios: 0 }; }
function salvar() {
  try { fs.mkdirSync(path.dirname(ARQ), { recursive: true }); fs.writeFileSync(ARQ, JSON.stringify(uso)); } catch {}
}

const minutos = s => Math.round(s / 6) / 10;          // 1 casa decimal
/** Segundos que a Groq vai cobrar: duração informada ou estimada pelo tamanho (opus de voz ≈ 2 KB/s), mínimo 10 s. */
export function segCobrados(seg, bytes) {
  const s = Number(seg) > 0 ? Number(seg) : Math.ceil((bytes || 0) / 2000);
  return Math.max(10, Math.ceil(s || 10));
}

export function usoHoje() {
  virarDia();
  const limite = config.groqMinutosDia;
  return {
    dia: uso.dia, audios: uso.audios, minutosUsados: minutos(uso.seg),
    limiteMinutos: limite || 'sem limite',
    minutosRestantes: limite ? Math.max(0, minutos(limite * 60 - uso.seg)) : null
  };
}

/** Lança erro se este áudio passar do limite do dia. */
export function verificar(seg) {
  virarDia();
  const limite = config.groqMinutosDia;
  if (!limite) return;
  if (uso.seg + seg > limite * 60) {
    const e = new Error(`Limite diário da Groq atingido: ${minutos(uso.seg)} de ${limite} min usados hoje; este áudio tem ${minutos(seg)} min. ` +
      'Tente amanhã ou aumente GROQ_MINUTOS_DIA no .env.');
    e.cota = true;
    throw e;
  }
}

export function registrar(seg) {
  virarDia();
  uso.seg += seg; uso.audios++;
  salvar();
}
