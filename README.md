# Monday Widget

Widget de área de trabalho para Windows que mostra os seus itens do [monday.com](https://monday.com) numa janela pequena e sem bordas. Com ele você muda o status, se atribui a uma tarefa e abre os detalhes sem precisar abrir o navegador.

Feito com [Tauri 2](https://tauri.app). O frontend é HTML/JS puro e o backend é Rust. O binário é pequeno e usa pouca memória.

## Funcionalidades

- **Meus itens**: lista os itens em que você aparece em alguma coluna de pessoas, nos quadros escolhidos.
- **Itens sem responsável** (opcional): mostra também os itens sem ninguém atribuído, para você pegar com um clique.
- **Trocar status** direto na lista, com as cores e opções da própria coluna do monday.
- **Atribuir-se / sair** de um item.
- **Prazos** em formato amigável (Hoje, Amanhã, Atrasado…).
- **Janela de detalhes** do item.
- **Atualização automática** num intervalo configurável.
- **Fixo na área de trabalho ou sempre visível**, alternado pelo botão de alfinete.
- **Ícone na bandeja**: clique esquerdo mostra ou oculta o widget; o menu tem "Atualizar agora" e "Sair".
- **Iniciar com o Windows** (opcional).
- Posição e tamanho da janela ficam salvos entre execuções.

## Segurança do token

O token da API fica guardado no **Gerenciador de Credenciais do Windows**, nunca em arquivo nem no `localStorage`. As requisições ao monday são feitas pelo processo nativo (Rust), então o token não passa pelo frontend.

## Instalação (usuário final)

1. Baixe o instalador `Monday Widget_x.y.z_x64-setup.exe` (gerado pelo build, veja abaixo).
2. Execute o instalador.
3. Abra o **Monday Widget**. Ele aparece na tela e na bandeja do sistema.

## Primeiro uso

1. **Pegue o seu token da API no monday**: clique no seu avatar → **Developers** → **My access tokens** → **Show/Copy**. (Ou: avatar → *Administração* → *Conexões* → *API*, dependendo do plano.)
2. No widget, clique em **⚙ Configurações**.
3. Cole o token e salve.
4. Escolha a **área de trabalho** e, se quiser, os **quadros** específicos. Limitar os quadros deixa a busca bem mais rápida.
5. Ajuste o intervalo de atualização e as opções de exibição: mostrar concluídos, mostrar sem responsável e iniciar com o Windows.

Para remover o token, use o botão **Limpar** nas configurações.

### Como o widget interpreta os quadros

- **Responsável**: qualquer coluna do tipo *Pessoas*. Colunas com nomes como "Responsável", "Owner" ou "Dono" têm prioridade.
- **Status**: a coluna de status chamada "Status", "Situação", "Etapa" etc. Se não houver, usa a primeira que tiver valor.
- **Prazo**: a coluna de data chamada "Prazo", "Entrega", "Due" etc.
- **Concluído**: a opção marcada como "done" no monday ou, na falta dela, rótulos como *Feito*, *Concluído*, *Done*…

## Desenvolvimento

### Pré-requisitos

- [Node.js](https://nodejs.org) 18 ou mais recente
- [Rust](https://rustup.rs) (toolchain estável, MSVC)
- Pré-requisitos do Tauri para Windows: **Microsoft C++ Build Tools** e **WebView2** (já vem no Windows 11). Veja o [guia oficial](https://tauri.app/start/prerequisites/).

### Rodando

```bash
git clone https://github.com/AFS12/monday-widget.git
cd monday-widget
npm install
npm run dev
```

O `npm run dev` compila o Rust e abre o widget. Alterações em `src/` são recarregadas.

### Gerando o instalador

```bash
npm run build
```

O instalador NSIS é gerado em:

```
src-tauri/target/release/bundle/nsis/
```

### Estrutura

```
src/                  Frontend (sem bundler)
  index.html          Janela principal (lista + configurações)
  main.js             Lista "Meus itens", configurações, atualização
  detail.html/.js     Janela de detalhes do item
  common.js           API GraphQL, status, pessoas, helpers de UI
  style.css
src-tauri/
  src/main.rs         Token (keyring), chamadas à API, bandeja, janelas
  tauri.conf.json     Configuração da janela e do bundle
  capabilities/       Permissões das janelas
```

## Licença

[GPL-3.0](LICENSE)
