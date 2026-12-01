/**
 * Bot do WhatsApp: recebe o texto de uma mensagem e devolve a resposta e o que gravar no banco.
 * Não faz rede nem acessa o banco; quem executa as ações é o servidor (api/whatsapp.ts).
 * Assim dá para testar tudo aqui, com os mesmos cálculos que o app usa.
 */
import type { Card, Data, Member, Tx } from '../domain/types.js';
import { parseQuick, type Draft } from '../domain/parser.js';
import { buildTxs } from '../domain/build.js';
import { categorize, norm } from '../domain/categorize.js';
import { cardAvailable, cardInvoice, invoiceInfo, invoiceMonth } from '../domain/cards.js';
import { MONTHS, addMonths, isoDate, monthLabel, monthStart, parts } from '../domain/dates.js';
import { byCategory, monthMetrics, spendingOf } from '../domain/metrics.js';
import { goalStatus, savings } from '../domain/savings.js';
import { fmt, parseAmount, round2, splitInstallments, sum } from '../domain/money.js';

export type Action =
  | { type: 'insert'; rows: Tx[] }
  | { type: 'delete'; ids: string[] }
  | { type: 'update'; rows: { id: string; amount: number }[] };

export interface BotCtx {
  data: Data;
  me: Member;
  /** "agora" no horário de Brasília (o servidor roda em UTC) */
  now: Date;
}

export interface BotReply { reply: string; actions: Action[] }

const say = (reply: string, actions: Action[] = []): BotReply => ({ reply, actions });

export const HELP = [
  '👋 *Como falar comigo*',
  '',
  '*Lançar*',
  '• mercado 230 nubank',
  '• uber 25 ontem',
  '• tênis 600 nubank 4x',
  '• farmácia 45 só eu',
  '• aluguel 1500 conjunta',
  '• + freela 800',
  '• guardei 300 viagem',
  '',
  '*Consultar*',
  '• resumo (ou resumo outubro)',
  '• acerto',
  '• fatura (ou fatura nubank)',
  '• limite',
  '• mercado?',
  '• últimos',
  '• metas',
  '',
  '*Corrigir*',
  '• desfazer: apaga seu último lançamento',
  '• editar 250: troca o valor do último'
].join('\n');

/** Data/hora de agora num fuso, como um Date "local" (getDate(), getHours()... já no fuso pedido). */
export function nowIn(timeZone = 'America/Sao_Paulo', at = new Date()): Date {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
      .formatToParts(at).map(x => [x.type, x.value])
  );
  return new Date(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
}

export function respond(input: string, ctx: BotCtx): BotReply {
  const text = input.trim().slice(0, 300);
  const n = norm(text).replace(/[!.]+$/, '').trim();
  if (!n) return say(HELP);

  if (/^(ajuda|menu|help|comandos|oi|ola|opa|bom dia|boa tarde|boa noite|\?)$/.test(n)) return say(HELP);
  if (/^resumo\b/.test(n)) return summary(n.replace(/^resumo\s*(de\s+|do\s+mes\s+)?/, ''), ctx);
  if (/^acerto\b/.test(n)) return settlement(ctx);
  if (/^faturas?\b/.test(n)) return invoices(n.replace(/^faturas?\s*(do\s+|da\s+)?/, ''), ctx);
  if (/^limites?\b/.test(n)) return limits(ctx);
  if (/^(ultimos|ultimas|extrato)\b/.test(n)) return latest(ctx);
  if (/^(desfazer|apagar|cancelar)$/.test(n)) return undo(ctx);
  if (/^(editar|corrigir)\b/.test(n)) return edit(n.replace(/^(editar|corrigir)\s*(para\s+|pra\s+)?/, ''), ctx);
  if (/^metas?$/.test(n)) return goals(ctx);
  if (/^(guardei|guardamos|aportei|aportamos)\b/.test(n)) return save(text, ctx);
  if (/\?$/.test(n) || /^quanto\b/.test(n)) return categoryQuestion(n, ctx);
  return launch(text, ctx);
}

// ---------- Lançar ----------

function launch(text: string, ctx: BotCtx): BotReply {
  const { data, me } = ctx;
  const partner = partnerOf(ctx);
  const today = isoDate(ctx.now);
  const d = parseQuick(text, { cards: data.cards, categories: data.categories, me, partner, now: ctx.now });
  if (d.amount === null || d.amount <= 0) {
    return say('🤔 Não entendi o valor. Manda assim: *mercado 230* ou *uber 25,90 nubank*.\n\nPara ver tudo que eu entendo, manda *ajuda*.');
  }
  if (d.amount > 1_000_000) return say('Esse valor parece grande demais. Confere e manda de novo?');
  // Renda é sempre de quem lançou (só a própria pessoa lança a renda dela, como no app)
  if (d.kind === 'income' && d.payer === 'partner') {
    return say(`A renda de ${partner?.display_name ?? 'quem divide com você'} só pode ser lançada pela própria pessoa.`);
  }
  if (d.method === 'card' && !d.cardId) d.method = 'pix';
  if (d.kind !== 'expense') { d.method = 'pix'; d.cardId = null; d.installments = 1; }

  const txs = buildTxs(d as Draft & { amount: number }, { householdId: data.household!.id, me, partner, cards: data.cards, notes: 'Lançado pelo WhatsApp' });
  if (d.kind === 'investment') {
    const w = data.wallets.length === 1 ? data.wallets[0] : null;
    txs.forEach(t => { t.wallet_id = w?.id ?? null; t.paid = true; });
  }

  const after: Data = { ...data, transactions: [...data.transactions, ...txs] };
  const lines = [`✅ *${d.description}* · ${fmt(d.amount)}`, ...describe(txs, d, ctx), ...alerts(txs, after, ctx, today), '', 'Errou? Manda *desfazer*.'];
  return say(lines.join('\n'), [{ type: 'insert', rows: txs }]);
}

function describe(txs: Tx[], d: Draft, ctx: BotCtx): string[] {
  const { data, me } = ctx;
  const t = txs[0];
  const out: string[] = [];
  const cat = data.categories.find(c => c.id === t.category_id);
  const kindLabel = t.kind === 'income' ? '💰 Entrada' : t.kind === 'investment' ? '🐷 Guardado' : null;
  out.push(`🏷️ ${cat?.name ?? 'Sem categoria'}${kindLabel ? ` · ${kindLabel}` : ''}`);
  if (t.method === 'card') {
    const card = data.cards.find(c => c.id === t.card_id);
    const parcels = txs.length > 1 ? ` · ${txs.length}x de ${fmt(txs[txs.length - 1].amount)}` : '';
    out.push(`💳 ${card?.name ?? 'Cartão'}${parcels} · fatura de ${monthLabel(t.month)}`);
  } else if (t.kind === 'expense') {
    out.push(t.method === 'boleto' ? '🧾 Boleto' : t.method === 'cash' ? '💵 Dinheiro' : '⚡ Pix/débito');
  }
  if (t.kind === 'expense') {
    const who = t.payer_id === null ? 'conta conjunta' : t.payer_id === me.id ? 'você pagou' : `${nameOf(data, t.payer_id)} pagou`;
    out.push(t.shared ? `👥 Do casal · ${who}` : `👤 Só ${t.payer_id === me.id ? 'seu' : `de ${nameOf(data, t.payer_id)}`}`);
  }
  const today = isoDate(ctx.now);
  if (d.date !== today) out.push(`📅 ${dateLabel(d.date, ctx.now)}`);
  return out;
}

/** Avisos que vão junto da confirmação (orçamento da categoria e fechamento do cartão). */
function alerts(txs: Tx[], after: Data, ctx: BotCtx, today: string): string[] {
  const t = txs[0];
  const out: string[] = [];
  const cat = after.categories.find(c => c.id === t.category_id);
  if (t.kind === 'expense' && cat?.budget) {
    const month = monthStart(today);
    const spent = sum(spendingOf(after, month).filter(x => x.category_id === cat.id), x => x.amount);
    const pct = (spent / cat.budget) * 100;
    if (pct >= 100) out.push(`🚨 ${cat.name} passou do orçamento: ${fmt(spent)} de ${fmt(cat.budget)}.`);
    else if (pct >= 80) out.push(`⚠️ ${cat.name} já usou ${Math.round(pct)}% do orçamento (${fmt(spent)} de ${fmt(cat.budget)}).`);
  }
  if (t.method === 'card') {
    const card = after.cards.find(c => c.id === t.card_id);
    if (card) {
      const inv = invoiceMonth(card, today);
      const { closing } = invoiceInfo(card, inv, today);
      const days = daysBetween(today, closing);
      if (days >= 0 && days <= 3) out.push(`📆 A fatura do ${card.name} fecha ${days === 0 ? 'hoje' : days === 1 ? 'amanhã' : `em ${days} dias`}.`);
      if (card.limit_amount > 0) {
        const free = cardAvailable(card, after.transactions);
        if (free < card.limit_amount * 0.1) out.push(`⚠️ Sobram só ${fmt(free)} de limite no ${card.name}.`);
      }
    }
  }
  return out.length ? ['', ...out] : [];
}

/** "guardei 300 viagem" / "guardamos 500 reserva": aporte numa meta ou reserva. */
function save(text: string, ctx: BotCtx): BotReply {
  const { data, me } = ctx;
  const together = /^(guardamos|aportamos)\b/.test(norm(text));
  const rest = text.replace(/^\s*\S+\s*/, '');
  const d = parseQuick(rest, { cards: [], categories: data.categories, me, partner: partnerOf(ctx), now: ctx.now });
  if (d.amount === null || d.amount <= 0) return say('Quanto você guardou? Manda assim: *guardei 300 viagem*.');

  const words = norm(rest).split(/[^a-z0-9]+/).filter(w => w.length > 2);
  const hit = (name: string) => norm(name).split(/[^a-z0-9]+/).some(w => w.length > 2 && words.includes(w));
  const goal = data.goals.find(g => hit(g.name)) ?? null;
  const wallet = data.wallets.find(w => w.id === goal?.wallet_id) ?? data.wallets.find(w => hit(w.name)) ?? (data.wallets.length === 1 ? data.wallets[0] : null);
  const cat = data.categories.find(c => !c.archived && c.kind === 'investment') ?? null;

  const draft: Draft & { amount: number } = {
    ...d, amount: d.amount, kind: 'investment', nature: null, category: cat, method: 'pix', cardId: null, installments: 1,
    description: goal ? `Guardado · ${goal.name}` : wallet ? `Guardado · ${wallet.name}` : 'Guardado',
    shared: together ? true : d.shared ?? false
  };
  const txs = buildTxs(draft, { householdId: data.household!.id, me, partner: partnerOf(ctx), cards: [], notes: 'Lançado pelo WhatsApp' });
  txs.forEach(t => { t.wallet_id = wallet?.id ?? null; t.paid = true; });

  const lines = [`🐷 *Guardado* · ${fmt(d.amount)}`];
  if (wallet) lines.push(`🏦 ${wallet.name}`);
  lines.push(draft.shared ? '👥 Do casal' : '👤 Só seu');
  if (goal) {
    const after: Data = { ...data, transactions: [...data.transactions, ...txs] };
    const month = monthStart(isoDate(ctx.now));
    const st = goalStatus(goal, after, month, savings(after, month));
    lines.push(st.reached ? `🎉 Meta *${goal.name}* batida!` : `🎯 ${goal.name}: ${fmt(st.current)} de ${fmt(goal.target)} (${Math.round(st.pct)}%)`);
  }
  lines.push('', 'Errou? Manda *desfazer*.');
  return say(lines.join('\n'), [{ type: 'insert', rows: txs }]);
}

// ---------- Corrigir ----------

/** Último lançamento feito por mim (com todas as parcelas). Recorrências ficam de fora. */
function lastOfMine(ctx: BotCtx): Tx[] {
  const mine = ctx.data.transactions.filter(t => t.created_by === ctx.me.id && !t.recurring_id);
  if (!mine.length) return [];
  const last = [...mine].sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))[0];
  if (!last.installment_group) return [last];
  return mine.filter(t => t.installment_group === last.installment_group).sort((a, b) => (a.installment_no ?? 0) - (b.installment_no ?? 0));
}

function undo(ctx: BotCtx): BotReply {
  const group = lastOfMine(ctx);
  if (!group.length) return say('Não achei nenhum lançamento seu para desfazer.');
  const total = sum(group, t => t.amount);
  const extra = group.length > 1 ? ` (${group.length} parcelas)` : '';
  return say(`🗑️ Apaguei *${group[0].description}* · ${fmt(total)}${extra}.`, [{ type: 'delete', ids: group.map(t => t.id) }]);
}

function edit(rest: string, ctx: BotCtx): BotReply {
  const v = parseAmount(rest);
  if (v === null || v <= 0) return say('Manda o valor certo assim: *editar 250*.');
  const group = lastOfMine(ctx);
  if (!group.length) return say('Não achei nenhum lançamento seu para editar.');
  const amounts = group.length > 1 ? splitInstallments(v, group.length) : [round2(v)];
  const before = sum(group, t => t.amount);
  const extra = group.length > 1 ? ` (${group.length}x de ${fmt(amounts[amounts.length - 1])})` : '';
  return say(`✏️ *${group[0].description}*: ${fmt(before)} → ${fmt(v)}${extra}.`,
    [{ type: 'update', rows: group.map((t, i) => ({ id: t.id, amount: amounts[i] })) }]);
}

// ---------- Consultar ----------

function summary(arg: string, ctx: BotCtx): BotReply {
  const { data } = ctx;
  const month = pickMonth(arg, ctx.now);
  if (!month) return say('Não entendi o mês. Manda *resumo*, *resumo passado* ou *resumo outubro*.');
  const m = monthMetrics(data, month);
  const cats = byCategory(spendingOf(data, month)).slice(0, 6);

  const lines = [`📊 *${monthLabel(month)}*`, ''];
  lines.push(`💰 Renda: ${fmt(m.income)}`);
  lines.push(`💸 Gastos: ${fmt(m.expenses)}${m.pending > 0 ? ` (falta pagar ${fmt(m.pending)})` : ''}`);
  if (m.invested) lines.push(`🐷 Guardado: ${fmt(m.invested)}`);
  lines.push(`${m.net >= 0 ? '✅' : '🔻'} Sobra: ${fmt(m.net)}`);

  if (cats.length) {
    lines.push('', '*Para onde foi*');
    cats.forEach(([id, v]) => {
      const c = data.categories.find(x => x.id === id);
      const budget = c?.budget ? ` de ${fmt(c.budget)}${v > c.budget ? ' 🚨' : ''}` : '';
      lines.push(`• ${c?.name ?? 'Sem categoria'}: ${fmt(v)}${budget}`);
    });
  }
  if (m.people.length === 2) {
    lines.push('', '*Livre para cada um*');
    m.people.forEach(p => lines.push(`• ${p.member.display_name}: ${fmt(p.free)}`));
  }
  if (m.settlement) lines.push('', `💸 Acerto: ${m.settlement.from.display_name} passa ${fmt(m.settlement.amount)} para ${m.settlement.to.display_name}.`);
  return say(lines.join('\n'));
}

function settlement(ctx: BotCtx): BotReply {
  const month = monthStart(isoDate(ctx.now));
  const m = monthMetrics(ctx.data, month);
  if (m.people.length < 2) return say('O acerto aparece quando as duas pessoas estiverem no casal.');
  const lines = [`🤝 *Acerto de ${monthLabel(month)}*`, ''];
  lines.push(m.settlement
    ? `*${m.settlement.from.display_name} passa ${fmt(m.settlement.amount)} para ${m.settlement.to.display_name}.*`
    : '*Tudo certo: ninguém deve nada.*');
  lines.push('', `Despesas do casal no mês: ${fmt(m.sharedTotal)}`);
  m.people.forEach(p => lines.push(`• ${p.member.display_name}: cabe ${fmt(p.sharedPart)} (${Math.round(p.share * 100)}%), pagou ${fmt(p.paidShared)}`));
  if (m.settled > 0) lines.push('', `Já acertado neste mês: ${fmt(m.settled)}`);
  return say(lines.join('\n'));
}

function invoices(arg: string, ctx: BotCtx): BotReply {
  const cards = activeCards(ctx);
  if (!cards.length) return say('Vocês ainda não têm cartão cadastrado. Dá para cadastrar no app, na aba *Cartões*.');
  const chosen = arg ? cards.filter(c => matchesName(c.name, arg)) : cards;
  if (!chosen.length) return say(`Não achei esse cartão. Cartões: ${cards.map(c => c.name).join(', ')}.`);
  const today = isoDate(ctx.now);
  const blocks = chosen.map(card => {
    const inv = invoiceMonth(card, today);
    const total = sum(cardInvoice(ctx.data.transactions, card.id, inv), t => t.amount);
    const { due, closing } = invoiceInfo(card, inv, today);
    const days = daysBetween(today, closing);
    const closes = days === 0 ? 'fecha hoje' : days === 1 ? 'fecha amanhã' : `fecha em ${days} dias (${shortDate(closing)})`;
    const lines = [`💳 *${card.name}*: ${fmt(total)}`, `Fatura de ${monthLabel(inv)} · ${closes} · vence ${shortDate(due)}`];
    // fatura anterior já fechada e ainda não paga
    const prev = addMonths(inv, -1);
    const prevOpen = cardInvoice(ctx.data.transactions, card.id, prev).filter(t => !t.paid);
    if (prevOpen.length) lines.push(`⏳ Fatura de ${monthLabel(prev)} fechada, falta pagar ${fmt(sum(prevOpen, t => t.amount))} (vence ${shortDate(invoiceInfo(card, prev, today).due)})`);
    return lines.join('\n');
  });
  return say(blocks.join('\n\n'));
}

function limits(ctx: BotCtx): BotReply {
  const cards = activeCards(ctx).filter(c => c.limit_amount > 0);
  if (!cards.length) return say('Nenhum cartão com limite cadastrado. Dá para ajustar no app, na aba *Cartões*.');
  const lines = ['💳 *Limite disponível*', ''];
  cards.forEach(c => lines.push(`• ${c.name}: ${fmt(cardAvailable(c, ctx.data.transactions))} de ${fmt(c.limit_amount)}`));
  return say(lines.join('\n'));
}

function categoryQuestion(n: string, ctx: BotCtx): BotReply {
  const { data } = ctx;
  const q = n.replace(/\?+$/, '').replace(/^quanto\s+(ja\s+)?(foi|gastei|gastamos|gastou|saiu|deu)?\s*(de|com|no|na|em)?\s*/, '').trim();
  const expenseCats = data.categories.filter(c => !c.archived && c.kind === 'expense');
  const cat = categorize(q, expenseCats).category;
  if (!cat) return say(`Não achei essa categoria. Algumas: ${expenseCats.slice(0, 6).map(c => c.name).join(', ')}.`);
  const month = monthStart(isoDate(ctx.now));
  const txs = spendingOf(data, month).filter(t => t.category_id === cat.id);
  const spent = sum(txs, t => t.amount);
  const lines = [`🏷️ *${cat.name}* em ${monthLabel(month)}: ${fmt(spent)}`];
  if (cat.budget) {
    const left = round2(cat.budget - spent);
    lines.push(left >= 0 ? `Orçamento ${fmt(cat.budget)} · sobram ${fmt(left)}` : `Orçamento ${fmt(cat.budget)} · passou ${fmt(-left)} 🚨`);
  }
  const recent = [...txs].sort((a, b) => b.occurred_on.localeCompare(a.occurred_on)).slice(0, 3);
  if (recent.length) { lines.push(''); recent.forEach(t => lines.push(`• ${shortDate(t.occurred_on)} ${t.description}: ${fmt(t.amount)}`)); }
  return say(lines.join('\n'));
}

function latest(ctx: BotCtx): BotReply {
  const { data } = ctx;
  const seen = new Set<string>();
  const items = [...data.transactions]
    .filter(t => !t.recurring_id)
    .sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))
    .filter(t => { const k = t.installment_group ?? t.id; if (seen.has(k)) return false; seen.add(k); return true; })
    .slice(0, 5);
  if (!items.length) return say('Ainda não tem nenhum lançamento.');
  const lines = ['🧾 *Últimos lançamentos*', ''];
  items.forEach(t => {
    const total = t.installment_group ? sum(data.transactions.filter(x => x.installment_group === t.installment_group), x => x.amount) : t.amount;
    const sign = t.kind === 'income' ? '+' : '';
    const parc = t.installment_total ? ` em ${t.installment_total}x` : '';
    lines.push(`• ${shortDate(t.occurred_on)} ${t.description}: ${sign}${fmt(total)}${parc} (${nameOf(data, t.created_by)})`);
  });
  return say(lines.join('\n'));
}

function goals(ctx: BotCtx): BotReply {
  const { data } = ctx;
  if (!data.goals.length) return say('Vocês ainda não têm metas. Dá para criar no app, em *Planejar → Guardado*.');
  const month = monthStart(isoDate(ctx.now));
  const s = savings(data, month);
  const lines = ['🎯 *Metas*', ''];
  data.goals.forEach(g => {
    const st = goalStatus(g, data, month, s);
    if (st.reached) { lines.push(`• ${g.name}: 🎉 batida (${fmt(st.current)})`); return; }
    let l = `• ${g.name}: ${fmt(st.current)} de ${fmt(g.target)} (${Math.round(st.pct)}%)`;
    if (st.perMonth) l += ` · guardar ${fmt(st.perMonth)}/mês`;
    lines.push(l);
  });
  return say(lines.join('\n'));
}

// ---------- Utilidades ----------

const partnerOf = (ctx: BotCtx) => ctx.data.members.find(m => m.id !== ctx.me.id) ?? null;
const activeCards = (ctx: BotCtx): Card[] => ctx.data.cards.filter(c => !c.archived);
const nameOf = (data: Data, memberId: string | null) => data.members.find(m => m.id === memberId)?.display_name.split(' ')[0] ?? 'conta conjunta';
const matchesName = (name: string, q: string) => {
  const words = norm(q).split(/[^a-z0-9]+/).filter(w => w.length > 1);
  return norm(name).split(/[^a-z0-9]+/).some(w => w.length > 1 && words.some(q => w.startsWith(q)));
};
const daysBetween = (a: string, b: string) => Math.round((new Date(b + 'T12:00').getTime() - new Date(a + 'T12:00').getTime()) / 864e5);
const shortDate = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;

function dateLabel(iso: string, now: Date) {
  const diff = daysBetween(iso, isoDate(now));
  if (diff === 1) return 'Ontem';
  if (diff === 2) return 'Anteontem';
  return shortDate(iso);
}

/** "" → mês atual; "passado" → anterior; "outubro" → outubro mais recente (deste ano, ou do anterior se ainda não chegou). */
export function pickMonth(arg: string, now: Date): string | null {
  const current = monthStart(isoDate(now));
  const a = norm(arg).trim();
  if (!a || /^(do mes|deste mes|desse mes|mes|atual|agora)$/.test(a)) return current;
  if (/passado|anterior/.test(a)) return addMonths(current, -1);
  const idx = MONTHS.findIndex(m => a.startsWith(norm(m).slice(0, 3)));
  if (idx < 0) return null;
  const year = Number(a.match(/\b(20\d{2})\b/)?.[1] ?? parts(current).y);
  let month = `${year}-${String(idx + 1).padStart(2, '0')}-01`;
  if (!a.match(/\b20\d{2}\b/) && month > current) month = addMonths(month, -12);
  return month;
}
