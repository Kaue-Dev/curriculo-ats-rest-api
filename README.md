# Currículo ATS API

API Fastify para extrair texto de currículos, gerar relatórios via Gemini e vender créditos com Mercado Pago Checkout Pro. Usa Node.js 24 LTS e PostgreSQL.

## Rodar localmente

1. Copie `.env.example` para `.env` e preencha `DATABASE_URL` e `GEMINI_API_KEY`. Crie a chave no [Google AI Studio](https://aistudio.google.com/apikey) e gere `PREMIUM_SOURCE_KEY` com `openssl rand -hex 32`. Guarde os segredos no backend.
2. Execute `npm ci` e `npm run prisma:deploy`.
3. Rode `npm run dev`. Configure o frontend para usar a URL da API.
4. Confira `GET /health`. A avaliação aceita PDF com texto selecionável e DOCX até 5 MB.

O frontend é o intermediário da API. Use o mesmo `INTERNAL_API_TOKEN` no backend e no servidor Next.js, com pelo menos 32 caracteres aleatórios. Em produção, configure `NODE_ENV=production`, a origem HTTPS do frontend e as chaves de ambiente. Mantenha o backend em rede privada quando possível. Se o painel administrativo antigo foi usado no navegador, rotacione o `ADMIN_TOKEN` ao atualizar. As rotas públicas do backend são o health check e o webhook autenticado pelo Mercado Pago.

O texto é extraído em um worker com limites de recursos. O Gemini recebe o texto necessário para gerar o relatório, com remoção de formatos comuns de e-mail, CPF e telefone. A prévia contém duas seções de dicas e o número de seções bloqueadas. Para o desbloqueio, o texto com identificadores comuns mascarados fica criptografado com AES-256-GCM até a geração completar ou a análise expirar em 24 horas. A rotina executada a cada minuto remove análises vencidas. Preserve a chave de criptografia entre reinícios para poder completar rascunhos já iniciados. A primeira execução ocorre na inicialização. O saldo de créditos e o registro do pagamento são preservados. Os limites de carga configurados são por processo e usam o IP da conexão com o backend. Atrás do Next.js, esse IP pode ser compartilhado. Dimensione `EVALUATIONS_PER_MINUTE` e `MAX_CONCURRENT_EVALUATIONS` de acordo com a capacidade e a cota do Gemini.

## Pagamentos

Para ativar o checkout, configure `MP_ACCESS_TOKEN`, `MP_WEBHOOK_SECRET`, `MP_WEBHOOK_URL` e `FRONTEND_URL` HTTPS. Deixe `MP_ENVIRONMENT=sandbox` para testes e cadastre a notificação de pagamento para `POST /webhooks/mercadopago`. Em produção, configure também `MP_COLLECTOR_ID`. O webhook consulta o pagamento na API do provedor e usa o valor, moeda e quantidade de créditos registrados no pedido. A assinatura original do webhook e o ID do pedido são obrigatórios.

O pedido usa uma referência própria. A confirmação verificada credita o saldo. Quando o relatório original ainda está disponível, o frontend solicita a geração das seções adicionais e um crédito é debitado somente se a geração for concluída. Quando ele já estiver desbloqueado ou expirado, os créditos ficam no saldo. Um estorno integral reverte os créditos do pedido uma única vez. Relatórios já liberados mantêm o acesso enquanto vigentes. Usos anteriores consomem os próximos créditos se o estorno superar o saldo atual.

Para testar a integração do provedor sem cobrar dinheiro real, use as [contas de teste do Checkout Pro](https://www.mercadopago.com.br/developers/pt/docs/checkout-pro-preferences/test-accounts) e uma URL HTTPS pública para o webhook e o retorno. Use uma janela anônima com o comprador de teste.

Ao atualizar uma implantação que já aceitava compras, reconcilie preferências ainda abertas do checkout antigo antes da troca. Os pagamentos e saldos históricos permanecem no banco. O webhook novo só concede créditos automaticamente para pedidos criados no fluxo novo.

## Verificações

- `npm test` roda os testes de extração, validação e projeção do relatório.
- Para executar também a integração, use um banco **isolado para testes**. Rode `npm run prisma:deploy` contra esse banco e atribua a mesma URL a `TEST_DATABASE_URL` ao executar `npm test`.
- `npm run prisma:validate` verifica o schema. `npm run list-models` ajuda a verificar a disponibilidade de modelos na conta Gemini.

## Publicar a demonstração de portfólio

O arquivo `render.yaml` configura a API como Web Service gratuito. Conecte o repositório no [Render](https://dashboard.render.com/) por **New → Blueprint** e selecione a branch escolhida para o portfólio. O blueprint instala as dependências, aplica as migrações e inicia a API.

Use um banco separado no plano **Free** do [Neon](https://console.neon.tech/), de preferência na região AWS US West (Oregon). Copie a URL **direta** em **Connect**, com TLS habilitado, para o campo `DATABASE_URL` do Render. Mantenha as outras variáveis solicitadas pelo blueprint no painel de ambiente.

| Variável | Valor |
| --- | --- |
| `FRONTEND_URL` | Origem pública da Vercel em HTTPS, por exemplo `https://seu-projeto.vercel.app`. |
| `GEMINI_API_KEY` | Chave de um projeto separado no [Google AI Studio](https://aistudio.google.com/apikey) sem faturamento habilitado, para se limitar à cota gratuita. |
| `INTERNAL_API_TOKEN` | Segredo aleatório, igual no backend e no frontend. Gere com `openssl rand -hex 32`. |
| `PREMIUM_SOURCE_KEY` | Outro segredo aleatório de 32 bytes em hexadecimal. Preserve o mesmo valor entre implantações. |

O modo `PORTFOLIO_DEMO=true` aceita somente o PDF fictício oferecido na interface. A análise é feita pelo Gemini e as dicas adicionais são geradas após a confirmação local do checkout. Use um banco separado das instalações com pagamentos reais. Nesse modo, deixe as credenciais `MP_*` vazias. O checkout vincula os créditos fictícios à sessão e não solicita dados bancários.

O limite persistente padrão é de 20 chamadas ao Gemini por dia. A prévia e a geração premium usam uma chamada cada. O contador diário segue o fuso da cota do Google. Os limites do próprio projeto Gemini ainda se aplicam. Relatórios ficam acessíveis por 24 horas e a limpeza ocorre enquanto a API está ativa ou quando o Render volta a iniciá-la.

Ao testar após um período ocioso, espere cerca de um minuto pela retomada da API. No Render, mantenha o plano **Free** e confira se o workspace está sem meio de pagamento para que a plataforma suspenda o serviço ao exceder os limites em vez de faturar excedentes. Não use verificações externas periódicas apenas para manter a instância ativa.

[Render Free](https://render.com/docs/free) · [Planos do Neon](https://neon.com/pricing) · [Preços e cotas do Gemini](https://ai.google.dev/gemini-api/docs/pricing) · [Termos do Gemini](https://ai.google.dev/gemini-api/terms#unpaid-services).
