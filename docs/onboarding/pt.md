# Guia de primeiros passos do CodeWorks ERP

[English](en.md) · [Bahasa Indonesia](id.md) · [Español](es.md) · **Português (Brasil)** · [Français](fr.md) · [Deutsch](de.md) · [简体中文](zh.md) · [日本語](ja.md) · [हिन्दी](hi.md)

Este guia leva um novo usuário da instalação até a primeira venda e depois explica cada recurso, página por página. Você não precisa saber contabilidade. Leia em ordem até **Seu primeiro dia** e use o restante para consulta.

Os exemplos usam a Kopi Senja, uma distribuidora de café na Indonésia. Ela compra 20 pacotes de café em grãos e vende 5. Você pode acompanhar com esses números ou usar os seus.

**Você precisa de:** um PC com Windows e o arquivo de instalação. O aplicativo guarda todos os dados nesse PC e funciona sem internet.

> [!WARNING]
> Se for seguir o exemplo, use uma empresa de teste, não a sua empresa real. Depois que você lança uma fatura, ela fica registrada, e não é mais possível mudar o país nem a moeda.

## Instale o aplicativo e configure sua empresa

Execute o instalador e siga as etapas. Depois, abra o CodeWorks ERP pelo menu Iniciar. Na primeira vez, ele pede quatro coisas:

1. **Idioma.** Escolha um dos nove idiomas e clique em **Continuar**. Este guia usa o português do Brasil.
2. **Sua conta.** Escolha um nome de usuário e uma senha de pelo menos 8 caracteres e clique em **Criar conta**. Esta é a conta de administrador.
3. **Sua empresa.** Digite `Kopi Senja` como nome da empresa. Defina o país como Indonésia e a moeda como IDR e clique em **Continuar**.
4. **Seus módulos.** Clique em **Comércio ou distribuição**. O aplicativo marca os módulos adequados a esse tipo de negócio. Clique em **Começar a usar o CodeWorks ERP**.

Aparece uma janela com o título **Seus livros estão prontos**. Clique em **Pular por enquanto** para seguir este guia ou faça antes o tour de um minuto.

> [!WARNING]
> Em seguida, o aplicativo mostra seu **código de recuperação**, uma única vez. Anote-o e guarde-o fora deste computador: com ele você define uma nova senha se esquecer a sua. Não há e-mail de redefinição, porque sua conta existe apenas no seu PC.

## Conheça o aplicativo

Você começa no **Painel**, que mostra as vendas, o lucro e quanto os clientes devem a você. O menu à esquerda é organizado pelo tipo de trabalho:

| Grupo do menu | Páginas | Use para |
| --- | --- | --- |
| Vendas e clientes | Caixa de Varejo (PDV), Vendas, Clientes, CRM | Vender, faturar e ver quem deve a você |
| Compras e estoque | Compras, Fornecedores, Estoque | Registrar o que você compra e conferir o estoque |
| Operações | Manufatura, Projetos, Construção | Fabricar produtos e executar trabalhos para clientes |
| Finanças | Contabilidade, Conciliação bancária, Ativo imobilizado, Relatórios | Ver o lucro, o caixa e os impostos |
| Pessoas | Ponto, Licenças, Despesas, Folha de pagamento | Controlar as horas e pagar a equipe |
| Sistema | Configurações, Perfil da empresa, Backup, Log de auditoria, Lixeira | Cuidar do aplicativo e dos seus dados |

Você vê apenas os módulos que escolheu na configuração inicial. Um administrador pode ativar os outros em **Configurações > Módulos**. Desativar um módulo não apaga nada.

Dois atalhos poupam muitos cliques:

- **Ctrl+K** pesquisa em tudo. Digite `Nova fatura` ou o nome de um cliente e pressione Enter.
- **F1** abre a ajuda da página em que você está.

A lista **Primeiros passos**, no Painel, marca cada etapa da configuração quando você a conclui. Clique em Personalizar no Painel para adicionar, mover ou remover os quadros.

## Como as partes se conectam

Você informa cada coisa uma única vez. Quando você lança uma fatura de compra ou de venda, o estoque, a contabilidade e os relatórios são atualizados a partir dela.

```mermaid
flowchart TD
  suppliers["Fornecedores"] --> purchasing["<b>Compras</b><br>pedidos, faturas, devoluções"]
  manufacturing["Manufatura"] --> inventory["<b>Estoque</b><br>estoque em cada armazém"]
  crm["CRM, projetos, caixa"] --> sales["<b>Vendas</b><br>pedidos, faturas, devoluções"]
  purchasing -- "entrada" --> inventory
  inventory -- "saída" --> sales
  purchasing -- "o que você deve" --> accounting["<b>Contabilidade</b><br>feita para você sempre que um documento é lançado"]
  inventory -- "valor e custo do estoque" --> accounting
  sales -- "sua receita" --> accounting
  people["<b>Folha e despesas</b><br>salários, reembolsos"] --> accounting
  accounting --> reports["<b>Painel e Relatórios</b><br>lucro, caixa, quem deve a você, impostos"]
```

## Seu primeiro dia

Compre 20 pacotes de café, venda 5 e veja um lucro bruto de Rp 250.000. Os campos não citados aqui podem ficar como estão.

### Adicione um item, um cliente e um fornecedor

1. Abra **Estoque** e clique em **Novo item**. Informe o nome `Arabica Beans 1 kg`, a unidade `pacote`, o estoque mínimo `5`, o custo de compra `100000` e o preço de venda `150000`. Clique em **Salvar**.
2. Abra **Clientes** e clique em **Novo Cliente**. Informe o nome `Warung Melati` e o prazo de pagamento de `30` dias. Clique em **Salvar**.
3. Abra **Fornecedores** e clique em **Novo Fornecedor**. Informe o nome `Gayo Roasters` e o prazo de pagamento de `14` dias. Clique em **Salvar**.

### Compre mercadorias

1. Abra **Compras**, escolha a aba **Faturas** e clique em **Nova fatura**.
2. Escolha o fornecedor Gayo Roasters e o item Arabica Beans e informe a quantidade `20`. O custo e o imposto de 11% são preenchidos automaticamente.
3. Confira se o total é Rp 2.220.000 e clique em **Salvar**. A fatura agora é um rascunho.
4. Clique em **Lançar** e depois em **Lançar** de novo para confirmar. Os 20 pacotes já estão no estoque.

> [!NOTE]
> Um rascunho não altera nada. O lançamento atualiza o estoque e a contabilidade. Depois disso, não dá mais para editar o documento, só anular ou corrigir.

### Venda e receba

1. Abra **Vendas**, escolha a aba **Faturas** e clique em **Nova fatura**.
2. Escolha o cliente Warung Melati e o item Arabica Beans e informe a quantidade `5`.
3. Confira se o total é Rp 832.500 e clique em **Salvar**.
4. Clique em **Lançar** e confirme. Use **Imprimir / PDF** para entregar uma cópia ao cliente.
5. Quando o dinheiro chegar, clique em **Receber pagamento**, escolha Banco ou Caixa e clique em **Salvar recebimento**. A fatura agora aparece como **Paga**.

Para pagar o fornecedor, abra a fatura dele, clique em **Pagar fatura** e depois em **Salvar pagamento**.

### Confira o resultado

Abra **Relatórios**. A DRE (demonstração do resultado) mostra:

|  | Valor | De onde vem |
| --- | --: | --- |
| Receita líquida | Rp 750.000 | 5 pacotes a Rp 150.000, sem imposto |
| Custo das mercadorias vendidas | Rp 500.000 | 5 pacotes a Rp 100.000 |
| Lucro bruto | Rp 250.000 | Receita menos custo |

**Estoque** mostra os 15 pacotes que restam, no valor de Rp 1.500.000. O imposto que você cobrou não é receita, por isso não entra no lucro.

## Vendas e clientes

### Vendas

Todos os documentos de venda ficam aqui, com uma aba para cada tipo. A mercadoria só sai do estoque quando você lança uma fatura ou expede uma nota de entrega.

| Aba | Para que serve |
| --- | --- |
| Orçamentos | Uma proposta de preço. Quando o cliente aceitar, transforme-a em pedido ou fatura sem digitar tudo de novo |
| Pedidos | O que um cliente concordou em comprar. Confirme o pedido, depois entregue e fature |
| Notas de entrega | Mercadorias que saem do seu armazém. Um pedido pode ser enviado em várias entregas |
| Faturas | O que o cliente deve pagar. Registre aqui os pagamentos, totais ou parciais |
| Notas de Crédito | Devoluções e correções de preço em uma fatura lançada |
| Faturas Recorrentes | Rascunhos criados para você toda semana ou todo mês, para mensalidades ou assinaturas |
| Listas de preços | Preços especiais para grupos de clientes, como os de atacado, com preços menores para quantidades maiores |
| Comissão | Quanto cada vendedor ganha, com base nas vendas antes do imposto e menos as devoluções |
| Aging de Contas a Receber | Quem deve a você, agrupado pelo tempo de atraso |

Errou em uma fatura lançada? Use **Anular** para cancelar a fatura inteira ou **Nota de crédito** para corrigir uma parte.

### Clientes

A lista de clientes mostra os dados de contato, o prazo de pagamento, o saldo em aberto e a parte vencida. Clique em um cliente para ver todos os documentos dele, registrar um só pagamento para várias faturas com **Receber Pagamento** ou imprimir um extrato em **Razão de Contas a Receber**.

Para trazer uma lista que você já tem, clique em **Modelo**, preencha o arquivo do Excel e clique em **Importar**. Você vê uma prévia antes que algo seja salvo.

### CRM

O CRM acompanha uma possível venda do primeiro contato até o orçamento.

1. Adicione a pessoa ou empresa em **Contatos**.
2. Clique em **Novo negócio** no contato e informe o valor esperado.
3. Na aba **Funil**, use **Mover para** conforme o negócio avança.
4. Escolha **Ganhar**. O aplicativo cria o cliente e um rascunho de orçamento.

Use **Atividades** para ligações, reuniões e tarefas. Os lembretes aparecem no sino, no alto da tela. A equipe vê só os próprios contatos e negócios, e os administradores veem os de todos.

### Caixa de Varejo (PDV)

É um caixa rápido para lojas. Cada venda é uma fatura paga, então o estoque e a contabilidade são atualizados automaticamente.

1. Clique em **Abrir turno** e informe o dinheiro que já está na gaveta.
2. Escaneie um código de barras ou digite parte do nome do item.
3. Pressione **F9** para receber em dinheiro, cartão, transferência ou QRIS.
4. No fim do dia, clique em **Fechar turno** e informe o dinheiro contado. Qualquer diferença fica registrada.

## Compras e estoque

### Compras

Esta página cobre as compras, da solicitação de um funcionário até a fatura do fornecedor. Pequenas empresas muitas vezes só precisam de **Faturas**.

| Aba | Para que serve |
| --- | --- |
| Solicitações | A equipe pede a compra de algo e um administrador aprova |
| Pedidos de compra | O seu pedido a um fornecedor. Não altera o estoque nem o que você deve |
| Recebimentos de Mercadorias | Mercadorias que chegam antes da fatura. O estoque aumenta agora e você registra a fatura do recebimento depois |
| Faturas | O que você deve pagar a um fornecedor. Se as mercadorias ainda não foram recebidas, lançar a fatura também dá entrada delas no estoque |
| Custos de aquisição | Frete, impostos de importação e outros encargos, distribuídos entre as mercadorias a que pertencem |
| Notas de Débito (Devoluções) | Mercadorias devolvidas a um fornecedor. Elas reduzem o que você deve |
| Aging de contas a pagar | O que você deve, agrupado pelo tempo de atraso |

### Fornecedores

Esta lista funciona como a de Clientes, mas para as empresas de quem você compra. Defina o prazo de pagamento com cuidado, porque ele determina a data de vencimento de cada fatura. Abra um fornecedor e clique em **Pagar Faturas** para pagar várias faturas de uma vez.

### Estoque

O Estoque mostra o que você tem, em que quantidade e quanto vale. O aplicativo calcula o valor do estoque pelo custo médio de compra.

| Aba | Para que serve |
| --- | --- |
| Itens | Seus produtos e serviços, com preços e estoque mínimo |
| Lotes | Lotes e números de série, com datas de validade e o histórico do destino de cada um |
| Reabastecimento | Sugere o que comprar quando o estoque está baixo e cria rascunhos de pedidos de compra |
| Contagem e ajustes de estoque | Compare a prateleira com o aplicativo e corrija a diferença |
| Transferências entre armazéns | Mova mercadorias entre seus armazéns |
| Armazéns | Os locais onde você guarda o estoque |

Para controlar um item por lote ou número de série, defina o **Rastreio** ao criá-lo. As vendas passam a usar primeiro o lote que vence antes.

### Manufatura

Use esta página se você fabrica produtos a partir de outros.

1. Em **Listas de materiais**, liste os componentes de um produto acabado, além da mão de obra e dos custos indiretos.
2. Em **Ordens de produção**, escolha o que fabricar e em que quantidade.
3. Conclua a ordem de produção. Os componentes saem do estoque e os produtos acabados entram pelo custo real.

O **Plano de produção** compara os pedidos com o estoque e cria rascunhos de ordens de produção para o que falta.

## Finanças

### Contabilidade

Faturas de venda, faturas de compra e pagamentos geram seus próprios lançamentos contábeis, então na maioria dos dias você não precisa mexer nesta página.

| Aba | Para que serve |
| --- | --- |
| Plano de contas | A lista de contas, como caixa, vendas e aluguel, com seus saldos |
| Diário | Todos os lançamentos contábeis. Adicione um manualmente só para saldos iniciais e correções |
| Balancete e Razão | Todos os saldos em uma data ou todas as transações de uma conta |
| Caixa e bancos | Seus caixas e contas bancárias |
| Orçamento | Um plano anual por conta, comparado com os valores reais de cada mês |

**Fechar período** bloqueia tudo até uma data, para que ninguém altere por acidente um mês já encerrado. Um administrador pode reabri-lo.

### Conciliação bancária

Esta página confere seu extrato bancário com a contabilidade. Baixe o extrato em CSV no internet banking, clique em **Importar extrato** e depois em **Conciliar automaticamente**. Concilie as linhas restantes manualmente. Para uma tarifa bancária que ainda não está na contabilidade, use **Lançar a partir do extrato**.

### Ativo imobilizado

Registre equipamentos, veículos e imóveis que você mantém por anos. Todo mês, clique em **Executar depreciação** para registrar quanto do custo deles foi consumido. Executar duas vezes não causa problema, porque os meses já registrados são ignorados.

### Relatórios

Todos os relatórios podem ser impressos, salvos em PDF ou exportados em CSV.

| Sua pergunta | Relatório |
| --- | --- |
| Tive lucro? | DRE |
| O que eu tenho e o que eu devo? | Balanço Patrimonial |
| Para onde foi o dinheiro? | Fluxo de Caixa |
| O que aconteceu em uma conta? | Razão Geral |
| Quem compra mais e o que vende melhor? | Vendas por Cliente, Vendas por Item, Vendas por Período |
| Onde eu gasto mais? | Compras por Fornecedor |
| Quem está com pagamento atrasado e a quem eu devo? | Contas a Receber por Vencimento, Contas a Pagar por Vencimento |
| Quanto vale meu estoque? | Resumo de Estoque |
| Quanto IVA eu declaro? | IVA (PPN), com exportação e-Faktur para a Indonésia |

## Projetos e construção

As duas páginas mostram o lucro de cada trabalho feito para um cliente. Cada cobrança cria um rascunho de fatura, que você confere e lança em Vendas.

|  | Projetos | Construção |
| --- | --- | --- |
| Feito para | TI, consultoria e agências | Obras |
| Formas de cobrança | Preço fixo, horas trabalhadas ou mensalidade | Adiantamento e depois medições, como parte do valor do contrato |
| Controla | Tarifas da equipe, apontamentos de horas, tarefas e marcos | Orçamento comparado ao custo real, aditivos e materiais levados para a obra |
| Recurso especial | As horas podem ser marcadas como não faturáveis | Guarda a retenção até a entrega da obra |

Vincule as faturas de fornecedores ao projeto para que entrem como custos.

## Pessoas

Primeiro, adicione seus funcionários em **Folha de pagamento > Funcionários**. Para que alguém possa registrar o ponto, pedir licença ou solicitar reembolso de despesas, vincule a conta de usuário da pessoa ao cadastro de funcionário em **Ponto > Pessoas**.

### Ponto

A equipe clica em **Registrar entrada** e **Registrar saída**, ou um administrador importa o arquivo CSV de um relógio de ponto por digital ou reconhecimento facial. O **Relatório mensal** soma os dias e as horas de cada funcionário.

### Licenças

A equipe clica em **Solicitar licença** e escolhe o tipo e as datas. Os administradores aprovam as solicitações, definem os tipos de licença e escolhem quantos dias cada pessoa tem. A licença não remunerada aprovada pode ser descontada do salário. Essa opção fica desativada até que você a ative na aba **Folha de pagamento** da página Licenças.

### Despesas

A equipe pede o reembolso do que pagou pela empresa, com fotos dos recibos. Um administrador aprova o pedido e depois faz o pagamento em **A pagar**. Antes do primeiro pedido, adicione pelo menos um tipo de despesa em **Categorias**.

### Folha de pagamento

As regras de impostos e previdência social da Folha de pagamento são as da Indonésia: PPh 21, BPJS e o bônus de feriado THR.

1. Escolha o mês e clique em **Preparar folha**. Cada funcionário ativo recebe uma linha.
2. Edite as linhas para incluir horas extras, bônus ou dias não remunerados.
3. Escolha a conta bancária e clique em **Pagar e lançar**.
4. Imprima os contracheques e baixe o arquivo de transferência bancária.

## Administração do aplicativo

Só os administradores veem estas páginas. Antes da sua primeira fatura real, preencha o perfil da empresa, confira a numeração dos documentos e configure uma cópia de backup.

### Perfil da empresa e Configurações

O **Perfil da empresa** guarda o nome, o endereço, o ID fiscal e o logotipo que aparecem nos seus documentos. Todo o resto fica nas abas de **Configurações**:

| Aba | Para que serve |
| --- | --- |
| Localização | O idioma do aplicativo |
| Design de Documentos | A aparência das faturas e dos pedidos: logotipo, cores, conta bancária, assinatura e termos |
| Numeração de Documentos | Como são formados os números de faturas e pedidos, por exemplo INV-001/2026 |
| Taxas de Câmbio | As taxas de câmbio, se você compra ou vende em moeda estrangeira |
| Região e impostos | País, moeda e alíquotas de imposto. A região não pode mais ser alterada depois do primeiro documento |
| Faturamento eletrônico | Seus dados para os arquivos de fatura eletrônica Peppol. O aplicativo cria o arquivo, mas não o envia |
| E-mail | Seu próprio servidor de e-mail, para você enviar documentos pelo aplicativo |
| Módulos | Ative ou desative partes do aplicativo |
| Empresas | Administre várias empresas em um só aplicativo, cada uma com sua própria contabilidade |

### Usuários

Abra **Configurações** e clique em **Usuários** e depois em **Novo usuário**. Dê a cada pessoa a sua própria conta, para que você possa ver quem fez o quê.

| Função | O que pode fazer |
| --- | --- |
| Usuário | O trabalho diário, como vendas, compras e estoque |
| Administrador | Tudo, incluindo usuários, configurações, backups e aprovações |

Quando alguém sair da empresa, desative a conta. O histórico da pessoa é mantido.

### Backup

O aplicativo faz backup automaticamente todas as noites e mantém as 7 cópias mais recentes. Clique em **Fazer Backup Agora** antes de uma grande alteração, como uma importação.

Essas cópias ficam no mesmo PC, então não ajudam se ele quebrar ou for roubado. Em **Cópia automática para Google Drive / OneDrive**, clique em **Configurar** para manter uma cópia criptografada em outro lugar.

> [!WARNING]
> Anote a senha de recuperação da cópia criptografada. Você precisa dela para restaurar os dados em um novo PC. A restauração substitui tudo o que foi inserido depois daquele backup.

### Log de auditoria e Lixeira

O **Log de auditoria** mostra quem criou, alterou ou excluiu algo, e quando. Ninguém pode editá-lo. Na **Lixeira**, um administrador pode recuperar itens, clientes, fornecedores e rascunhos excluídos.

## Problemas comuns

Pressione **F1** primeiro: a ajuda explica a página em que você está e pode mostrar como ela funciona.

| Problema | O que fazer |
| --- | --- |
| O Windows mostra um aviso sobre o instalador | O instalador ainda não tem assinatura digital. Continue somente se você recebeu o arquivo da CodeWorks |
| Uma página deste guia não aparece no seu menu | Peça a um administrador para ativá-la em **Configurações > Módulos**. A Folha de pagamento e as páginas de Sistema são só para administradores |
| O estoque não mudou depois de uma compra ou venda | O documento ainda é um rascunho. Abra-o e clique em **Lançar** |
| Você não consegue editar uma fatura de venda ou de compra | Ela já foi lançada. Anule-a ou use uma nota de crédito ou uma devolução |
| Você não consegue anular uma fatura | Primeiro, anule os pagamentos e as notas de crédito dela |
| Você não consegue salvar ou lançar com uma data antiga | Esse mês está fechado. Um administrador pode reabri-lo em **Contabilidade** |
| Um usuário esqueceu a senha | Um administrador a redefine na página **Usuários** |
| O único administrador esqueceu a senha | Clique em **Esqueceu sua senha?** na página de login e digite o código de recuperação. Sem código, só outro administrador pode redefinir a senha. Confira na página **Usuários** se você tem um código |
