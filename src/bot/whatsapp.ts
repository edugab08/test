/**
 * Conversa com o WhatsApp (API oficial da Meta) e com o Supabase, e liga isso ao bot.
 * Usado pelo servidor em api/whatsapp.ts. Tudo que vem de fora entra aqui como parâmetro
 * (configuração e fetch), para dar para testar sem rede.
 */
import type { Data, Member, TableName } from '../domain/types.js';
import { isoDate, monthStart } from '../domain/dates.js';
import { HELP, nowIn, respond, type Action } from './bot.js';

export interface BotEnv {
  supabaseUrl: string;
  supabaseAnonKey: string;
  botSecret: string;
  whatsappToken: string;
  /** App Secret do app na Meta: confere que a mensagem veio mesmo do WhatsApp */
  appSecret: string;
  verifyToken: string;
  phoneNumberId?: string;
  apiVersion?: string;
  fetch?: typeof fetch;
}

export interface IncomingText { id: string; from: string; text: string | null; type: string; phoneNumberId?: string }

/** Confere o cabeçalho X-Hub-Signature-256 (HMAC-SHA256 do corpo com o App Secret). */
export async function validSignature(rawBody: string, header: string | null, appSecret: string): Promise<boolean> {
  if (!header || !appSecret || !header.startsWith('sha256=')) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(appSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(rawBody)));
  const expected = Array.from(mac, b => b.toString(16).padStart(2, '0')).join('');
  const got = header.slice(7).toLowerCase();
  if (got.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

/** Tira as mensagens recebidas do corpo do webhook (ignora avisos de entrega/leitura). */
export function extractMessages(body: unknown): IncomingText[] {
  const out: IncomingText[] = [];
  const entries = (body as { entry?: unknown[] })?.entry ?? [];
  for (const e of entries as { changes?: { value?: Record<string, unknown> }[] }[]) {
    for (const ch of e.changes ?? []) {
      const v = ch.value ?? {};
      const phoneNumberId = (v.metadata as { phone_number_id?: string } | undefined)?.phone_number_id;
      for (const m of (v.messages as Record<string, unknown>[] | undefined) ?? []) {
        if (typeof m.id !== 'string' || typeof m.from !== 'string') continue;
        const text = m.type === 'text' ? String((m.text as { body?: string })?.body ?? '') : null;
        out.push({ id: m.id, from: m.from.replace(/\D/g, ''), text, type: String(m.type), phoneNumberId });
      }
    }
  }
  return out;
}

/** Avisos de entrega que falharam (a Meta aceita o envio e só depois avisa que não entregou). */
export function failedStatuses(body: unknown): { to: string; errors: unknown }[] {
  const out: { to: string; errors: unknown }[] = [];
  for (const e of ((body as { entry?: unknown[] })?.entry ?? []) as { changes?: { value?: Record<string, unknown> }[] }[]) {
    for (const ch of e.changes ?? []) {
      for (const st of ((ch.value?.statuses as Record<string, unknown>[] | undefined) ?? [])) {
        if (st.status === 'failed') {
          const to = String(st.recipient_id ?? '');
          out.push({ to: to.slice(0, 4) + '…' + to.slice(-4), errors: st.errors });
        }
      }
    }
  }
  return out;
}

/** Resposta ao "aperto de mão" que a Meta faz ao cadastrar o webhook. */
export function verifyHandshake(url: URL, verifyToken: string): Response {
  const ok = url.searchParams.get('hub.mode') === 'subscribe' && !!verifyToken && url.searchParams.get('hub.verify_token') === verifyToken;
  return ok ? new Response(url.searchParams.get('hub.challenge') ?? '', { status: 200 }) : new Response('Token inválido', { status: 403 });
}

const NUMERIC: Partial<Record<TableName, string[]>> = {
  transactions: ['amount'], recurring: ['amount'], settlements: ['amount'], cards: ['limit_amount'],
  wallets: ['base_balance', 'rate'], goals: ['target'], categories: ['budget']
};
function normalize(data: Data): Data {
  const d = data as unknown as Record<string, unknown>;
  (Object.keys(NUMERIC) as TableName[]).forEach(t => {
    d[t] = ((d[t] as Record<string, unknown>[]) ?? []).map(r => {
      const x = { ...r };
      NUMERIC[t]!.forEach(k => { if (x[k] !== null && x[k] !== undefined) x[k] = Number(x[k]); });
      return x;
    });
  });
  return data;
}

/**
 * Celular brasileiro: o WhatsApp entrega o remetente sem o 9º dígito (55 42 8434-5645),
 * mas para responder (e na lista de números de teste da Meta) vale o número com o 9.
 * Fixos começam com 2 a 5 e ficam como estão.
 */
export function replyNumber(from: string): string {
  return /^55\d{2}[6-9]\d{7}$/.test(from) ? from.slice(0, 4) + '9' + from.slice(4) : from;
}

export class BotServer {
  private f: typeof fetch;
  constructor(private env: BotEnv) { this.f = env.fetch ?? fetch; }

  private async rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    const r = await this.f(`${this.env.supabaseUrl.replace(/\/$/, '')}/rest/v1/rpc/${fn}`, {
      method: 'POST',
      headers: { apikey: this.env.supabaseAnonKey, Authorization: `Bearer ${this.env.supabaseAnonKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_secret: this.env.botSecret, ...args })
    });
    const body = await r.text();
    if (!r.ok) {
      let msg = body;
      try { msg = JSON.parse(body).message ?? body; } catch { /* texto puro */ }
      throw new Error(`${fn}: ${msg}`);
    }
    return (body ? JSON.parse(body) : null) as T;
  }

  async send(to: string, text: string, phoneNumberId?: string) {
    const id = phoneNumberId || this.env.phoneNumberId;
    const r = await this.f(`https://graph.facebook.com/${this.env.apiVersion || 'v23.0'}/${id}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.env.whatsappToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to: replyNumber(to), type: 'text', text: { body: text.slice(0, 4000), preview_url: false } })
    });
    if (!r.ok) throw new Error(`WhatsApp recusou o envio (${r.status}) para ${replyNumber(to).slice(0, 4)}…${replyNumber(to).slice(-4)}: ${await r.text()}`);
  }

  private async run(phone: string, actions: Action[]) {
    for (const a of actions) {
      if (a.type === 'insert') await this.rpc('bot_insert', { p_phone: phone, p_rows: a.rows });
      else if (a.type === 'delete') await this.rpc('bot_delete', { p_phone: phone, p_ids: a.ids });
      else await this.rpc('bot_update_amounts', { p_phone: phone, p_rows: a.rows });
    }
  }

  /** Processa uma mensagem e devolve o texto da resposta (ou null se já tinha sido processada). */
  async handle(msg: IncomingText, at = new Date()): Promise<string | null> {
    const fresh = !(await this.rpc<boolean>('bot_seen', { p_id: msg.id }));
    if (!fresh) return null;
    if (msg.text === null) return 'Por enquanto eu só entendo mensagens de texto. Manda *ajuda* para ver o que eu sei fazer.';

    const now = nowIn('America/Sao_Paulo', at);
    const ctx = await this.rpc<{ me: string; data: Data } | null>('bot_context', { p_phone: msg.from, p_month: monthStart(isoDate(now)) });
    if (!ctx) return this.link(msg);

    const data = normalize(ctx.data);
    const me = data.members.find((m: Member) => m.id === ctx.me);
    if (!me || !data.household) return 'Não achei seu casal. Abra o app e confira se está tudo certo em Ajustes.';
    const out = respond(msg.text, { data, me, now });
    try {
      await this.run(msg.from, out.actions);
    } catch (e) {
      console.error('[bot] falha ao gravar', e);
      return '❌ Não consegui salvar agora. Tenta de novo em instantes.';
    }
    return out.reply;
  }

  private async link(msg: IncomingText): Promise<string> {
    const m = (msg.text ?? '').trim().match(/^conectar\s+([a-z0-9]{6,12})$/i);
    if (!m) {
      return '👋 Oi! Esse número ainda não está conectado ao *Finanças a Dois*.\n\nNo app, vá em *Ajustes → WhatsApp → Conectar* e mande aqui o código que aparecer, assim: *conectar ABC12345*.';
    }
    try {
      const name = await this.rpc<string | null>('bot_link', { p_phone: msg.from, p_code: m[1] });
      if (!name) return 'Esse código não vale (errado ou vencido). Gere outro no app, em *Ajustes → WhatsApp*.';
      return `🎉 Pronto, ${name.split(' ')[0]}! Seu WhatsApp está conectado.\n\n${HELP}`;
    } catch (e) {
      const text = (e as Error).message;
      if (/tentativas/i.test(text)) return 'Muitas tentativas erradas. Espere 15 minutos e gere um código novo no app.';
      throw e;
    }
  }
}
