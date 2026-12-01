import { describe, expect, it } from 'vitest';
import { respond, nowIn, pickMonth, type Action } from './bot';
import { extractMessages, validSignature, verifyHandshake, BotServer, replyNumber, failedStatuses } from './whatsapp';
import type { Card, Category, Data, Goal, Member, Tx, Wallet } from '../domain/types';

const H = 'h1';
const cat = (name: string, kind: Category['kind'] = 'expense', budget: number | null = null): Category => ({ id: 'c-' + name, household_id: H, name, color: '#fff', icon: 'box', kind, budget, sort: 0, archived: false });
const CATS = [cat('Moradia & Contas'), cat('Mercado', 'expense', 1000), cat('Restaurantes & Delivery'), cat('Transporte'), cat('Saúde'), cat('Outros'),
  cat('Salário', 'income'), cat('Renda extra', 'income'), cat('Investimentos', 'investment')];
const nubank: Card = { id: 'nu', household_id: H, name: 'Nubank', limit_amount: 5000, closing_day: 3, due_day: 10, holder_id: null, archived: false };
const edu: Member = { id: 'm1', household_id: H, user_id: 'u1', display_name: 'Eduardo', color: '#3DD9EB' };
const ana: Member = { id: 'm2', household_id: H, user_id: 'u2', display_name: 'Ana', color: '#FF7AB6' };
const reserva: Wallet = { id: 'w1', household_id: H, name: 'Reserva', base_balance: 1000, rate: 0 };
const viagem: Goal = { id: 'g1', household_id: H, name: 'Viagem', target: 5000, deadline: null, wallet_id: 'w1' };
const NOW = new Date(2026, 11, 1, 20, 0); // 01/12/2026 20h (Brasília)

let seq = 0;
const tx = (p: Partial<Tx>): Tx => ({
  id: 't' + ++seq, household_id: H, description: 'X', notes: '', amount: 10, kind: 'expense', nature: 'variable', category_id: null,
  method: 'pix', card_id: null, wallet_id: null, occurred_on: '2026-12-01', month: '2026-12-01', paid: true, payer_id: edu.id, shared: true,
  installment_group: null, installment_no: null, installment_total: null, recurring_id: null, created_by: edu.id,
  created_at: `2026-12-01T10:00:${String(seq).padStart(2, '0')}Z`, ...p
});

function data(txs: Tx[] = []): Data {
  return {
    household: { id: H, name: 'Casal', invite_code: 'X', split_mode: 'equal' }, members: [edu, ana], categories: CATS, cards: [nubank],
    wallets: [reserva], goals: [viagem], recurring: [], transactions: txs, settlements: []
  };
}
const ctx = (txs: Tx[] = [], me = edu) => ({ data: data(txs), me, now: NOW });
const inserted = (a: Action[]) => (a[0] as Extract<Action, { type: 'insert' }>).rows;

describe('bot: lançar', () => {
  it('lança gasto no pix e confirma', () => {
    const r = respond('mercado 230,50', ctx());
    const rows = inserted(r.actions);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ amount: 230.5, kind: 'expense', category_id: 'c-Mercado', method: 'pix', payer_id: 'm1', shared: true, created_by: 'm1', occurred_on: '2026-12-01' });
    expect(r.reply).toContain('Mercado');
    expect(r.reply).toContain('230,50');
    expect(r.reply).toContain('desfazer');
  });

  it('parcelado no cartão cai nas faturas certas', () => {
    const r = respond('tênis 600 nubank 3x', ctx());
    const rows = inserted(r.actions);
    expect(rows.map(t => t.amount)).toEqual([200, 200, 200]);
    // fecha dia 3: compra em 01/12 entra na fatura que vence em dezembro
    expect(rows.map(t => t.month)).toEqual(['2026-12-01', '2027-01-01', '2027-02-01']);
    expect(r.reply).toContain('3x de');
    expect(r.reply).toMatch(/fecha (amanhã|em 2 dias)/);
  });

  it('avisa quando a categoria passa de 80% do orçamento', () => {
    const r = respond('mercado 100', ctx([tx({ amount: 750, category_id: 'c-Mercado' })]));
    expect(r.reply).toContain('85%');
    const over = respond('mercado 400', ctx([tx({ amount: 750, category_id: 'c-Mercado' })]));
    expect(over.reply).toContain('passou do orçamento');
  });

  it('entende "só eu", "ontem" e "ela pagou"', () => {
    const a = inserted(respond('farmácia 45 só eu ontem', ctx()).actions)[0];
    expect(a).toMatchObject({ shared: false, payer_id: 'm1', occurred_on: '2026-11-30' });
    const b = inserted(respond('jantar 120 ana pagou', ctx()).actions)[0];
    expect(b.payer_id).toBe('m2');
  });

  it('entrada é sempre de quem lançou', () => {
    const r = respond('+ freela 800', ctx());
    expect(inserted(r.actions)[0]).toMatchObject({ kind: 'income', payer_id: 'm1', method: 'pix' });
    expect(respond('+ salário 3000 ana', ctx()).actions).toHaveLength(0);
  });

  it('sem valor não grava nada e explica', () => {
    const r = respond('comprei pão', ctx());
    expect(r.actions).toHaveLength(0);
    expect(r.reply).toContain('Não entendi o valor');
  });

  it('guardei: aporte na meta, com progresso', () => {
    const r = respond('guardei 500 viagem', ctx());
    const t = inserted(r.actions)[0];
    expect(t).toMatchObject({ kind: 'investment', wallet_id: 'w1', amount: 500, shared: false, paid: true, category_id: 'c-Investimentos' });
    expect(r.reply).toContain('Viagem');
    expect(r.reply).toContain('30%'); // 1000 + 500 de 5000
    expect(inserted(respond('guardamos 200 reserva', ctx()).actions)[0].shared).toBe(true);
  });
});

describe('bot: corrigir', () => {
  it('desfazer apaga só o meu último (com todas as parcelas)', () => {
    const g = 'grp';
    const txs = [
      tx({ description: 'Antigo' }),
      tx({ description: 'TV', installment_group: g, installment_no: 1, installment_total: 2, amount: 500 }),
      tx({ description: 'TV', installment_group: g, installment_no: 2, installment_total: 2, amount: 500 }),
      tx({ description: 'Dela', created_by: ana.id })
    ];
    const r = respond('desfazer', ctx(txs));
    expect(r.actions).toEqual([{ type: 'delete', ids: [txs[1].id, txs[2].id] }]);
    expect(r.reply).toContain('TV');
    expect(r.reply).toContain('2 parcelas');
  });

  it('desfazer ignora recorrências e diz quando não há nada', () => {
    expect(respond('desfazer', ctx([tx({ recurring_id: 'r1' })])).actions).toHaveLength(0);
  });

  it('editar redistribui o valor nas parcelas', () => {
    const g = 'grp';
    const txs = [tx({ installment_group: g, installment_no: 1, amount: 50 }), tx({ installment_group: g, installment_no: 2, amount: 50 })];
    const r = respond('editar 101', ctx(txs));
    expect(r.actions).toEqual([{ type: 'update', rows: [{ id: txs[0].id, amount: 50.5 }, { id: txs[1].id, amount: 50.5 }] }]);
  });
});

describe('bot: consultar', () => {
  const month = [
    tx({ kind: 'income', amount: 5000, payer_id: 'm1', shared: false, category_id: 'c-Salário' }),
    tx({ kind: 'income', amount: 3000, payer_id: 'm2', shared: false, category_id: 'c-Salário', created_by: 'm2' }),
    tx({ amount: 1000, category_id: 'c-Moradia & Contas', payer_id: 'm1' }),
    tx({ amount: 200, category_id: 'c-Mercado', payer_id: 'm1' })
  ];

  it('resumo do mês', () => {
    const r = respond('resumo', ctx(month)).reply;
    expect(r).toContain('Dezembro 2026');
    expect(r).toContain('8.000,00');
    expect(r).toContain('1.200,00');
    expect(r).toContain('Mercado');
    expect(r).toContain('Ana');
  });

  it('acerto não existe mais: vira tentativa de lançamento sem valor', () => {
    expect(respond('acerto', ctx(month)).actions).toHaveLength(0);
    expect(respond('resumo', ctx(month)).reply).not.toContain('passa');
  });

  it('fatura e limite', () => {
    const txs = [tx({ method: 'card', card_id: 'nu', amount: 300, paid: false, month: '2026-12-01' })];
    expect(respond('fatura nubank', ctx(txs)).reply).toContain('300,00');
    expect(respond('limite', ctx(txs)).reply).toContain('4.700,00');
    expect(respond('fatura itau', ctx(txs)).reply).toContain('Não achei esse cartão');
  });

  it('pergunta por categoria', () => {
    const r = respond('mercado?', ctx(month)).reply;
    expect(r).toContain('200,00');
    expect(r).toContain('sobram');
    expect(respond('quanto foi de mercado', ctx(month)).reply).toContain('200,00');
  });

  it('últimos e metas', () => {
    expect(respond('últimos', ctx(month)).reply).toContain('Últimos lançamentos');
    expect(respond('metas', ctx(month)).reply).toContain('Viagem');
  });

  it('ajuda', () => {
    expect(respond('oi', ctx()).reply).toContain('Como falar comigo');
    expect(respond('ajuda', ctx()).actions).toHaveLength(0);
  });
});

describe('datas', () => {
  it('converte para o horário de Brasília', () => {
    // 01:30 UTC de 02/12 ainda é 01/12 em Brasília
    const d = nowIn('America/Sao_Paulo', new Date('2026-12-02T01:30:00Z'));
    expect(d.getDate()).toBe(1);
    expect(d.getHours()).toBe(22);
  });
  it('escolhe o mês do resumo', () => {
    expect(pickMonth('', NOW)).toBe('2026-12-01');
    expect(pickMonth('passado', NOW)).toBe('2026-11-01');
    expect(pickMonth('outubro', NOW)).toBe('2026-10-01');
    expect(pickMonth('janeiro 2026', NOW)).toBe('2026-01-01');
    expect(pickMonth('xyz', NOW)).toBeNull();
  });
});

describe('webhook do WhatsApp', () => {
  it('confere a assinatura da Meta', async () => {
    const body = '{"a":1}';
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('segredo'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = Array.from(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body))), b => b.toString(16).padStart(2, '0')).join('');
    expect(await validSignature(body, 'sha256=' + sig, 'segredo')).toBe(true);
    expect(await validSignature(body + ' ', 'sha256=' + sig, 'segredo')).toBe(false);
    expect(await validSignature(body, null, 'segredo')).toBe(false);
    expect(await validSignature(body, 'sha256=' + sig, '')).toBe(false);
  });

  it('verificação do webhook', async () => {
    const ok = verifyHandshake(new URL('https://x/api/whatsapp?hub.mode=subscribe&hub.verify_token=abc&hub.challenge=42'), 'abc');
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe('42');
    expect(verifyHandshake(new URL('https://x/api/whatsapp?hub.mode=subscribe&hub.verify_token=errado&hub.challenge=42'), 'abc').status).toBe(403);
  });

  it('responde para o celular brasileiro com o 9º dígito', () => {
    expect(replyNumber('554284345645')).toBe('5542984345645');   // celular sem o 9 → com o 9
    expect(replyNumber('5542984345645')).toBe('5542984345645');  // já com o 9
    expect(replyNumber('554232345645')).toBe('554232345645');    // fixo
    expect(replyNumber('15551234567')).toBe('15551234567');      // outro país
  });

  it('encontra avisos de entrega que falharam', () => {
    const body = { entry: [{ changes: [{ value: { statuses: [
      { id: 'a', status: 'delivered', recipient_id: '5542984345645' },
      { id: 'b', status: 'failed', recipient_id: '5542984345645', errors: [{ code: 131030 }] }
    ] } }] }] };
    expect(failedStatuses(body)).toEqual([{ to: '5542…5645', errors: [{ code: 131030 }] }]);
  });

  it('extrai mensagens e ignora avisos de entrega', () => {
    const body = { entry: [{ changes: [{ value: { metadata: { phone_number_id: 'PN' }, statuses: [{ id: 's' }], messages: [
      { id: 'w1', from: '5542999998888', type: 'text', text: { body: 'mercado 10' } },
      { id: 'w2', from: '5542999998888', type: 'audio' }
    ] } }] }] };
    expect(extractMessages(body)).toEqual([
      { id: 'w1', from: '5542999998888', text: 'mercado 10', type: 'text', phoneNumberId: 'PN' },
      { id: 'w2', from: '5542999998888', text: null, type: 'audio', phoneNumberId: 'PN' }
    ]);
    expect(extractMessages({})).toEqual([]);
  });

  it('fluxo completo: número desconhecido, conectar e lançar', async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    let linked = false;
    const fake = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      calls.push({ url, body });
      const fn = url.split('/rpc/')[1];
      const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
      if (fn === 'bot_seen') return json(calls.filter(c => c.body.p_id === body.p_id).length > 1);
      if (fn === 'bot_context') return json(linked ? { me: 'm1', data: data() } : null);
      if (fn === 'bot_link') { linked = body.p_code === 'ABC12345'; return json(linked ? 'Eduardo' : null); }
      if (fn === 'bot_insert') return json(1);
      return new Response('?', { status: 404 });
    }) as unknown as typeof fetch;
    const bot = new BotServer({ supabaseUrl: 'https://sb', supabaseAnonKey: 'anon', botSecret: 's', whatsappToken: 't', appSecret: 'a', verifyToken: 'v', fetch: fake });
    const msg = (id: string, text: string) => ({ id, from: '5542999998888', text, type: 'text' });

    expect(await bot.handle(msg('1', 'mercado 10'))).toContain('ainda não está conectado');
    expect(await bot.handle(msg('2', 'conectar ERRADO1'))).toContain('não vale');
    expect(await bot.handle(msg('3', 'conectar ABC12345'))).toContain('Pronto, Eduardo');
    expect(await bot.handle(msg('4', 'mercado 10'))).toContain('Mercado');
    expect(await bot.handle(msg('4', 'mercado 10'))).toBeNull(); // repetida pela Meta: ignora
    const ins = calls.filter(c => c.url.endsWith('/bot_insert'));
    expect(ins).toHaveLength(1);
    expect(ins[0].body.p_secret).toBe('s');
    expect(ins[0].body.p_phone).toBe('5542999998888');
  });
});
