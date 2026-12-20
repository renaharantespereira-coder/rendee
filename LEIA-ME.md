# Rendee: como colocar no ar na Railway

Um app só faz tudo:

- `/` é a página de captação, com calculadora, formulário e agenda.
- `/admin` é o seu painel, protegido por senha. Ele mostra o funil, os leads, as reuniões e o custo por lead, e exporta planilha.
- O banco Postgres guarda cada visita, cada etapa do formulário, os leads e os agendamentos.
- Você recebe no WhatsApp um aviso a cada lead novo e a cada reunião marcada.

## 1. Subir o código

Escolha um dos dois caminhos.

**Pelo GitHub (recomendado):**
1. Crie um repositório privado.
2. Envie esta pasta inteira para ele. A pasta `node_modules` não vai junto.
3. Na Railway, clique em **New Project**, depois em **Deploy from GitHub repo** e escolha o repositório.

**Pela linha de comando:**
1. Instale a CLI da Railway.
2. Dentro desta pasta, rode `railway login`, depois `railway init` e por fim `railway up`.

## 2. Adicionar o banco

1. No projeto, clique em **+ New**, depois em **Database** e escolha **PostgreSQL**.
2. No serviço do app, abra **Variables** e crie a variável `DATABASE_URL` com o valor `${{Postgres.DATABASE_URL}}`.

As tabelas são criadas sozinhas na primeira vez que o app sobe.

## 3. Variáveis do app

| Variável | Obrigatória | Para que serve |
|---|---|---|
| `DATABASE_URL` | sim | Conexão com o banco. Use a referência do passo 2. |
| `ADMIN_PASSWORD` | sim | Senha do `/admin`. Use uma senha forte. O usuário pode ser qualquer um. |
| `NOTIFY_PHONE` | para avisos | Seu WhatsApp com 55 e DDD, por exemplo `5547999999999`. |
| `CALLMEBOT_APIKEY` | opcional | Avisos no seu WhatsApp pelo CallMeBot, de graça. Veja o passo 3.1. |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | opcional | Avisos no Telegram, de graça e pelo canal oficial. |
| `ZAPI_INSTANCE`, `ZAPI_TOKEN`, `ZAPI_CLIENT_TOKEN` | opcional | Para os avisos saírem pela Z-API. |
| `NOTIFY_WEBHOOK_URL` | opcional | Para usar outro serviço no lugar da Z-API, como Evolution API, n8n, Make ou Zapier. O app envia um JSON `{ text, phone }`. |
| `META_CAPI_TOKEN` | recomendado | Token da API de Conversões da Meta. Com ele, Lead e Schedule também são enviados pelo servidor, o que recupera conversões que o navegador perde. |
| `META_TEST_EVENT_CODE` | só para testar | Código da aba "Eventos de teste" do Gerenciador de Eventos. Apague depois de testar. |
| `DIAS_BLOQUEADOS` | opcional | Dias sem agenda, separados por vírgula. `12-25` bloqueia todo ano, e `2027-01-02` bloqueia só aquela data. O padrão é `12-25`. Se você criar a variável, inclua o `12-25` nela também. |
| `HORARIOS` | opcional | Horários da agenda, separados por vírgula. O padrão é `09:00,10:00,11:00,14:00,15:00,16:00,17:00,19:00`. |

Se nenhuma variável de aviso estiver configurada, o app continua funcionando normalmente. Os leads só não chegam no WhatsApp.

### 3.1 Avisos no WhatsApp com o CallMeBot (grátis)

1. Salve nos contatos do celular o número do CallMeBot que aparece em callmebot.com, na página da API de WhatsApp.
2. Mande pra esse contato, pelo WhatsApp, a mensagem: `I allow callmebot to send me messages`
3. O bot responde com a sua apikey. Se não chegar em 2 minutos, tente de novo no dia seguinte.
4. Na Railway, coloque `NOTIFY_PHONE` (seu número com 55 e DDD) e `CALLMEBOT_APIKEY` (a chave recebida).

O plano grátis do CallMeBot é feito para uso pessoal, e as mensagens podem atrasar alguns segundos. Quando o volume crescer, troque por um serviço pago, como a Z-API, ou use o Telegram.

## 4. Domínio rendee.com.br

1. No serviço, abra **Settings**, depois **Networking** e clique em **Custom Domain**.
2. Adicione `www.rendee.com.br` e também `rendee.com.br`.
3. A Railway mostra registros CNAME e TXT. Crie esses registros no seu DNS.

Atenção ao domínio sem www: a Railway exige CNAME na raiz, e o DNS do Registro.br não permite isso. Para resolver:

1. Crie uma conta gratuita na Cloudflare e adicione o domínio.
2. No Registro.br, troque os servidores DNS pelos que a Cloudflare indicar.
3. Na Cloudflare, crie os registros que a Railway pediu, com o proxy desligado (nuvem cinza) até o domínio ser verificado.

## 5. Pixel e campanhas

O Meta Pixel (ID 1184243840759819) já está instalado na página. Ele dispara:

- `PageView` a cada visita;
- `Lead` quando o dono conclui o cadastro, e `Schedule` quando marca a reunião;
- `form_start`, `calc_cta` e `lead_qualificado` como eventos personalizados.

`Lead` e `Schedule` também saem pelo servidor, pela API de Conversões, com o mesmo `event_id`. Assim a Meta junta os dois e não conta em dobro. Para ligar o envio pelo servidor, crie a variável `META_CAPI_TOKEN` na Railway.

Para testar:

1. No Gerenciador de Eventos, abra **Eventos de teste** e copie o código.
2. Coloque esse código na variável `META_TEST_EVENT_CODE`.
3. Preencha o formulário do site. Os eventos devem aparecer marcados como Navegador e Servidor.
4. Depois, apague a variável `META_TEST_EVENT_CODE`.

Use UTM nos anúncios, por exemplo `?utm_source=meta&utm_campaign=lancamento&utm_content=numero`. O painel mostra de qual campanha e de qual criativo veio cada lead.

## 6. Usar o painel

1. Acesse `https://seu-dominio/admin` e entre com a senha de `ADMIN_PASSWORD`.
2. Escolha o período e digite quanto gastou em anúncios nesse período. O painel calcula sozinho o custo por lead, por lead qualificado e por reunião. A meta é ficar abaixo de R$ 150 por reunião.
3. Mude o status de cada lead conforme avança: novo, agendado, conversou, fechou ou perdido.
4. O botão de WhatsApp em cada lead abre a conversa com a mensagem de confirmação já escrita.

## Rodar no seu computador

```
npm install
DATABASE_URL=postgres://usuario:senha@localhost:5432/rendee PGSSL=disable ADMIN_PASSWORD=teste npm start
```
