# Currículo ATS · API

API em **Fastify** que extrai texto de currículos, gera avaliações com o **Gemini** e controla sessões, créditos e acesso ao relatório completo em **PostgreSQL**, via **Prisma**.

**[Abrir a demonstração](https://curriculo-ats-nextjs.vercel.app/)** · [Repositório do frontend](https://github.com/Kaue-Dev/curriculo-ats-nextjs) · [Health check público](https://curso-nodejs-apis-restful-production.up.railway.app/health)

## A API em execução

### Health check

O endpoint público `GET /health` responde com HTTP 200 e `{"status":"ok"}` quando a instância está respondendo.

![Captura do health check público da API retornando status ok](docs/screenshots/health.jpg)

### Resultado da análise no frontend

O Next.js renderiza o relatório devolvido pela API. A captura mostra uma avaliação do currículo fictício depois da liberação das seções adicionais.

![Relatório completo gerado pela API, com notas por seção e dicas de Formação](docs/screenshots/relatorio.jpg)

## Como a análise funciona

1. O Next.js recebe o arquivo e faz a chamada à API com o token interno e o cookie da sessão.
2. A API extrai o texto em um worker com limites de tamanho, memória e tempo. No modo demo, confere se o arquivo é idêntico ao PDF de exemplo. Fora da demo, aceita PDF com texto selecionável ou DOCX de até 5 MB.
3. O Gemini gera a prévia. A API valida a estrutura do retorno, calcula a nota e entrega as sugestões iniciais e as contagens de conteúdo bloqueado.
4. O checkout credita o saldo da sessão após a confirmação. A API solicita as dicas adicionais ao Gemini e debita um crédito somente se a geração e a liberação forem concluídas.

| Componente | Responsabilidade |
| --- | --- |
| [`src/routes/`](src/routes/) | Rotas de análise, saldo, checkout e webhook. |
| [`src/services/`](src/services/) | Extração, avaliação, cota da demo, criptografia do rascunho e retenção. |
| [`src/billing/`](src/billing/) e [`src/payments/`](src/payments/) | Saldo, registro de pedidos, idempotência e integração com o Mercado Pago. |
| [`prisma/`](prisma/) | Schema PostgreSQL e migrações versionadas. |
| [`test/`](test/) | Testes unitários e de integração com PostgreSQL. |

## Rotas principais

As rotas de análise e checkout são chamadas pelo Next.js. Quando configurado, o backend exige o segredo no cabeçalho `x-internal-token`. O histórico, os pedidos e os créditos são associados à sessão do navegador.

| Método e rota | Comportamento |
| --- | --- |
| `GET /health` | Health check público. |
| `GET /resume/demo-file` | Fornece o PDF fictício no modo demo. |
| `POST /resume/evaluate` | Recebe um arquivo multipart no campo `file` e gera a prévia. |
| `GET /resume/latest` | Recupera um relatório da sessão enquanto ele estiver disponível. |
| `POST /resume/unlock-latest` | Gera ou libera as seções adicionais com um crédito. |
| `GET /credits` | Consulta o saldo da sessão. |
| `POST /payments/mercadopago/create-checkout` | Cria o pedido no modo em uso e retorna a URL do checkout. |
| `GET /payments/mercadopago/checkouts/:id` | Consulta o status do pedido da sessão. |
| `POST /payments/demo/checkouts/:id/approve` | Confirma o pedido simulado no modo demo. |
| `POST /webhooks/mercadopago` | Recebe a notificação e verifica a assinatura e o pagamento com o provedor. |

## Rodar localmente

Use **Node.js 24**, npm, PostgreSQL e uma chave do [Google AI Studio](https://aistudio.google.com/apikey). Crie o banco local antes de aplicar as migrações.

1. Copie o [arquivo de exemplo](.env.example) para `.env` e preencha os valores da tabela.
2. Use `openssl rand -hex 32` duas vezes para gerar `INTERNAL_API_TOKEN` e `PREMIUM_SOURCE_KEY` com valores distintos.
3. Instale as dependências, aplique as migrações e inicie a API.

```bash
cp .env.example .env
# Edite .env com os valores do seu ambiente antes de continuar.
npm ci
npm run prisma:deploy
npm run dev
```

Em outro terminal, execute `curl -fsS http://localhost:3001/health`. Para testar pelo navegador, inicie também o [frontend](https://github.com/Kaue-Dev/curriculo-ats-nextjs).

| Variável | Configuração |
| --- | --- |
| `DATABASE_URL` | URL PostgreSQL. Na hospedagem da demo, use a conexão direta do Neon com TLS. |
| `FRONTEND_URL` | Origem do frontend, por exemplo `http://localhost:3000` no ambiente local. Use HTTPS em produção. |
| `GEMINI_API_KEY` | Chave disponível só na API. Na demo pública, use um projeto Gemini sem faturamento habilitado para se limitar à cota gratuita. |
| `GEMINI_MODEL` | Modelo usado na análise. O padrão é `gemini-3.5-flash-lite`. |
| `INTERNAL_API_TOKEN` | Mesmo segredo no backend e no Next.js. Obrigatório em produção e no modo demo. |
| `PREMIUM_SOURCE_KEY` | Chave de 32 bytes em hexadecimal para criptografar o rascunho. Preserve o valor entre implantações. |
| `PORTFOLIO_DEMO` | Defina `true` para aceitar o PDF fictício e ativar o checkout simulado. Use o mesmo modo no frontend. |
| `DEMO_DAILY_GEMINI_LIMIT` | Cota persistente da demo. O padrão é 20 chamadas por dia. |

### Pagamentos e dados

**Demonstração** · As credenciais do Mercado Pago ficam vazias. Os pedidos simulados pertencem à sessão, e reconfirmar um pedido aprovado não duplica créditos. A prévia e as dicas adicionais consomem uma chamada ao Gemini cada. A cota do provedor também se aplica.

**Mercado Pago Checkout Pro** · Use `PORTFOLIO_DEMO=false`. Preencha `MP_ACCESS_TOKEN`, `MP_WEBHOOK_SECRET`, `MP_WEBHOOK_URL` e `FRONTEND_URL` com as configurações do seu ambiente. Configure `MP_ENVIRONMENT=sandbox` para testes e `MP_COLLECTOR_ID` para produção. O webhook valida a assinatura, consulta o provedor e confere o pedido, o valor, a moeda e o recebedor quando configurado. Um estorno integral reverte os créditos do pedido uma única vez. Antes de atualizar uma instalação anterior, reconcilie pedidos que ainda estejam abertos no checkout antigo. [Contas de teste do Checkout Pro](https://www.mercadopago.com.br/developers/pt/docs/checkout-pro-preferences/test-accounts)

**Retenção** · Identificadores em formatos comuns de e-mail, CPF e telefone são mascarados antes do envio ao Gemini. A API criptografa o rascunho com AES-256-GCM e o remove após gerar o relatório completo ou quando a análise expira. O relatório fica disponível por até 24 horas. A limpeza de análises expiradas roda na inicialização e periodicamente enquanto a API está ativa. Saldos e registros de pagamento são mantidos.

### Verificações

```bash
npm test
npm run prisma:validate
```

Para incluir a integração, aplique as migrações em um PostgreSQL separado, passando a URL desse banco em `DATABASE_URL` ao rodar `npm run prisma:deploy`. Depois forneça a mesma URL em `TEST_DATABASE_URL` ao rodar `npm test`. Use `npm run list-models` para conferir os modelos disponíveis para a chave configurada.

## Publicação

A API da demo roda no **Railway** com PostgreSQL no **Neon** e frontend na **Vercel**.

1. Vincule o serviço no Railway à branch `main` e configure as variáveis de produção. Use `NODE_ENV=production` e mantenha as credenciais do Mercado Pago vazias no modo demo.
2. Configure `npm run prisma:deploy` como comando de pré-deploy, `npm start` como comando de início e `/health` como health check.
3. Aponte `FRONTEND_URL` para a origem HTTPS da Vercel. No frontend, ajuste `BACKEND_URL` para a URL pública do Railway, ative o modo demo e use o mesmo segredo de integração.
4. Confira o health check e percorra o fluxo pelo site público.

Ajuste `EVALUATIONS_PER_MINUTE` e `MAX_CONCURRENT_EVALUATIONS` conforme a capacidade da API. O limite por IP pode ser compartilhado por vários usuários quando o tráfego chega pelo Next.js. Deixe `ADMIN_TOKEN` vazio para desativar as rotas administrativas na demo.

O [blueprint do Render](render.yaml) permanece disponível para quem quiser hospedar a API no Render. Use um banco dedicado à demo ao operar também uma instalação com pagamentos reais.

[Pré-deploy no Railway](https://docs.railway.com/deployments/pre-deploy-command) · [Conexão PostgreSQL no Neon](https://neon.com/docs/connect/connect-intro) · [Preços e cotas do Gemini](https://ai.google.dev/gemini-api/docs/pricing)
