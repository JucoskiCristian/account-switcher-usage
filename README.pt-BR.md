# Account Switcher & Usage for Claude Code

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=CristianJucoski.account-switcher-usage-claude-code"><img alt="Versão" src="https://img.shields.io/github/package-json/v/JucoskiCristian/account-switcher-usage?label=release&amp;color=C15F3C"></a>
  <a href="https://github.com/JucoskiCristian/account-switcher-usage/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/JucoskiCristian/account-switcher-usage/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <img alt="VS Code 1.90+" src="https://img.shields.io/badge/VS%20Code-1.90%2B-0065B8">
  <img alt="Testado no macOS, Linux e Windows" src="https://img.shields.io/badge/testado%20em-macOS%20%7C%20Linux%20%7C%20Windows-444444">
</p>

Mantenha várias contas do Claude Code logadas e troque entre elas pela barra lateral ou pela barra de status do VS Code, sem fazer login de novo.

> **Não oficial.** Esta extensão é um projeto da comunidade. Não é feita, endossada nem suportada pela Anthropic. "Claude" é marca registrada da Anthropic.

[Read in English](README.md)

## O que faz

- Mostra na barra de status a conta que o Claude Code está usando.
- Lista as contas num painel lateral, com botões para ativar, renomear e remover. Abra uma conta para ver quanto dos limites já foi usado; a ativa fica sempre aberta.
- Mostra à esquerda da barra de status o uso de 5 horas e da semana da conta ativa, e o contexto da última sessão. Amarelo a partir de 60%, vermelho a partir de 80%; o resto segue o seu tema. Pelo menu **⋯** do painel, dá para ocultar o uso ou mudá-lo para a direita.
- Clicar na barra de status abre o painel. A troca leva um segundo e não abre o navegador.
- **Adicionar Conta** faz login numa conta nova numa pasta isolada, então a conta em uso continua logada.
- Mantém os logins salvos atualizados: quando o Claude Code renova um token, o novo é salvo.
- Funciona no macOS, Windows e Linux, e também em Remote SSH / WSL / Dev Containers (roda onde o Claude Code roda).

## Como usar

1. Instale a extensão. A barra de status mostra a sua conta atual do Claude Code.
2. Clique nela para abrir o painel lateral e clique em **Salvar** na conta marcada como *Em uso, não salva*. Se quiser, dê um nome como *Trabalho*.
3. Clique em **+ Nova** no topo do painel para adicionar outra conta. Um terminal roda `claude auth login`; conclua o login no navegador. A conta nova é salva e a atual continua ativa.
4. A partir daí, clique em **Ativar** numa conta do painel.

Depois de trocar, reinicie as sessões do Claude Code que já estavam abertas para que usem o novo login.

## Como funciona

O Claude Code guarda o login em dois lugares: os tokens (Chaves do macOS, ou `~/.claude/.credentials.json` no Windows e Linux) e os dados da conta (`oauthAccount` em `~/.claude.json`). A troca substitui exatamente essas duas coisas e nada mais: configurações, histórico, servidores MCP e logins de MCP são compartilhados entre as contas. Veja [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md).

## Segurança

- Os logins salvos ficam no SecretStorage do VS Code, criptografado pelo sistema operacional (Chaves, DPAPI, libsecret). Nunca vão para configurações, logs ou Settings Sync.
- Tokens só são passados a outros programas pela entrada padrão, nunca na linha de comando.
- As únicas requisições de rede são a verificação opcional de identidade e a consulta opcional de uso, as duas em `api.anthropic.com` e as mesmas que o Claude Code faz. Para desligar a de uso: `claudeAccounts.fetchUsage`.
- Sem telemetria e sem dependências em tempo de execução.

Detalhes e como reportar uma vulnerabilidade: [SECURITY.md](SECURITY.md).

## Limitações

- **Gerenciador de Credenciais do Windows**: versões novas do Claude Code estão migrando aos poucos o login do Windows para lá, num formato interno. Quando isso é detectado, a extensão para e avisa, em vez de arriscar o seu login. O suporte está planejado.
- O formato de armazenamento do Claude Code é interno e pode mudar. A extensão confere o que lê e se recusa a gravar quando algo parece desconhecido.
- `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` ou `CLAUDE_CODE_OAUTH_TOKEN` no ambiente têm prioridade sobre qualquer login salvo; a extensão avisa quando os encontra.

Use apenas contas que são suas e siga os termos da Anthropic para cada conta.

## Licença

[MIT](LICENSE)
