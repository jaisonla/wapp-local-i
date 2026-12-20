import 'dotenv/config';

const num = (v, d) => (v === undefined || v === '' ? d : Number(v));
const lista = v => (v || '').split(',').map(s => s.trim()).filter(Boolean);

export const config = {
  porta: num(process.env.PORT, 3000),
  apiToken: process.env.API_TOKEN || '',
  mcpSegredo: process.env.MCP_SEGREDO || '',
  painelUsuario: process.env.PAINEL_USUARIO || 'jaison',
  painelSenha: process.env.PAINEL_SENHA || '',
  numeroRobo: (process.env.NUMERO_ROBO || '').replace(/\D/g, ''),
  intervaloMin: num(process.env.INTERVALO_MIN_MS, 2500),
  intervaloMax: num(process.env.INTERVALO_MAX_MS, 6000),
  limiteDia: num(process.env.LIMITE_DIA, 200),
  destinosPermitidos: lista(process.env.DESTINOS_PERMITIDOS),
  exigirConhecido: /^(1|true|sim)$/i.test(process.env.EXIGIR_CONVERSA_EXISTENTE || ''),
  linkPainel: process.env.LINK_PAINEL || 'https://web.jaison.eng.br/conectar',
  githubToken: process.env.GITHUB_TOKEN || '',
  caixaSaida: (process.env.CAIXA_SAIDA || '').trim(),          // dono/repositório da caixa de saída
  caixaPasta: (process.env.CAIXA_PASTA || 'saida').replace(/^\/+|\/+$/g, ''),
  hostsArquivos: lista(process.env.HOSTS_ARQUIVOS),
  limiteArquivoMb: num(process.env.LIMITE_ARQUIVO_MB, 64),
  telegramToken: process.env.TELEGRAM_BOT_TOKEN || '',
  telegramChat: process.env.TELEGRAM_CHAT_ID || '',
  pastaSessao: process.env.PASTA_SESSAO || 'sessao',
  pastaLogs: process.env.PASTA_LOGS || 'logs',
  // Controle de gastos (opcional): grupo ouvido, transcrição pela Groq e nomes de quem lança
  grupoGastos: (process.env.GRUPO_GASTOS || '').trim(),
  groqKey: (process.env.GROQ_API_KEY || '').trim(),
  groqModelo: process.env.GROQ_MODELO || 'whisper-large-v3-turbo',
  audioMaxSeg: num(process.env.AUDIO_MAX_SEG, 120),
  gastosResponder: !/^(0|false|nao|não)$/i.test(process.env.GASTOS_RESPONDER || 'sim'),
  pessoasGastos: pessoas(process.env.PESSOAS_GASTOS),
  // Registro das mensagens de todas as conversas, para o Claude ler (ler_mensagens)
  mensagensGuardar: !/^(0|false|nao|não)$/i.test(process.env.MENSAGENS_GUARDAR || 'sim'),
  mensagensDias: Math.max(1, num(process.env.MENSAGENS_DIAS, 30)),
  mensagensIgnorar: lista(process.env.MENSAGENS_IGNORAR),
  // Áudios maiores que isto (segundos) não são transcritos pelo transcrever_audio
  audioMaxSegLeitura: num(process.env.AUDIO_MAX_SEG_LEITURA, 900),
  // Cota da Groq: minutos de áudio por dia (0 = sem limite) e acima de quantos minutos um pedido precisa de confirmação
  groqMinutosDia: num(process.env.GROQ_MINUTOS_DIA, 60),
  groqConfirmarMin: num(process.env.GROQ_CONFIRMAR_MIN, 10),
  // Bateria do celular: o app "Bateria do Robô" manda a leitura para POST /bateria
  bateriaToken: (process.env.BATERIA_TOKEN || '').trim(),
  bateriaNome: (process.env.BATERIA_NOME || 'Robô Jaison').trim(),
  bateriaAlerta: !/^(0|false|nao|não)$/i.test(process.env.BATERIA_ALERTA || 'sim'),
  bateriaAvisar: lista(process.env.BATERIA_AVISAR).map(n => n.replace(/\D/g, '')).filter(Boolean).slice(0, 2),
  bateriaMin: num(process.env.BATERIA_MIN, 25),            // o app pode mandar outro limite (campo "Avisar abaixo de")
  bateriaTempMax: num(process.env.BATERIA_TEMP_MAX, 0),      // 0 = sem aviso de temperatura
  bateriaAvisarTomada: /^(1|true|sim)$/i.test(process.env.BATERIA_AVISAR_TOMADA || 'nao'),
  bateriaSemNoticiaH: num(process.env.BATERIA_SEM_NOTICIA_H, 2)
};

/** "5569999990000=Jaison, 5569988887777=Simone" → Map(chave do número → nome). Ignora o nono dígito. */
function pessoas(v) {
  const m = new Map();
  for (const par of lista(v)) {
    const [n, ...nome] = par.split(/[=:]/);
    let d = (n || '').replace(/\D/g, '');
    if (d.length === 10 || d.length === 11) d = '55' + d;
    if (d.length >= 12 && nome.join('').trim()) m.set(d.slice(0, 4) + d.slice(-8), nome.join(':').trim());
  }
  return m;
}

export function validarConfig() {
  const faltando = [];
  if (config.apiToken.length < 24) faltando.push('API_TOKEN (mínimo 24 caracteres)');
  if (config.mcpSegredo.length < 24) faltando.push('MCP_SEGREDO (mínimo 24 caracteres)');
  if (config.painelSenha.length < 10) faltando.push('PAINEL_SENHA (mínimo 10 caracteres)');
  if (config.bateriaToken && config.bateriaToken.length < 24) faltando.push('BATERIA_TOKEN (mínimo 24 caracteres, ou deixe vazio para desligar)');
  if (faltando.length) {
    console.error('\nConfiguração incompleta no arquivo .env:\n - ' + faltando.join('\n - ') +
      '\nRode "npm run configurar" para gerar os segredos automaticamente.\n');
    process.exit(1);
  }
}
