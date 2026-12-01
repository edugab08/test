# Finanças a Dois — v2

App de finanças do casal com **login individual**. Cada pessoa lança o que é seu e cadastra a própria renda, e o app calcula sozinho o seguinte:
- a divisão das despesas do casal, pela renda ou meio a meio;
- o acerto do mês, ou seja, quem passa quanto para quem;
- quanto sobra livre para cada um.

O que um lança aparece no celular do outro na hora.

Stack: React + TypeScript + Tailwind (Vite), Supabase (Postgres, login e tempo real), PWA instalável, deploy no Vercel.

---

## 1. Criar o banco no Supabase (uns 10 minutos)

1. Crie uma conta em <https://supabase.com> e clique em **New project**. O plano grátis basta, e a região `South America (São Paulo)` é a mais rápida.
2. No menu **SQL Editor**, clique em **New query**, cole todo o conteúdo de [`supabase/schema.sql`](supabase/schema.sql) e clique em **Run**.
   Depois faça o mesmo com [`supabase/002_seguranca.sql`](supabase/002_seguranca.sql), que traz os reforços de segurança e o suporte à importação de extrato (veja [SEGURANCA.md](SEGURANCA.md)).
   Por último, rode [`supabase/003_recorrencia_cartao.sql`](supabase/003_recorrencia_cartao.sql), que faz assinaturas no cartão caírem na fatura certa.
3. O login é por **e-mail e senha**, que já vem ligado no Supabase.
   - Em **Authentication → Sign In / Providers → Email**, deixe *Confirm email* ligado. Assim cada conta confirma o e-mail antes do primeiro acesso.
   - O "Esqueci minha senha" usa esse mesmo e-mail.
4. Em **Authentication → URL Configuration**:
   - Em **Site URL**, coloque o endereço do Vercel (ex.: `https://financas-a-dois.vercel.app`).
   - Em **Redirect URLs**, adicione esse mesmo endereço e `http://localhost:5173`.
5. Em **Project Settings → API**, copie a **Project URL** e a chave **anon public**.

## 2. Publicar no Vercel

1. Suba esta pasta para o GitHub. Pode ser no lugar do código antigo do repositório `test` ou num repositório novo.
2. No Vercel, abra o projeto (ou **Add New → Project**, se for repositório novo). Ele detecta o **Vite** sozinho.
3. Em **Settings → Environment Variables**, cadastre:
   - `VITE_SUPABASE_URL`, com a Project URL;
   - `VITE_SUPABASE_ANON_KEY`, com a chave anon public.
4. Faça o deploy. Sem essas variáveis, o app abre em **modo demonstração**, com dados de exemplo salvos só no navegador.

## 3. Entrar como casal

1. Você cria sua conta com e-mail e senha, escolhe **Começar um casal**, seu nome e sua cor.
2. Em **Ajustes → Casal**, toque em **Enviar convite**. Ela abre o link, cria a conta dela com e-mail e senha e cai direto no casal.
3. Cada um vai em **Ajustes → Renda de cada um** e cadastra o próprio salário uma única vez. Ele entra sozinho todo mês.

## 4. Trazer os dados do app antigo

1. No app antigo, use o botão de **backup (JSON)** para baixar o arquivo.
2. **Depois que os dois tiverem entrado**, vá em **Ajustes → Importar backup do app antigo**.
3. Diga quem era a "Pessoa 1" no app antigo.

O importador converte:
- lançamentos, salários mês a mês (cada um no nome do dono);
- cartões, recorrentes, orçamentos, reservas, metas e acertos;
- categorias personalizadas.

Rode a importação uma vez só: importar duas vezes duplica os lançamentos.

---

## Dinheiro guardado

Em **Planejar → Guardado**:
- **Reservas** são os lugares onde vocês guardam: caixinha, poupança, Tesouro, CDB.
- **Guardar** tira o dinheiro da conta e coloca na reserva. Não é gasto.
- **Resgatar** traz o dinheiro de volta. Não conta como renda.

A tela mostra quanto rende por mês, quem guardou quanto no ano, a projeção para 12 meses e as metas, com quanto guardar por mês e quando vocês chegam lá no ritmo atual.

## Importar extrato do banco

Em **Lançamentos → Importar extrato**, escolha o arquivo OFX ou CSV exportado do Nubank, do Inter ou de outro banco. Você confere a lista antes de lançar:
- Pagamentos de fatura e estornos vêm desmarcados.
- Reimportar o mesmo arquivo não duplica nada.

## Bot do WhatsApp

Cada um conecta o próprio WhatsApp e lança ou consulta por mensagem, sem abrir o app. O que você manda aparece na hora no app dos dois.

| Você manda | O bot faz |
|---|---|
| `mercado 230 nubank`, `uber 25 ontem`, `tênis 600 nubank 4x`, `farmácia 45 só eu`, `+ freela 800` | lança, do mesmo jeito que o **+** do app |
| `guardei 300 viagem` / `guardamos 500 reserva` | guarda na meta ou reserva (só seu / do casal) |
| `resumo`, `resumo passado`, `resumo outubro` | renda, gastos, sobra, para onde foi e quanto fica livre para cada um |
| `acerto` | quem passa quanto para quem no mês |
| `fatura`, `fatura nubank` | quanto já tem na fatura aberta, quando fecha e vence |
| `limite` | limite disponível de cada cartão |
| `mercado?`, `quanto foi de delivery` | gasto do mês na categoria e quanto sobra do orçamento |
| `últimos` | os 5 últimos lançamentos (e de quem) |
| `metas` | quanto falta para cada meta |
| `desfazer` / `editar 250` | apaga ou corrige o valor do **seu** último lançamento |
| `ajuda` | lista tudo isso |

Junto da confirmação vêm avisos quando a categoria passa de 80% do orçamento, quando a fatura fecha em até 3 dias ou quando o limite está acabando.

**Custo:** usa a API oficial do WhatsApp (Meta). Responder mensagens que vocês mandam é grátis. O bot nunca manda mensagem por conta própria, que é o que a Meta cobra. Se você não cadastrar cartão de crédito na Meta, ela não tem como cobrar nada.

### Como ligar (uns 30 minutos, uma vez só)

**1. Banco (Supabase)**
1. Se o projeto estiver pausado, abra o painel do Supabase e clique em **Restore project**. Espere alguns minutos.
2. No **SQL Editor**, rode [`supabase/004_whatsapp.sql`](supabase/004_whatsapp.sql).
3. O resultado mostra o **BOT_SECRET**. Copie e guarde para o passo 3.

**2. Meta (WhatsApp)**
1. Em <https://developers.facebook.com>, entre com o Facebook e vá em **Meus apps → Criar app**. Escolha o caso de uso **Conectar-se com clientes pelo WhatsApp** (ou o tipo **Empresa**) e siga as telas. Se pedir, crie um portfólio empresarial (é grátis).
2. No menu do app, abra **WhatsApp → Configuração da API**:
   - A Meta já dá um **número de teste**. Copie a **Identificação do número de telefone** (Phone number ID).
   - Em **Para**, adicione o seu celular e o dela e confirme cada um com o código que chega no WhatsApp. O número de teste só conversa com até 5 números cadastrados, o que basta para vocês dois.
3. Gere um **token permanente** (o que aparece nessa tela vence em 24 horas):
   - Em <https://business.facebook.com/settings>, vá em **Usuários → Usuários do sistema → Adicionar** e crie um usuário com função de **Administrador**.
   - Em **Atribuir ativos**, dê a ele controle total do seu app.
   - Clique em **Gerar token**, escolha o app, a validade **Nunca** e as permissões `whatsapp_business_messaging` e `whatsapp_business_management`. Copie o token.
4. Em **Configurações do app → Básico**, copie a **Chave secreta do app** (App Secret).

**3. Vercel**
1. Em **Settings → Environment Variables**, cadastre:
   - `BOT_SECRET`: o valor do passo 1.
   - `WHATSAPP_TOKEN`: o token permanente.
   - `WHATSAPP_APP_SECRET`: a chave secreta do app.
   - `WHATSAPP_PHONE_NUMBER_ID`: a identificação do número.
   - `WHATSAPP_VERIFY_TOKEN`: uma senha qualquer que você inventa agora (ex.: `minha-senha-do-webhook`).
   - `VITE_WHATSAPP_NUMBER`: o número do bot, só dígitos com DDI (ex.: `15551234567`). É opcional e serve para o botão "Abrir no WhatsApp" no app.
2. Faça um novo deploy (**Deployments → ⋯ → Redeploy**) para as variáveis valerem.

**4. Ligar o webhook**
1. De volta na Meta, em **WhatsApp → Configuração**, na parte de **Webhook**, clique em **Editar**:
   - **URL de callback:** `https://SEU-APP.vercel.app/api/whatsapp`
   - **Token de verificação:** o mesmo `WHATSAPP_VERIFY_TOKEN`
2. Clique em **Verificar e salvar**.
3. Em **Campos do webhook**, assine o campo **messages**.

**5. Conectar cada um**
No app, vá em **Ajustes → WhatsApp → Conectar meu WhatsApp** e mande para o bot a mensagem que aparecer (`conectar ABC12345`). O código vale 15 minutos. Ela faz o mesmo no celular dela.

### Se algo não funcionar

- **O bot não responde nada:**
  - Confira se o campo **messages** está assinado no webhook.
  - Confira se o seu número está na lista **Para** do número de teste.
  - Veja os erros em **Vercel → seu projeto → Logs**.
- **"Assinatura inválida" nos logs:** o `WHATSAPP_APP_SECRET` está errado.
- **Respondia e parou depois de um dia:** você usou o token temporário. Gere o permanente (passo 2.3).
- **O app diz que o bot não foi instalado no banco:** rode o `004_whatsapp.sql`.
- **Rodou o `002` ou o `003` de novo:** rode o `004` de novo também. Eles fecham todas as funções para visitantes, inclusive as do bot.

## Estilos visuais

Em **Ajustes → Visual** cada pessoa escolhe o seu estilo:
- **Aurora**
- **Vidro**, inspirado no vidro líquido da Apple, que acompanha o modo claro/escuro do celular
- **Holográfico**
- **Risografia**
- **Reserva**

Para abrir direto em um deles, use `?visual=vidro` (ou `aurora`, `holo`, `riso`, `reserva`) no endereço. A escolha vale para o aparelho.

## Como usar no dia a dia

Toque em **+** (ou aperte **N** no computador) e escreva do seu jeito:

| Você escreve | O app entende |
|---|---|
| `mercado 230,50` | despesa do casal, paga por você, hoje, categoria Mercado |
| `tv 2.400 nubank 10x` | 10 parcelas no Nubank, cada uma na fatura certa (pelo dia de fechamento), sem perder centavos |
| `farmácia 85 só eu ontem` | despesa só sua, com data de ontem |
| `luz 210 marina pagou` | quem pagou foi ela (entra no acerto) |
| `aluguel 1650 conjunta` | pago pela conta conjunta |
| `+ freela 800` | renda extra sua |
| `caixinha 300` | aporte (vira investimento) |

Todos os campos aparecem preenchidos embaixo e dá para ajustar antes de salvar.

## Desenvolvimento

```bash
npm install
npm run dev      # http://localhost:5173 (modo demonstração se não houver .env.local)
npm test         # testes da lógica: parser, faturas, parcelas, divisão, acerto, importação e o bot do WhatsApp
npm run build
```

Para usar o Supabase localmente, copie `.env.example` para `.env.local` e preencha.

### Estrutura

```
src/domain/    regras puras e testadas: datas, dinheiro, fatura, parser, métricas do mês, importador
src/data/      Supabase / modo demonstração, fila offline, tempo real, estado global
src/screens/   Início, Lançamentos, Cartões, Planejar, Ajustes, Login
src/ui/        componentes (formulário de lançamento, gráficos SVG, folhas, ícones)
src/bot/       bot do WhatsApp: entende as mensagens (bot.ts) e conversa com a Meta e o Supabase (whatsapp.ts)
api/           whatsapp.ts: webhook do bot (Vercel Function)
supabase/      schema.sql: tabelas, regras de segurança, funções e tempo real; 004: bot do WhatsApp
```

### Decisões importantes

- **Segurança no banco (RLS):**
  - Cada casal só enxerga os próprios dados.
  - A renda de uma pessoa só pode ser criada, editada ou apagada por ela mesma.
  - O casal tem no máximo 2 pessoas.
- **Recorrências no servidor** (`ensure_recurring`): o salário dela aparece no mês mesmo que ela ainda não tenha aberto o app. Um índice único impede duplicar quando os dois celulares abrem juntos.
- **Offline primeiro:**
  - Toda alteração aparece na hora e vai para uma fila.
  - Sem internet, a fila espera e envia quando a conexão volta.
  - Os dados ficam em cache para abrir instantaneamente.
- **Cartão:** cada compra guarda a data real e o mês da fatura (`month`), calculado pelo dia de fechamento e de vencimento.
- **PWA com atualização automática:** um deploy novo no Vercel chega aos celulares sem ficar preso no cache.
