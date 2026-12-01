/**
 * Webhook do WhatsApp (Vercel Function). Endereço: https://SEU-APP.vercel.app/api/whatsapp
 * GET  → verificação da Meta ao cadastrar o webhook
 * POST → mensagens recebidas; o bot responde pela API oficial do WhatsApp
 * Variáveis de ambiente: veja o README (seção "Bot do WhatsApp").
 */
import { BotServer, extractMessages, failedStatuses, validSignature, verifyHandshake, type BotEnv } from '../src/bot/whatsapp.js';

declare const process: { env: Record<string, string | undefined> };

function env(): BotEnv {
  const e = process.env;
  return {
    supabaseUrl: e.SUPABASE_URL || e.VITE_SUPABASE_URL || '',
    supabaseAnonKey: e.SUPABASE_ANON_KEY || e.VITE_SUPABASE_ANON_KEY || '',
    botSecret: e.BOT_SECRET || '',
    whatsappToken: e.WHATSAPP_TOKEN || '',
    appSecret: e.WHATSAPP_APP_SECRET || '',
    verifyToken: e.WHATSAPP_VERIFY_TOKEN || '',
    phoneNumberId: e.WHATSAPP_PHONE_NUMBER_ID,
    apiVersion: e.WHATSAPP_API_VERSION
  };
}

export function GET(request: Request): Response {
  return verifyHandshake(new URL(request.url), env().verifyToken);
}

export async function POST(request: Request): Promise<Response> {
  const cfg = env();
  const raw = await request.text();
  if (!(await validSignature(raw, request.headers.get('x-hub-signature-256'), cfg.appSecret))) {
    return new Response('Assinatura inválida', { status: 401 });
  }
  const missing = (['supabaseUrl', 'supabaseAnonKey', 'botSecret', 'whatsappToken'] as const).filter(k => !cfg[k]);
  if (missing.length) {
    console.error('[bot] faltam variáveis de ambiente:', missing.join(', '));
    return new Response('ok'); // responde 200 para a Meta não ficar reenviando
  }

  let body: unknown;
  try { body = JSON.parse(raw); } catch { return new Response('JSON inválido', { status: 400 }); }

  for (const f of failedStatuses(body)) console.error('[bot] a Meta não entregou a resposta para', f.to, JSON.stringify(f.errors));

  const bot = new BotServer(cfg);
  for (const msg of extractMessages(body)) {
    try {
      const reply = await bot.handle(msg);
      if (reply) await bot.send(msg.from, reply, msg.phoneNumberId);
    } catch (e) {
      console.error('[bot] erro ao processar mensagem', String(e));
      try { await bot.send(msg.from, '❌ Deu um erro aqui. Tenta de novo em instantes.', msg.phoneNumberId); } catch { /* sem rede */ }
    }
  }
  return new Response('ok');
}
