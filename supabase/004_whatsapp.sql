-- =====================================================================
-- Finanças a Dois — bot do WhatsApp
-- Rode DEPOIS do schema.sql, do 002 e do 003. Pode rodar mais de uma vez.
-- Se um dia rodar o 002 ou o 003 de novo, rode este de novo também
-- (eles fecham todas as funções para visitantes, inclusive as do bot).
--
-- Como o bot fica protegido:
--   * O servidor do bot (no Vercel) usa só a chave pública (anon), a mesma do app.
--     A chave service_role continua sem sair do Supabase.
--   * As funções bot_* só respondem a quem mandar o segredo do bot (BOT_SECRET),
--     que fica guardado aqui numa tabela que ninguém lê e no Vercel.
--   * O bot só enxerga o casal do número que mandou a mensagem, e só se esse número
--     foi conectado por alguém logado no app (código de uso único, vale 15 minutos).
--   * Valem as mesmas regras do app: ninguém lança a renda do outro, nenhuma
--     referência a dados de outro casal, e só dá para apagar o que você mesmo lançou.
-- =====================================================================

-- ---------- Tabelas (sem políticas de leitura: só as funções abaixo mexem nelas) ----------
create table if not exists whatsapp_links (
  member_id uuid primary key references members(id) on delete cascade,
  phone text not null unique,  -- como o WhatsApp manda: só dígitos, com DDI (ex.: 5542999998888)
  created_at timestamptz not null default now()
);
create table if not exists whatsapp_codes (
  member_id uuid primary key references members(id) on delete cascade,
  code text not null unique,
  expires_at timestamptz not null
);
create table if not exists whatsapp_seen (id text primary key, at timestamptz not null default now());
create table if not exists whatsapp_attempts (phone text not null, at timestamptz not null default now());
create table if not exists bot_config (id int primary key default 1 check (id = 1), secret text not null check (length(secret) >= 32));

alter table whatsapp_links enable row level security;
alter table whatsapp_codes enable row level security;
alter table whatsapp_seen enable row level security;
alter table whatsapp_attempts enable row level security;
alter table bot_config enable row level security;
revoke all on whatsapp_links, whatsapp_codes, whatsapp_seen, whatsapp_attempts, bot_config from anon, authenticated;

-- Segredo do bot: gerado aqui mesmo, uma única vez (64 caracteres aleatórios)
insert into bot_config (secret)
values (replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''))
on conflict (id) do nothing;

-- ---------- Funções internas ----------
create or replace function _bot_member(p_secret text, p_phone text) returns uuid
language plpgsql stable security definer set search_path = public as $$
begin
  if p_secret is null or not exists (select 1 from bot_config where secret = p_secret) then
    raise exception 'Segredo do bot inválido' using errcode = '42501';
  end if;
  return (select member_id from whatsapp_links where phone = p_phone);
end $$;

-- Gera as recorrências (salário, aluguel...) de um casal. Mesma regra do ensure_recurring (003).
create or replace function _recurring_fill(h uuid, p_months date[]) returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if auth.uid() is not null and h is distinct from my_household() then raise exception 'Sem permissão' using errcode = '42501'; end if;
  if coalesce(array_length(p_months, 1), 0) > 6 then raise exception 'No máximo 6 meses por vez'; end if;
  perform set_config('app.trusted', 'on', true);
  insert into transactions (household_id, description, amount, kind, nature, category_id, method, card_id, wallet_id,
    occurred_on, month, paid, payer_id, shared, recurring_id, created_by)
  select r.household_id, r.description, r.amount, r.kind, r.nature, r.category_id, r.method, r.card_id, r.wallet_id,
    o.occ, i.inv, (i.inv < date_trunc('month', now())::date), r.payer_id, r.shared, r.id, r.created_by
  from recurring r
  cross join unnest(p_months) m
  left join cards c on c.id = r.card_id and r.method = 'card'
  cross join lateral (select (m + (least(r.day, extract(day from (m + interval '1 month' - interval '1 day'))::int) - 1))::date as occ) o
  cross join lateral (select case when c.id is null then m else card_invoice_month(c.closing_day, c.due_day, o.occ) end as inv) i
  where r.household_id = h
    and r.start_month <= m and (r.end_month is null or r.end_month >= m)
    and not (i.inv = any(r.skipped))
  on conflict (recurring_id, month) where recurring_id is not null do nothing;
  get diagnostics n = row_count;
  perform set_config('app.trusted', 'off', true);
  return n;
end $$;

-- ---------- Para o app (pessoa logada) ----------
-- Gera um código de uso único para conectar o WhatsApp de quem está logado
create or replace function wa_new_code() returns text
language plpgsql security definer set search_path = public as $$
declare m uuid := my_member(); c text := upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8));
begin
  if m is null then raise exception 'Faça login primeiro'; end if;
  insert into whatsapp_codes (member_id, code, expires_at) values (m, c, now() + interval '15 minutes')
  on conflict (member_id) do update set code = excluded.code, expires_at = excluded.expires_at;
  return c;
end $$;

-- Número conectado de quem está logado (ou nulo)
create or replace function wa_status() returns text
language sql stable security definer set search_path = public as $$
  select phone from whatsapp_links where member_id = my_member()
$$;

create or replace function wa_unlink() returns void
language sql security definer set search_path = public as $$
  delete from whatsapp_links where member_id = my_member()
$$;

-- ---------- Para o servidor do bot (exigem o BOT_SECRET) ----------
-- Mensagem já processada? O WhatsApp às vezes entrega a mesma mensagem duas vezes.
create or replace function bot_seen(p_secret text, p_id text) returns boolean
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  perform _bot_member(p_secret, '');
  delete from whatsapp_seen where at < now() - interval '7 days';
  insert into whatsapp_seen (id) values (left(p_id, 200)) on conflict do nothing;
  get diagnostics n = row_count;
  return n = 0;
end $$;

-- Conecta um número com o código gerado no app. Devolve o nome da pessoa, ou nulo se o código não vale.
create or replace function bot_link(p_secret text, p_phone text, p_code text) returns text
language plpgsql security definer set search_path = public as $$
declare m uuid;
begin
  perform _bot_member(p_secret, p_phone);
  if (select count(*) from whatsapp_attempts where phone = p_phone and at > now() - interval '15 minutes') >= 5 then
    raise exception 'Muitas tentativas. Espere 15 minutos.';
  end if;
  delete from whatsapp_attempts where at < now() - interval '1 day';
  select member_id into m from whatsapp_codes where code = upper(trim(p_code)) and expires_at > now();
  if m is null then
    insert into whatsapp_attempts (phone) values (p_phone);
    return null;
  end if;
  delete from whatsapp_codes where member_id = m;
  delete from whatsapp_links where member_id = m or phone = p_phone;
  insert into whatsapp_links (member_id, phone) values (m, p_phone);
  return (select display_name from members where id = m);
end $$;

-- Tudo que o bot precisa para responder: quem é a pessoa e os dados do casal.
-- Também gera as recorrências do mês, para o salário aparecer mesmo sem ninguém ter aberto o app.
create or replace function bot_context(p_secret text, p_phone text, p_month date) returns jsonb
language plpgsql security definer set search_path = public as $$
declare m uuid := _bot_member(p_secret, p_phone); h uuid;
begin
  if m is null then return null; end if;
  select household_id into h from members where id = m;
  perform _recurring_fill(h, array[date_trunc('month', p_month)::date]);
  return jsonb_build_object(
    'me', m,
    'data', jsonb_build_object(
      'household', (select to_jsonb(x) from households x where id = h),
      'members', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from members x where household_id = h),
      'categories', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from categories x where household_id = h),
      'cards', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from cards x where household_id = h),
      'wallets', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from wallets x where household_id = h),
      'goals', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from goals x where household_id = h),
      'recurring', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from recurring x where household_id = h),
      'transactions', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from transactions x where household_id = h),
      'settlements', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from settlements x where household_id = h)
    )
  );
end $$;

-- Grava lançamentos em nome de quem mandou a mensagem
create or replace function bot_insert(p_secret text, p_phone text, p_rows jsonb) returns int
language plpgsql security definer set search_path = public as $$
declare m uuid := _bot_member(p_secret, p_phone); h uuid; n int;
begin
  if m is null then raise exception 'Número não conectado' using errcode = '42501'; end if;
  if jsonb_array_length(p_rows) > 48 then raise exception 'Lançamentos demais de uma vez'; end if;
  select household_id into h from members where id = m;
  if exists (select 1 from jsonb_populate_recordset(null::transactions, p_rows) r
             where r.kind = 'income' and r.payer_id is not null and r.payer_id <> m) then
    raise exception 'Só a própria pessoa lança a renda dela' using errcode = '42501';
  end if;
  insert into transactions (id, household_id, description, notes, amount, kind, nature, category_id, method, card_id,
    wallet_id, occurred_on, month, paid, payer_id, shared, installment_group, installment_no, installment_total, created_by)
  select coalesce(id, gen_random_uuid()), h, left(description, 120), left(coalesce(notes, ''), 500), amount, kind, nature,
    category_id, coalesce(method, 'pix'), card_id, wallet_id, occurred_on, month, coalesce(paid, false), payer_id,
    coalesce(shared, true), installment_group, installment_no, installment_total, m
  from jsonb_populate_recordset(null::transactions, p_rows);
  get diagnostics n = row_count;
  return n;
end $$;

-- Apaga lançamentos (só os que a própria pessoa lançou, e nunca as recorrências)
create or replace function bot_delete(p_secret text, p_phone text, p_ids uuid[]) returns int
language plpgsql security definer set search_path = public as $$
declare m uuid := _bot_member(p_secret, p_phone); n int;
begin
  if m is null then raise exception 'Número não conectado' using errcode = '42501'; end if;
  delete from transactions
  where id = any(p_ids) and created_by = m and recurring_id is null
    and household_id = (select household_id from members where id = m);
  get diagnostics n = row_count;
  return n;
end $$;

-- Corrige o valor de lançamentos (mesmas restrições do apagar). p_rows = [{"id": "...", "amount": 12.34}]
create or replace function bot_update_amounts(p_secret text, p_phone text, p_rows jsonb) returns int
language plpgsql security definer set search_path = public as $$
declare m uuid := _bot_member(p_secret, p_phone); n int;
begin
  if m is null then raise exception 'Número não conectado' using errcode = '42501'; end if;
  update transactions t set amount = (r->>'amount')::numeric
  from jsonb_array_elements(p_rows) r
  where t.id = (r->>'id')::uuid and t.created_by = m and t.recurring_id is null
    and t.household_id = (select household_id from members where id = m);
  get diagnostics n = row_count;
  return n;
end $$;

-- ---------- Permissões ----------
revoke execute on function _bot_member(text, text), _recurring_fill(uuid, date[]) from public, anon, authenticated;
revoke execute on function wa_new_code(), wa_status(), wa_unlink() from public, anon;
grant execute on function wa_new_code(), wa_status(), wa_unlink() to authenticated;
revoke execute on function bot_seen(text, text), bot_link(text, text, text), bot_context(text, text, date),
  bot_insert(text, text, jsonb), bot_delete(text, text, uuid[]), bot_update_amounts(text, text, jsonb) from public;
grant execute on function bot_seen(text, text), bot_link(text, text, text), bot_context(text, text, date),
  bot_insert(text, text, jsonb), bot_delete(text, text, uuid[]), bot_update_amounts(text, text, jsonb) to anon;

-- Copie o valor abaixo e cadastre no Vercel como BOT_SECRET
select secret as "BOT_SECRET (copie para o Vercel)" from bot_config;
