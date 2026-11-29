(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AppHelp = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const p = (text) => ({ type: 'paragraph', text });
  const ul = (items) => ({ type: 'list', items });
  const ol = (items) => ({ type: 'steps', items });
  const note = (tone, title, text) => ({ type: 'callout', tone, title, text });
  const table = (headers, rows) => ({ type: 'table', headers, rows });
  const section = (title, ...blocks) => ({ title, blocks });

  const categories = [
    { id: 'start', title: 'Começar aqui', description: 'Visão geral, primeiro acesso e navegação.' },
    { id: 'zaps', title: 'Zaps e conexão', description: 'Criação, edição, pareamento e status do WhatsApp.' },
    { id: 'ai', title: 'IA, provedores e treinamentos', description: 'Modelos, chaves, personalidade e conhecimento.' },
    { id: 'chat', title: 'Conversas e contatos', description: 'Atendimento, autorizações e horários.' },
    { id: 'audio', title: 'Áudio e transcrição', description: 'Mensagens de voz, fila e motor de transcrição.' },
    { id: 'dashboard', title: 'Dashboard', description: 'Estatísticas, uso e teste do atendimento.' },
    { id: 'billing', title: 'Assinaturas e faturas', description: 'Planos, vencimentos, pagamentos e ajustes.' },
    { id: 'automation', title: 'Campanhas e agente', description: 'Mensagem automática e assistente do painel.' },
    { id: 'server', title: 'Servidor, backup e segurança', description: 'VPS, dados, recuperação e privacidade.' },
    { id: 'logs', title: 'Log e auditoria', description: 'Histórico de eventos e interações de cada Zap.' },
    { id: 'troubleshooting', title: 'Solução de problemas', description: 'Diagnóstico rápido quando algo não funciona.' },
    { id: 'reference', title: 'Glossário', description: 'Significado dos termos usados no sistema.' }
  ];

  const articles = [
    {
      id: 'visao-geral',
      category: 'start',
      title: 'Visão geral do Assistente do Zap',
      summary: 'Entenda o que é um Zap, onde o sistema roda e como uma mensagem percorre o atendimento.',
      keywords: ['o que é', 'arquitetura', 'como funciona', 'VPS', 'cliente', 'WhatsApp', 'IA'],
      featured: true,
      sections: [
        section('O que é o sistema', p('O Assistente do Zap é um painel para criar e administrar assistentes de WhatsApp. Cada assistente é chamado de Zap. Um Zap reúne conexão com um número, provedor e modelo de IA, personalidade, treinamentos, regras de atendimento, contatos e assinatura.'), p('O cliente final fala apenas pelo WhatsApp. Você, como operador, usa o app para configurar, conectar, acompanhar e corrigir cada Zap.')),
        section('Onde o sistema roda', ul([
          'O app do PC é o painel de controle. Ele se conecta ao backend da VPS por HTTPS e recebe atualizações em tempo real.',
          'A VPS mantém o WhatsApp, a IA, as filas, o áudio, as assinaturas e os dados funcionando mesmo com o app do PC fechado.',
          'O WhatsApp do cliente é o canal de conversa. O número do Zap precisa estar conectado e com status pronto para responder.',
          'O motor local de transcrição é um serviço separado na VPS. Se ele parar, os áudios aguardam na fila e o atendimento por texto continua.'
        ]), note('info', 'Modo somente VPS', 'O painel não deve ser usado como servidor principal. O processamento real acontece na VPS; fechar o app do PC não desliga os Zaps.')),
        section('Fluxo de uma mensagem', ol([
          'O contato envia uma mensagem para o número conectado ao Zap.',
          'O sistema identifica remetente, conversa, tipo de mensagem e regras de atendimento.',
          'Se a mensagem for aceita, a IA recebe o texto, a personalidade, os treinamentos e o contexto recente da conversa.',
          'A resposta é verificada e pode ser dividida em partes antes do envio.',
          'O Zap envia a resposta pelo WhatsApp e o registro aparece no log do Zap.',
          'Se o dono do número responder manualmente, o sistema evita que a IA continue por cima.'
        ])),
        section('Por onde começar', ul([
          'Crie o Zap com nome e telefone corretos.',
          'Cadastre e selecione um provedor de IA com chave válida.',
          'Escolha personalidade, modelo e treinamentos.',
          'Conecte o número pelo código de pareamento.',
          'Faça um teste real a partir de outro telefone.',
          'Acompanhe o log e as estatísticas para confirmar o funcionamento.'
        ]))
      ],
      related: ['primeiros-passos', 'criar-editar-zap', 'log-zaps', 'limites-cuidados']
    },
    {
      id: 'primeiros-passos',
      category: 'start',
      title: 'Primeiros passos: do login ao primeiro teste',
      summary: 'Checklist prático para colocar um Zap novo para funcionar sem pular etapas.',
      keywords: ['configurar', 'instalar', 'iniciar', 'teste', 'login', 'senha', 'checklist'],
      featured: true,
      sections: [
        section('Antes de começar', ul([
          'Tenha o endereço HTTPS da VPS e a senha administrativa do painel.',
          'Use um telefone com WhatsApp ativo e que possa receber o código de pareamento.',
          'Tenha uma chave de API de um provedor de IA compatível.',
          'Prepare um texto curto explicando o negócio, o atendimento e as respostas esperadas.'
        ]), note('warning', 'Senhas diferentes', 'A senha do painel não é a senha SSH da VPS. A senha do painel autentica você no app; a senha SSH serve para acesso administrativo ao servidor.')),
        section('Checklist de configuração', ol([
          'Entre no app usando a URL da VPS e a senha administrativa.',
          'Abra Provedores, cadastre o provedor, informe a chave e descubra ou cadastre os modelos.',
          'Use o teste do provedor para confirmar que a chave e o modelo respondem.',
          'Crie o Zap com o nome do negócio e o telefone com DDI e DDD, somente dígitos.',
          'No painel do Zap, selecione provedor, chave, modelo e personalidade.',
          'Adicione treinamentos com as informações que a IA deve usar.',
          'Defina horário de atendimento e contatos bloqueados, se necessário.',
          'Clique em Conectar e use o código de pareamento no WhatsApp do número do Zap.',
          'Espere o status ficar pronto e faça um teste a partir de outro número.',
          'Confira a resposta, o log e as estatísticas.'
        ])),
        section('Como confirmar que deu certo', ul([
          'O Zap aparece como conectado, sem erro de autenticação.',
          'A mensagem de teste aparece como recebida no log.',
          'A resposta da IA aparece completa e é enviada ao contato.',
          'Não aparece uma segunda recebida fantasma depois do envio.',
          'O dashboard registra a resposta como atividade do dia.'
        ]), note('success', 'Teste recomendado', 'Envie uma pergunta que só pode ser respondida usando o treinamento. Isso valida conexão, IA e conhecimento ao mesmo tempo.')),
        section('Se algo falhar', p('Use a categoria Solução de problemas. Comece pelo status do Zap, depois pelo teste do provedor e por fim pelo log. O log mostra a ordem real dos eventos e ajuda a localizar a etapa que falhou.'))
      ],
      related: ['visao-geral', 'provedores', 'criar-editar-zap', 'conectar-whatsapp', 'problemas-conexao']
    },
    {
      id: 'navegacao-interface',
      category: 'start',
      title: 'Como navegar pela interface',
      summary: 'Saiba para que servem a barra lateral, o dashboard, o painel do Zap e as telas de configuração.',
      keywords: ['menu', 'sidebar', 'barra lateral', 'tela', 'painel', 'salvar', 'voltar'],
      sections: [
        section('Barra lateral', p('A barra lateral reúne as áreas principais do app. Use-a para alternar entre dashboard, Zaps, provedores, treinamentos, assinaturas, campanhas, servidor e Ajuda. A opção Ajuda fica na parte inferior e abre esta central de conhecimento.')),
        section('Dashboard', p('O dashboard mostra a visão geral da operação, estatísticas de uso, atividade do dia e o agente do painel. É um bom lugar para acompanhar respostas, picos de movimento e testar o atendimento.')),
        section('Lista de Zaps e painel do Zap', p('Na lista de Zaps, selecione um assistente para abrir seu painel. O painel reúne status, conexão, personalidade, modelo, provedores, treinamentos, contatos, horários, log e estatísticas. Use Voltar para retornar à lista sem apagar nada.')),
        section('Salvar e aplicar', ul([
          'Alterações de campos do painel são aplicadas quando você clica em Salvar alterações.',
          'Algumas opções, como resposta automática, resposta instantânea e seleção de provedor, são salvas imediatamente.',
          'Uma mensagem de sucesso não substitui o teste real. Depois de mudar IA ou conexão, envie uma mensagem de teste.',
          'Se o app estiver em modo remoto, o salvamento é enviado à VPS. Aguarde a confirmação antes de fechar.'
        ])),
        section('Log, confirmações e avisos', p('O log do Zap é um histórico de eventos, não um terminal. As confirmações internas do app protegem ações como apagar um Zap. Leia o aviso antes de confirmar, pois algumas ações removem sessões ou arquivos.')),
        section('Atalhos da Ajuda', ul([
          'Use a busca para encontrar por nome, função ou sintoma.',
          'Digite / com a Ajuda aberta para ir ao campo de busca.',
          'Pressione Esc para fechar a Ajuda.',
          'Os artigos relacionados permitem continuar a leitura sem voltar à busca.'
        ]))
      ],
      related: ['dashboard-estatisticas', 'criar-editar-zap', 'log-zaps']
    },
    {
      id: 'limites-cuidados',
      category: 'start',
      title: 'Limites, capacidade e cuidados com o WhatsApp',
      summary: 'Entenda os limites práticos de memória, fila, custo e uso do número antes de aumentar a operação.',
      keywords: ['limite', 'memória', 'RAM', '30 zaps', 'bloqueio', 'custo', 'capacidade'],
      sections: [
        section('Capacidade da VPS', p('Cada Zap conectado mantém uma sessão do WhatsApp e um processo de navegador. O consumo varia conforme tráfego, mídia e cache. Como referência, uma sessão pode consumir cerca de 150–300 MB, mas esses números não são uma garantia.'), table(['Cenário', 'Orientação'], [
          ['Uso leve a moderado', 'Planeje margem de RAM e valide com todos os Zaps conectados.'],
          ['Muitos áudios', 'O motor de transcrição também consome CPU e memória; a fila evita explosão de processos.'],
          ['RAM constantemente alta', 'Reduza Zaps simultâneos, revise mídias/cache ou amplie a VPS.'],
          ['Swap diário ou envio lento', 'Trate como sinal de capacidade insuficiente ou sessão instável.']
        ])),
        section('Custos de IA', ul([
          'Provedores e modelos podem ter preços, cotas e limites diferentes.',
          'Modo automático e fallback podem tentar mais de um modelo e aumentar o consumo.',
          'Áudio local não consome API de transcrição, mas a resposta final ainda usa o provedor de IA.',
          'Fallback externo de áudio, quando habilitado, pode gerar custo adicional.',
          'Acompanhe estatísticas e defina limites comerciais adequados ao seu plano.'
        ])),
        section('Riscos do número', ul([
          'O sistema não usa a API oficial do WhatsApp. Automação inadequada pode causar bloqueio temporário ou permanente.',
          'Evite disparos em massa, mensagens repetitivas e comportamento artificial.',
          'Não abra duas instâncias do mesmo Zap ao mesmo tempo.',
          'Mantenha conversas naturais e ofereça atendimento humano quando necessário.'
        ]), note('warning', 'Não há promessa de disponibilidade total', 'Internet, WhatsApp, provedores de IA e VPS são serviços externos. O app reduz riscos e filtra mensagens, mas não pode garantir que o número nunca será bloqueado.')),
        section('Dados e privacidade', p('Conversas, logs e treinamentos podem conter dados pessoais. Colete apenas o necessário, restrinja acessos, defina retenção e mantenha backups protegidos. Veja Privacidade e LGPD.'))
      ],
      related: ['audio-transcricao', 'boas-praticas-ia', 'backup-seguranca', 'privacidade-lgpd', 'servidor-vps']
    },
    {
      id: 'criar-editar-zap',
      category: 'zaps',
      title: 'Criar, editar e apagar um Zap',
      summary: 'Passos e cuidados para cadastrar um assistente e manter suas opções principais.',
      keywords: ['criar zap', 'editar', 'apagar', 'excluir', 'nome', 'telefone', 'ativado'],
      featured: true,
      sections: [
        section('Criar um Zap', ol([
          'Abra a área Zaps e escolha a opção de adicionar.',
          'Informe um nome fácil de identificar, normalmente o nome do negócio.',
          'Informe o telefone do WhatsApp com DDI e DDD, somente dígitos.',
          'Salve o Zap.',
          'Configure provedor, modelo, personalidade e treinamentos no painel.',
          'Conecte o número e faça um teste.'
        ]), note('info', 'Telefone correto', 'O número cadastrado é usado no pareamento e na identificação do dono. Um número errado pode impedir a conexão ou confundir o autochat.')),
        section('Editar opções', ul([
          'Nome: altera apenas a identificação no painel.',
          'Telefone: deve corresponder ao número que será conectado.',
          'Zap ativado/desativado: controla se o assistente pode atender.',
          'Resposta automática: liga ou desliga a resposta da IA.',
          'Resposta instantânea: remove o sorteio de espera antes da digitação.',
          'Personalidade, área, provedor, chave, modelo e treinamentos: definem como a IA responde.',
          'Horário e contatos: definem quando e para quem a IA responde.'
        ])),
        section('Salvar alterações', p('Use Salvar alterações no painel para aplicar as mudanças. A auditoria do log registra as opções alteradas depois que a gravação tem sucesso. Se você salvar sem mudar nada, não deve aparecer um evento de configuração.')),
        section('Apagar um Zap', p('A exclusão remove o assistente e pode mover sessões e dados relacionados para a lixeira do servidor. Leia a confirmação antes de aceitar. Se o Zap assinante ou dados precisam ser preservados, faça backup e exporte o que for necessário antes de apagar.'), note('danger', 'Ação destrutiva', 'Não apague um Zap para tentar resolver uma falha temporária. Primeiro verifique status, log, provedor e assinatura. A exclusão não é o mesmo que desconectar.')),
        section('Depois de criar ou editar', ul([
          'Confira se as alterações apareceram no log do Zap.',
          'Teste a IA com uma pergunta real.',
          'Teste uma mensagem de áudio se o atendimento por voz for importante.',
          'Confira se o horário e os contatos estão corretos.'
        ]))
      ],
      related: ['conectar-whatsapp', 'provedores', 'personalidade', 'treinamentos', 'log-zaps']
    },
    {
      id: 'conectar-whatsapp',
      category: 'zaps',
      title: 'Conectar o WhatsApp por código de pareamento',
      summary: 'Conecte o número do Zap pelo celular e saiba quando a sessão está realmente pronta.',
      keywords: ['conectar', 'pareamento', 'código', 'QR', 'WhatsApp', 'dispositivos', 'ready'],
      featured: true,
      sections: [
        section('Requisitos', ul([
          'O Zap precisa ter um telefone válido cadastrado.',
          'O telefone precisa ter WhatsApp ativo e acesso à internet.',
          'O servidor precisa estar no ar e o Zap não pode estar suspenso por assinatura.',
          'O número não deve estar conectado simultaneamente em outra instância do mesmo Zap.'
        ])),
        section('Passo a passo', ol([
          'Abra o painel do Zap e clique em Conectar.',
          'Aguarde a janela de conexão gerar o código de pareamento.',
          'No celular do número do Zap, abra WhatsApp.',
          'Vá em Dispositivos conectados ou Aparelhos conectados.',
          'Escolha Conectar um dispositivo.',
          'Selecione Conectar com número de telefone.',
          'Digite o código exibido no painel e confirme.',
          'Volte ao app e aguarde o status do Zap ficar pronto.'
        ]), note('warning', 'O código expira', 'Códigos de pareamento duram poucos minutos. Se expirar, gere um novo código no painel; não tente reutilizar um código antigo.')),
        section('Status esperados', table(['Status', 'Significado'], [
          ['Conectando', 'O servidor está iniciando a sessão do WhatsApp.'],
          ['Aguardando pareamento', 'O código foi gerado e falta concluir no celular.'],
          ['Autenticado', 'O login foi aceito, mas a sincronização ainda pode estar em andamento.'],
          ['Pronto', 'A sessão está conectada e o Zap pode operar.'],
          ['Desconectado', 'Não há sessão ativa; pode ser necessário conectar novamente.'],
          ['Falha de autenticação', 'A sessão foi recusada ou expirou; refaça o pareamento.']
        ])),
        section('Gerar novo código', p('Use gerar novo código quando trocar de celular, remover o aparelho vinculado, perder a sessão ou o código expirar. O procedimento substitui a sessão anterior. Durante a troca, o Zap pode ficar desconectado até a nova conexão terminar.')),
        section('Boas práticas', ul([
          'Não feche o app durante o pareamento; o painel mostra o andamento.',
          'Não conecte o mesmo número em dois Zaps.',
          'Depois de pronto, faça um teste real e confira o log.',
          'Se o status cair com frequência, verifique internet, energia da VPS e logs do servidor.'
        ]))
      ],
      related: ['status-reconexao', 'criar-editar-zap', 'autochat', 'problemas-conexao']
    },
    {
      id: 'status-reconexao',
      category: 'zaps',
      title: 'Status, reconexão e falhas de sessão',
      summary: 'Interpretar os estados do Zap e escolher a ação correta sem apagar a sessão.',
      keywords: ['status', 'reconectar', 'desconectado', 'auth_failure', 'sessão', 'queda'],
      sections: [
        section('Como ler o status', p('O status do painel mostra o estado atual da conexão na VPS. Um badge de erro recente não significa necessariamente que o Zap está offline agora; use o status de conexão e o log para confirmar.')),
        section('O que fazer em cada estado', table(['Situação', 'Ação recomendada'], [
          ['Pronto', 'Apenas monitore e teste quando houver mudança de configuração.'],
          ['Conectando há muito tempo', 'Verifique internet, VPS, telefone cadastrado e logs; evite abrir várias conexões.'],
          ['Aguardando código', 'Conclua o pareamento ou gere um novo código se expirou.'],
          ['Desconectado', 'Clique em Conectar. Se repetir, revise sessão e servidor.'],
          ['Falha de autenticação', 'Gere novo código e faça o pareamento novamente.'],
          ['Erro de página ou protocolo', 'O sistema pode tentar recuperar sozinho; confira o log antes de forçar reinício.'],
          ['Suspenso por assinatura', 'Regularize a fatura; não é um problema do WhatsApp.']
        ])),
        section('Reconexão automática', p('O servidor pode tentar reconectar sessões salvas e recuperar mensagens que chegaram durante uma queda. A reprocessagem usa identificadores para não responder à mesma mensagem duas vezes. Ainda assim, teste o Zap depois de uma reconexão.')),
        section('Quando forçar uma nova conexão', ul([
          'Depois de trocar o telefone ou o chip.',
          'Depois de remover o aparelho vinculado no WhatsApp.',
          'Quando o status insistir em falha de autenticação.',
          'Quando houver conflito de sessão ou instância duplicada.'
        ]), note('warning', 'Não force reinício sem motivo', 'Desconectar e reconectar pode interromper atendimentos e filas. Use essa opção quando houver sintoma claro, não como primeira tentativa para qualquer erro.')),
        section('Depois da reconexão', ol([
          'Confirme o status pronto.',
          'Envie uma mensagem de teste.',
          'Confira se a resposta aparece no log.',
          'Verifique se o dashboard registrou a atividade.',
          'Observe nas próximas horas se a sessão volta a cair.'
        ]))
      ],
      related: ['conectar-whatsapp', 'log-zaps', 'servidor-vps', 'problemas-conexao']
    },
    {
      id: 'autochat',
      category: 'zaps',
      title: 'Autochat e intervenção do dono do número',
      summary: 'Entenda como mensagens enviadas ao próprio número são tratadas e como evitar loops da IA.',
      keywords: ['autochat', 'próprio número', 'loop', 'dono', 'resposta manual', 'anti-loop'],
      sections: [
        section('O que é autochat', p('Autochat permite usar o próprio número do Zap como origem de teste ou como entrada manual para a IA. Uma mensagem enviada ao próprio número pode ser interpretada como nova interação, desde que não seja um envio feito pela própria automação.')),
        section('Como a IA evita responder a si mesma', ul([
          'Envios feitos pelo app são marcados antes da entrega.',
          'O identificador da mensagem enviada é guardado para reconhecer reentregas do WhatsApp.',
          'O corpo da mensagem e marcadores temporários ajudam a distinguir o envio da IA.',
          'Quando o dono responde manualmente, a IA cancela ou interrompe a resposta automática para não falar por cima.'
        ])),
        section('Usar autochat para testar', ol([
          'Conecte o Zap e aguarde o status pronto.',
          'No mesmo número, envie uma mensagem para você mesmo.',
          'Aguarde a IA gerar e enviar a resposta.',
          'Confira no log uma recebida, a resposta da IA e o envio.',
          'Não deve aparecer uma nova recebida igual depois que a IA responde.'
        ])),
        section('Cuidados', ul([
          'Não use duas instâncias do mesmo número para testar.',
          'Uma mensagem manual no autochat pode ser registrada como entrada do dono.',
          'Se a IA parar de responder no autochat, verifique o log e o status antes de recriar o Zap.',
          'O anti-loop protege o atendimento, mas configurações incorretas de número ainda podem causar confusão.'
        ]), note('info', 'Log sem eco', 'A resposta da IA não deve aparecer como se o contato tivesse enviado a mesma mensagem novamente. Esse comportamento é uma falha de observabilidade e deve ser reportado com o trecho do log.'))
      ],
      related: ['conectar-whatsapp', 'conversas', 'resposta-instantanea', 'log-zaps', 'problemas-ia']
    },
    {
      id: 'provedores',
      category: 'ai',
      title: 'Provedores de IA: cadastro, edição e seleção',
      summary: 'Configure provedores compatíveis e escolha quais ficam disponíveis para cada Zap.',
      keywords: ['provedor', 'OpenRouter', 'Google', 'OpenAI', 'Groq', 'Ollama', 'selecionar'],
      featured: true,
      sections: [
        section('O que é um provedor', p('O provedor é o serviço que executa o modelo de IA. Ele define endereço da API, chave de acesso e modelos disponíveis. Um mesmo provedor pode ser usado por vários Zaps, mas cada Zap pode ter sua própria seleção.')),
        section('Cadastrar ou editar', ol([
          'Abra a área Provedores.',
          'Clique em adicionar ou selecione um provedor existente para editar.',
          'Informe um nome reconhecível.',
          'Escolha o tipo de provedor e confira o endereço base da API.',
          'Informe a chave ou chaves de acesso.',
          'Descubra os modelos automaticamente ou cadastre os modelos manualmente.',
          'Salve e execute um teste de modelo.'
        ]), note('warning', 'Uma chave por provedor', 'Não reutilize a chave de um serviço em outro. Chaves de provedores diferentes não são intercambiáveis e erros de autorização são esperados nesse caso.')),
        section('Selecionar para um Zap', p('No painel do Zap, marque os provedores que podem ser usados. Depois selecione as chaves e os modelos desejados. A disponibilidade real depende de o provedor estar salvo, a chave ser válida e o modelo existir.')),
        section('Remover um provedor', p('A remoção afeta os Zaps que usam aquele provedor. O log registra a mudança para os Zaps vinculados. Antes de remover, selecione uma alternativa e teste para evitar deixar o assistente sem IA.')),
        section('Problemas comuns', table(['Sintoma', 'Causa provável'], [
          ['401 ou não autorizado', 'Chave inválida, expirada ou colada no provedor errado.'],
          ['404 no modelo', 'Identificador do modelo incorreto ou indisponível para a conta.'],
          ['429', 'Limite de uso, cota ou excesso de requisições.'],
          ['Timeout', 'Provedor lento, instável ou endereço incorreto.'],
          ['Nenhum modelo disponível', 'Provedor sem modelos selecionados ou chave ausente.']
        ]))
      ],
      related: ['chaves-api', 'modelos', 'testar-provedor', 'boas-praticas-ia', 'problemas-ia']
    },
    {
      id: 'chaves-api',
      category: 'ai',
      title: 'Chaves de API e segurança',
      summary: 'Saiba como adicionar, selecionar, girar e proteger chaves dos provedores.',
      keywords: ['chave', 'API key', 'credencial', 'rotacionar', 'segurança', 'safeStorage'],
      sections: [
        section('Como as chaves são tratadas', p('As chaves ficam no backend e são usadas nas chamadas de IA. O renderer do painel não recebe chaves prontas para uso. A gravação pode usar o mecanismo seguro de segredos do sistema operacional quando disponível.')),
        section('Adicionar várias chaves', p('Um provedor pode ter mais de uma chave. Isso permite alternar entre contas, limites ou ambientes. No painel do Zap, escolha qual chave daquele provedor será usada. A seleção é salva junto da configuração do Zap.')),
        section('Girar uma chave com segurança', ol([
          'Crie ou obtenha a nova chave no provedor.',
          'Edite o provedor no app e substitua a chave.',
          'Salve e execute o teste do modelo.',
          'Faça um teste real no Zap.',
          'Revogue a chave antiga no provedor.',
          'Confira no log que a alteração foi registrada sem exibir o valor da chave.'
        ])),
        section('O que nunca fazer', ul([
          'Não cole chaves em treinamentos, personalidades ou mensagens enviadas aos clientes.',
          'Não publique chaves em prints, issues, repositórios ou logs.',
          'Não use a mesma chave em provedores diferentes.',
          'Não compartilhe a senha do painel ou da VPS junto com uma chave de API.',
          'Se uma chave vazar, revogue e substitua imediatamente.'
        ]), note('danger', 'Chave exposta', 'Trocar a chave no app não revoga a chave antiga no provedor. A revogação precisa ser feita no painel do provedor.')),
        section('Custos e limites', p('Chaves diferentes podem ter cotas e faturamento separados. Acompanhe o consumo do provedor e não distribua uma chave ilimitada entre clientes sem controle.'))
      ],
      related: ['provedores', 'modelos', 'testar-provedor', 'backup-seguranca', 'privacidade-lgpd']
    },
    {
      id: 'modelos',
      category: 'ai',
      title: 'Modelos, descoberta automática e fallback',
      summary: 'Escolha o modelo de cada Zap e entenda tentativas, troca automática e custos.',
      keywords: ['modelo', 'descoberta', 'automático', 'fallback', 'troca', 'selecionar modelos'],
      featured: true,
      sections: [
        section('Descobrir modelos', p('Ao cadastrar um provedor compatível, o app pode consultar a API e listar os modelos disponíveis para aquela chave. A descoberta facilita o cadastro, mas não garante que todo modelo listado seja adequado ou tenha acesso liberado na conta.')),
        section('Cadastro manual', p('Se a descoberta automática não funcionar, cadastre o identificador exato do modelo e um nome amigável. Copie o identificador do painel do provedor. Um identificador errado costuma causar erro 404.')),
        section('Seleção por Zap', ul([
          'Marque os modelos que o Zap pode usar.',
          'Defina o modelo principal quando a interface oferecer essa opção.',
          'Use a troca automática apenas se fizer sentido para o atendimento.',
          'Teste cada configuração com uma pergunta real antes de liberar para clientes.'
        ])),
        section('Modo automático e fallback', p('Quando o modelo principal falha, retorna vazio ou uma resposta inválida, o sistema pode tentar outras opções disponíveis. Isso aumenta a chance de resposta, mas também pode aumentar latência e consumo. Eventos de tentativa e erro aparecem no log.')),
        section('Como escolher', table(['Critério', 'O que observar'], [
          ['Qualidade', 'Responde corretamente ao treinamento e ao contexto.'],
          ['Velocidade', 'Tempo aceitável para uma conversa.'],
          ['Custo', 'Preço por uso e cotas da conta.'],
          ['Estabilidade', 'Frequência de erros, limites e respostas vazias.'],
          ['Privacidade', 'Política de uso de dados do provedor.'],
          ['Compatibilidade', 'Suporte ao formato de mensagens usado pelo app.']
        ]), note('warning', 'Fallback não é gratuito', 'Tentar vários modelos pode consumir créditos em mais de um provedor. Acompanhe o uso e limite as opções quando necessário.')),
        section('Se nenhum modelo funcionar', p('O Zap pode enviar uma mensagem técnica padrão ao contato e registrar o erro no log. Veja o artigo Problemas com a IA antes de trocar provedores às cegas.'))
      ],
      related: ['provedores', 'testar-provedor', 'boas-praticas-ia', 'log-zaps', 'problemas-ia']
    },
    {
      id: 'testar-provedor',
      category: 'ai',
      title: 'Testar provedor e modelo',
      summary: 'Use o teste do app para validar chave, URL e modelo antes de salvar ou ativar um Zap.',
      keywords: ['testar', 'teste de conexão', 'modelo de rascunho', 'erro provedor'],
      sections: [
        section('Para que serve', p('O teste envia uma pergunta simples ao modelo selecionado e verifica se a resposta chega. Ele ajuda a separar problemas de chave, endereço e modelo de problemas de personalidade ou treinamento.')),
        section('Como testar', ol([
          'Abra Provedores e selecione ou cadastre o provedor.',
          'Informe a chave e o endereço corretos.',
          'Selecione ou cadastre o modelo.',
          'Clique no teste de modelo/provedor.',
          'Leia a mensagem de sucesso ou o erro retornado.',
          'Se aparecer modelo de rascunho, saiba que ele pode ser testado sem ficar salvo.'
        ])),
        section('Interpretar resultados', table(['Resultado', 'Próximo passo'], [
          ['Sucesso com texto', 'Chave, URL e modelo estão respondendo; selecione no Zap e teste o atendimento.'],
          ['Não autorizado', 'Revise a chave e o provedor.'],
          ['Modelo não encontrado', 'Confira o identificador e o acesso da conta.'],
          ['Resposta vazia', 'Tente outro modelo ou revise limites do provedor.'],
          ['Tempo esgotado', 'Verifique internet, URL e estabilidade do provedor.'],
          ['Erro de cota', 'Aguarde a renovação ou use outra chave/modelo.']
        ])),
        section('Teste do provedor não é teste do Zap', p('Um provedor aprovado ainda pode falhar no Zap se o modelo não estiver selecionado, a personalidade estiver causando rejeição, o treinamento estiver conflitante ou o horário/contato estiver bloqueando a mensagem. Depois do teste do provedor, faça um teste real no Zap.'))
      ],
      related: ['provedores', 'chaves-api', 'modelos', 'problemas-ia']
    },
    {
      id: 'personalidade',
      category: 'ai',
      title: 'Personalidade, nome da IA e área de atuação',
      summary: 'Defina o tom de voz e o comportamento do Zap sem confundir personalidade com treinamento.',
      keywords: ['personalidade', 'tom', 'nome da IA', 'área', 'especialista', 'prompt'],
      sections: [
        section('O que a personalidade muda', p('A personalidade orienta o estilo da resposta: formal ou informal, direta ou detalhada, acolhedora ou objetiva. Ela não substitui as informações do negócio nem o treinamento.')),
        section('Opções disponíveis', ul([
          'Jovem de 17 anos: tom mais informal, se adequado ao público.',
          'Vendedor: foco em apresentar benefícios e conduzir o atendimento.',
          'Atendente: foco em organização, clareza e suporte.',
          'Especialista: exige uma área de atuação e tom mais técnico.',
          'Personalidades personalizadas: permitem criar estilos específicos pelo painel.'
        ])),
        section('Criar uma personalidade', ol([
          'Abra a opção de adicionar personalidade.',
          'Dê um nome fácil de reconhecer.',
          'Escreva instruções claras sobre tom, formato e limites.',
          'Salve e selecione a personalidade no painel do Zap.',
          'Teste com perguntas simples e uma objeção de cliente.'
        ]), note('info', 'Perfil do app', 'Personalidades personalizadas podem ficar associadas ao perfil local do app. Se trocar de computador, confira se a lista personalizada continua disponível.')),
        section('Área de atuação', p('A área informa o contexto profissional da IA, como odontologia, direito, beleza ou tecnologia. Preencha quando a personalidade especialista for usada. Uma área genérica como “negócio” produz respostas genéricas.')),
        section('Boas práticas', ul([
          'Peça um tom consistente, sem alternar entre formal e informal sem motivo.',
          'Defina tamanho aproximado das respostas.',
          'Diga quando a IA deve encaminhar para um humano.',
          'Não coloque segredos, chaves ou dados pessoais no prompt.',
          'Não peça para a IA inventar preços, prazos ou garantias.'
        ]))
      ],
      related: ['treinamentos', 'boas-praticas-ia', 'imagens-links', 'criar-editar-zap']
    },
    {
      id: 'treinamentos',
      category: 'ai',
      title: 'Treinamentos: ensinar o Zap sobre o negócio',
      summary: 'Crie, organize, ative e revise o conhecimento que a IA usa nas respostas.',
      keywords: ['treinamento', 'treino', 'conhecimento', 'conteúdo', 'ativar', 'excluir'],
      featured: true,
      sections: [
        section('O que é um treinamento', p('Treinamento é um conjunto de informações que a IA deve considerar ao responder. Pode conter apresentação da empresa, produtos, serviços, regras, objeções, horários, políticas e exemplos de atendimento.')),
        section('Criar um treinamento', ol([
          'Abra a área Treinamentos e escolha o Zap.',
          'Clique em adicionar treinamento.',
          'Dê um título opcional que facilite a manutenção.',
          'Escreva o conteúdo em tópicos claros.',
          'Adicione imagens ou links, se necessário.',
          'Salve e confirme se o treinamento está ativo.',
          'Faça uma pergunta no Zap que dependa daquele conteúdo.'
        ])),
        section('Organização recomendada', table(['Tipo de conteúdo', 'Exemplo'], [
          ['Apresentação', 'O que a empresa faz e para quem.'],
          ['Produtos e serviços', 'Nome, benefício, preço e disponibilidade.'],
          ['Regras', 'Prazos, pagamento, troca, devolução e agendamento.'],
          ['Objeções', 'Respostas para “está caro”, “não conheço a marca” etc.'],
          ['Encaminhamento', 'Quando chamar um atendente humano.'],
          ['Exemplos', 'Pergunta e resposta desejada.']
        ])),
        section('Ativar, editar e excluir', p('Treinamentos desativados não devem entrar no contexto da IA. Editar um treinamento atualiza o conhecimento usado nas próximas respostas. Excluir remove aquele conteúdo; o log registra a alteração sem copiar o treinamento inteiro para o histórico.')),
        section('Cuidados', ul([
          'Evite informações contraditórias entre treinamentos.',
          'Atualize preços e regras assim que mudarem.',
          'Não inclua chaves, senhas ou dados pessoais desnecessários.',
          'Textos muito longos podem perder prioridade; prefira tópicos objetivos.',
          'Teste depois de cada mudança relevante.'
        ]), note('warning', 'A IA pode errar', 'Treinamento reduz erros, mas não transforma a IA em uma base de regras infalível. Para preços, prazos e compromissos críticos, valide as respostas e mantenha revisão humana.'))
      ],
      related: ['imagens-links', 'personalidade', 'boas-praticas-ia', 'log-zaps']
    },
    {
      id: 'imagens-links',
      category: 'ai',
      title: 'Imagens e links nos treinamentos',
      summary: 'Aprenda a anexar materiais e fazer a IA usá-los nas respostas corretamente.',
      keywords: ['imagem', 'foto', 'link', 'catálogo', 'cardápio', 'anexo', 'marcador'],
      sections: [
        section('Imagens', p('Treinamentos podem ter até 10 imagens, com no máximo 5 MB por arquivo. Use fotos nítidas de catálogos, cardápios, produtos ou materiais de apoio. O app limita o tamanho e a quantidade para proteger o desempenho.')),
        section('Links', p('Treinamentos podem ter até 10 links. Cada link pode ter uma descrição para ajudar a IA a escolher quando usá-lo. Verifique se o destino é público, seguro e está funcionando.')),
        section('Como a IA usa esses materiais', p('A IA recebe informações sobre imagens e links disponíveis e pode incluir marcadores na resposta. O sistema resolve esses marcadores, envia os arquivos ou links e evita que o código interno vaze como texto para o cliente.')),
        section('Boas práticas', ul([
          'Use imagens realmente relevantes para o atendimento.',
          'Dê nomes e descrições que expliquem o conteúdo.',
          'Não use links expirados ou que exigem login sem orientação.',
          'Evite imagens com dados pessoais ou informações sensíveis.',
          'Teste uma pergunta que deve provocar o envio da imagem ou do link.'
        ])),
        section('Se a imagem não foi enviada', ol([
          'Confirme se o arquivo ainda existe e está dentro do limite.',
          'Verifique se o treinamento está ativo.',
          'Peça de forma clara o material desejado.',
          'Confira o log para ver se houve erro ao ler ou enviar o arquivo.',
          'Remova e adicione a imagem novamente se o arquivo estiver corrompido.'
        ]))
      ],
      related: ['treinamentos', 'boas-praticas-ia', 'conversas', 'problemas-ia']
    },
    {
      id: 'boas-praticas-ia',
      category: 'ai',
      title: 'Boas práticas para respostas confiáveis',
      summary: 'Melhore qualidade, segurança e custo do atendimento com configuração e testes conscientes.',
      keywords: ['prompt', 'qualidade', 'resposta', 'segurança', 'custo', 'teste', 'alucinação'],
      sections: [
        section('Escreva instruções claras', ul([
          'Explique quem é a empresa e qual é o objetivo do atendimento.',
          'Liste o que a IA pode prometer e o que deve encaminhar para humanos.',
          'Defina tom, tamanho e formato das respostas.',
          'Informe prioridades: atendimento, vendas, suporte ou agendamento.',
          'Mantenha treinamentos organizados e sem contradições.'
        ])),
        section('Teste com um roteiro', ol([
          'Pergunte o que a empresa faz.',
          'Peça um preço ou condição existente no treinamento.',
          'Faça uma pergunta que não está no treinamento.',
          'Apresente uma objeção comum.',
          'Peça algo fora do horário.',
          'Teste um áudio, se aplicável.',
          'Confira log, resposta e estatísticas.'
        ])),
        section('Controle de custos e latência', ul([
          'Use apenas os provedores e modelos necessários.',
          'Evite fallback excessivo sem necessidade.',
          'Não coloque textos gigantes no prompt quando informações estruturadas resolvem.',
          'Acompanhe picos de uso e limites do provedor.',
          'Teste modelos em horário de baixa antes de migrar toda a operação.'
        ])),
        section('Segurança da resposta', p('O app possui verificações para descartar alguns textos inválidos, vazios ou com artefatos. Isso não garante que toda resposta esteja correta. Não incentive a IA a executar comandos, revelar segredos ou inventar informações.')),
        section('Quando encaminhar para humano', ul([
          'Assuntos jurídicos, médicos ou financeiros sensíveis.',
          'Reclamações graves ou pedidos de reembolso fora da regra.',
          'Informações que não estão no treinamento.',
          'Clientes irritados ou situações de risco.',
          'Qualquer caso em que um erro cause prejuízo.'
        ]), note('success', 'Regra de ouro', 'A melhor configuração é a que responde bem ao teste real, não apenas a que parece completa no painel.'))
      ],
      related: ['personalidade', 'treinamentos', 'modelos', 'problemas-ia', 'limites-cuidados']
    },
    {
      id: 'conversas',
      category: 'chat',
      title: 'Conversas, histórico e teste de atendimento',
      summary: 'Acompanhe mensagens, envie respostas manuais e use o chat de teste com segurança.',
      keywords: ['conversa', 'histórico', 'chat', 'teste', 'enviar mensagem', 'resposta manual', 'citação'],
      sections: [
        section('Histórico de conversas', p('A área de conversas mostra as mensagens do contato, as respostas do Zap e o contexto recente. O app pode buscar o histórico real do WhatsApp e combinar com o cache local. O log do Zap é separado: ele registra eventos e auditoria, não substitui a conversa.')),
        section('Enviar uma resposta manual', ol([
          'Abra a conversa desejada.',
          'Escreva a mensagem no campo.',
          'Envie e aguarde a confirmação.',
          'Verifique se a mensagem apareceu no WhatsApp do contato.',
          'Confira no log se foi registrada como envio do dono.'
        ]), p('Uma resposta manual informa ao sistema que o dono assumiu o atendimento. A IA deve evitar responder por cima.')),
        section('Responder citando', p('Quando a IA usa o modo de citação, a resposta aparece vinculada à mensagem anterior. Se a mensagem citada não estiver disponível, o sistema pode enviar sem citação e registrar um aviso. Isso não significa que a resposta foi perdida.')),
        section('Chat de teste', p('O chat de teste do painel permite experimentar a IA sem depender de um contato externo. Ele é útil para validar personalidade e treinamento, mas não substitui o teste real pelo número conectado, especialmente para áudio, mídia e regras do WhatsApp.')),
        section('Problemas de histórico', table(['Sintoma', 'O que verificar'], [
          ['Mensagem antiga não aparece', 'Limite do histórico, cache e conexão com a VPS.'],
          ['Mensagem duplicada', 'Identificador da mensagem e log; não apague a conversa sem investigar.'],
          ['Resposta não chega', 'Status do Zap, log, provedor e regras de atendimento.'],
          ['Nome ou número estranhos', 'Contato pode usar LID; o app tenta resolver o número real.'],
          ['Áudio sem texto', 'Motor de transcrição e fila de áudio.']
        ]))
      ],
      related: ['contatos', 'resposta-instantanea', 'autochat', 'audio-transcricao', 'dashboard-estatisticas']
    },
    {
      id: 'contatos',
      category: 'chat',
      title: 'Contatos autorizados e bloqueados',
      summary: 'Controle quem pode receber respostas da IA e entenda números, JIDs e LIDs.',
      keywords: ['contato', 'bloquear', 'autorizar', 'blocked', 'LID', 'JID', 'todos'],
      featured: true,
      sections: [
        section('Contatos bloqueados', p('Um contato bloqueado pode continuar enviando mensagens, mas a IA não deve responder. A mensagem recebida ainda pode aparecer no log, pois o registro de interação não é o mesmo que autorização de resposta.')),
        section('Página global de contatos', p('A página Contatos reúne os contatos de todos os Zaps em cartões expansíveis. Expanda um Zap para procurar pelo nome ou número, use as caixas de seleção para autorizar ou bloquear pessoas individualmente e clique no cadeado para bloquear todos os contatos existentes daquele Zap. A alteração fica salva para o Zap correspondente.')),
        section('Autorizar ou bloquear', ol([
          'Abra a página Contatos e expanda o cartão do Zap desejado.',
          'Localize o contato pelo nome ou número.',
          'Marque ou desmarque a caixa de seleção conforme a autorização.',
          'Confirme a alteração e aguarde a confirmação.',
          'Teste com o contato, se apropriado.',
          'Confira a mudança no log do Zap.'
        ])),
        section('Bloquear todos os existentes', p('A ação em massa bloqueia os contatos já conhecidos pelo Zap. Use com cuidado: ela pode impedir respostas para clientes atuais. O log registra a alteração, mas não copia a lista inteira para cada evento.')),
        section('Números, JIDs e LIDs', p('O WhatsApp pode identificar um contato por número, JID ou LID. O app compara variações para reconhecer o mesmo contato, inclusive com DDI 55 ou sem ele. Por isso, bloquear pelo número nacional pode funcionar mesmo quando a mensagem chega por outro formato.')),
        section('Boas práticas', ul([
          'Use bloqueio para abuso, spam ou conversas que exigem atendimento humano.',
          'Não confunda bloqueio de contato com bloqueio do Zap por assinatura.',
          'Revise a lista depois de mudanças em massa.',
          'Ao liberar um contato, teste uma nova mensagem.',
          'Lembre-se de que a mensagem bloqueada pode continuar sendo registrada no log.'
        ]))
      ],
      related: ['conversas', 'horarios', 'log-zaps', 'criar-editar-zap']
    },
    {
      id: 'horarios',
      category: 'chat',
      title: 'Horário de atendimento',
      summary: 'Configure dias e horários para a IA responder somente dentro da janela desejada.',
      keywords: ['horário', 'atendimento', 'dias', 'expediente', 'fora do horário'],
      sections: [
        section('Como funciona', p('Quando o horário de atendimento está ativado, mensagens recebidas fora da janela não são enviadas para a IA. O horário é avaliado no servidor, usando o fuso configurado da operação.')),
        section('Configurar', ol([
          'Abra o painel do Zap.',
          'Ative o horário de atendimento.',
          'Selecione os dias da semana.',
          'Defina início e fim.',
          'Salve as alterações.',
          'Teste uma mensagem dentro e outra fora da janela, quando possível.'
        ])),
        section('Exemplo', table(['Configuração', 'Resultado'], [
          ['Segunda a sexta, 09:00–18:00', 'A IA responde nesse intervalo e não inicia resposta fora dele.'],
          ['Horário desativado', 'A IA pode responder a qualquer hora, respeitando as demais regras.'],
          ['Fim menor que início', 'Revise a configuração; intervalos noturnos podem não ser interpretados como esperado.']
        ])),
        section('Boas práticas', ul([
          'Use o fuso real do negócio.',
          'Informe no treinamento o horário de atendimento ao cliente.',
          'Não prometa resposta imediata fora do horário.',
          'Combine horário com resposta automática e contatos bloqueados.',
          'Confira no log quando uma mensagem for ignorada por horário.'
        ]))
      ],
      related: ['resposta-instantanea', 'contatos', 'criar-editar-zap', 'log-zaps']
    },
    {
      id: 'resposta-instantanea',
      category: 'chat',
      title: 'Resposta instantânea, digitação e intervenção humana',
      summary: 'Entenda as esperas antes da resposta e como o dono pode assumir a conversa.',
      keywords: ['instantânea', 'digitando', 'delay', 'espera', 'dono respondeu'],
      sections: [
        section('Resposta instantânea', p('Com a opção ativada, o Zap não faz o sorteio de espera antes de começar a responder. Isso reduz a latência, mas pode deixar a conversa menos natural. Desativada, o sistema pode aguardar alguns segundos e mostrar o indicador de digitação.')),
        section('Indicador de digitação', p('O indicador simula o tempo de leitura e escrita. Em respostas divididas em várias partes, o sistema pode mostrar digitação entre os envios. Isso é comportamento da automação, não sinal de que um humano está digitando.')),
        section('Intervenção do dono', p('Se o dono do número responder manualmente, a IA verifica esse evento antes de continuar. Isso evita que o Zap fale por cima ou envie várias respostas depois que um humano assumiu.')),
        section('Quando usar resposta instantânea', ul([
          'Ative para suporte rápido ou triagem.',
          'Desative quando uma espera curta melhorar a naturalidade.',
          'Não use a opção para compensar provedor ou VPS lentos.',
          'Teste o tempo total de resposta, não apenas o momento do clique.'
        ])),
        section('Se a IA continuou respondendo depois do dono', p('Verifique no log se o envio manual foi reconhecido, se o identificador da mensagem chegou corretamente e se havia partes da resposta já em andamento. Respostas divididas podem ter uma parte enviada antes da intervenção.'))
      ],
      related: ['autochat', 'conversas', 'boas-praticas-ia', 'log-zaps']
    },
    {
      id: 'audio-transcricao',
      category: 'audio',
      title: 'Mensagens de áudio e transcrição local',
      summary: 'Saiba como o Zap recebe áudios, transforma em texto e continua o atendimento.',
      keywords: ['áudio', 'voz', 'ptt', 'transcrição', 'whisper', 'STT', 'fila'],
      featured: true,
      sections: [
        section('Fluxo do áudio', ol([
          'O WhatsApp entrega a mensagem de voz.',
          'O sistema baixa e valida a mídia.',
          'O FFmpeg prepara um WAV adequado para o motor.',
          'A tarefa entra em uma fila persistente e justa entre Zaps.',
          'O whisper.cpp transcreve localmente na VPS.',
          'O texto entra no mesmo pipeline da IA usado por mensagens de texto.',
          'A resposta é enviada normalmente pelo WhatsApp.'
        ])),
        section('Motor local', p('A transcrição padrão usa whisper.cpp com modelo tiny na própria VPS. Ela não usa API paga nem créditos de provedor. O motor é um serviço separado e carrega o modelo uma única vez para todos os Zaps.')),
        section('Limites documentados', table(['Item', 'Limite'], [
          ['Arquivo de áudio', 'Até 25 MB.'],
          ['Texto transcrito', 'Até 8.000 caracteres.'],
          ['Fila pendente', 'Até 200 tarefas.'],
          ['Retenção padrão', '72 horas.'],
          ['Registros de tarefas', 'Até 3.000.'],
          ['Processamento por Zap', 'No máximo 1 áudio por vez.']
        ])),
        section('Se o motor parar', p('Os áudios permanecem na fila persistente e o atendimento por texto continua. Quando o serviço volta, as tarefas podem ser retomadas. Falhas definitivas podem ir para uma fila de erros, sem derrubar o restante do sistema.')),
        section('Qualidade e fallback externo', p('O modelo tiny é rápido, mas pode errar em ruído, sotaque forte, nomes próprios e termos técnicos. Modelos maiores exigem mais memória e medição. O fallback externo fica desligado por padrão; se habilitado, pode gerar custo com API externa.')),
        section('Boas práticas', ul([
          'Peça ao cliente para falar em local silencioso.',
          'Não prometa transcrição perfeita.',
          'Acompanhe a fila em períodos de pico.',
          'Se o áudio não for entendido, peça para repetir ou enviar texto.',
          'Nunca inclua o base64 do áudio no log.'
        ]), note('info', 'Áudio não é provider de texto', 'No modo local, o provedor de IA recebe apenas o texto transcrito. Nem todo provedor de texto também oferece transcrição de áudio.'))
      ],
      related: ['problemas-audio', 'conversas', 'servidor-vps', 'limites-cuidados', 'log-zaps']
    },
    {
      id: 'dashboard-estatisticas',
      category: 'dashboard',
      title: 'Dashboard, gráfico diário e estatísticas',
      summary: 'Leia os indicadores do dia, o gráfico de 24 horas e os sinais de uso do Zap.',
      keywords: ['dashboard', 'estatísticas', 'gráfico', 'pico', 'tokens', 'uso', 'respostas'],
      sections: [
        section('O que o dashboard mostra', ul([
          'Visão geral dos Zaps e de seus estados.',
          'Atividade de respostas da IA ao longo do dia.',
          'Pico de movimento por horário.',
          'Informações de uso e tokens quando disponíveis.',
          'Agente do painel para tarefas administrativas.',
          'Acesso ao chat de teste.'
        ])),
        section('Gráfico diário', p('O gráfico organiza a atividade em 24 horas, de 00:00 a 23:00. O pico indica o horário com mais respostas da IA. O acumulado ajuda a entender a distribuição do atendimento, não apenas o total final.')),
        section('Como interpretar', table(['Sinal', 'Interpretação'], [
          ['Muitas respostas no mesmo horário', 'Pico de procura; verifique capacidade e tempo de resposta.'],
          ['Nenhuma resposta', 'Pode não haver mensagens ou o Zap pode estar bloqueado/desligado.'],
          ['Respostas sem recebidas no log', 'Investigue a origem e a deduplicação.'],
          ['Uso acima do esperado', 'Revise fallback, tamanho dos treinamentos e plano do provedor.']
        ])),
        section('Teste pelo dashboard', p('Use o chat de teste para validar rapidamente a IA. Para validar o caminho completo, envie uma mensagem real ao número do Zap e confira dashboard, conversa e log.')),
        section('Limitações', p('As estatísticas refletem os eventos registrados pelo sistema. Elas não são uma métrica financeira oficial nem garantia de entrega. Para auditoria detalhada, use o log e os registros do backend.'))
      ],
      related: ['visao-geral', 'conversas', 'agente-ia', 'log-zaps']
    },
    {
      id: 'assinaturas',
      category: 'billing',
      title: 'Assinaturas e status do Zap',
      summary: 'Configure o plano, vencimento e carência e entenda cada status financeiro.',
      keywords: ['assinatura', 'plano', 'vencimento', 'carência', 'suspenso', 'atraso', 'valor'],
      featured: true,
      sections: [
        section('Como funciona', p('Cada Zap pode ter uma assinatura com valor mensal, dia de vencimento e dias de carência. O faturamento usa o fuso America/Sao_Paulo. A configuração padrão do sistema usa R$ 349, carência de 3 dias e vencimento no dia de criação, mas os valores podem ser ajustados.')),
        section('Status', table(['Status', 'Significado'], [
          ['Ativo', 'Assinatura em dia e Zap liberado.'],
          ['Pendente', 'Fatura ainda não venceu.'],
          ['Em carência', 'Venceu, mas ainda está dentro da tolerância configurada.'],
          ['Em atraso / suspenso', 'Carência terminou e as respostas podem ser bloqueadas.'],
          ['Desativada', 'Plano desligado; o Zap não deve ser bloqueado por ele.'],
          ['Uso próprio', 'Regra especial para o próprio operador, quando aplicável.']
        ])),
        section('Configurar', ol([
          'Abra Gerenciar Assinaturas e selecione o Zap.',
          'Ative ou desative a assinatura.',
          'Defina valor mensal, vencimento e carência.',
          'Salve e aguarde a confirmação.',
          'Confira as faturas geradas e o status do Zap.',
          'Verifique o evento no log do Zap.'
        ])),
        section('Primeira fatura', p('A primeira fatura é criada de forma imediata para o mês corrente, usando o dia de criação como referência de vencimento. Faturas futuras aparecem com antecedência para permitir planejamento.')),
        section('Bloqueio por atraso', p('Depois da carência, o acesso do Zap pode ser suspenso. O WhatsApp pode impedir conexão e envio, e mensagens recebidas podem não ser processadas. Regularizar a fatura restaura o acesso conforme as regras do sistema.'))
      ],
      related: ['faturas', 'pagamento', 'cancelamento-prorrogacao', 'problemas-assinatura', 'log-zaps']
    },
    {
      id: 'faturas',
      category: 'billing',
      title: 'Faturas, vencimento e janela de pagamento',
      summary: 'Entenda faturas atuais, futuras, pagas, canceladas e quando cada ação aparece.',
      keywords: ['fatura', 'boleto', 'vencimento', 'pagar', 'futura', 'cancelada', 'paga'],
      sections: [
        section('Ciclo das faturas', p('O sistema cria faturas mensais conforme o plano do Zap. Faturas futuras podem ser exibidas antes do vencimento, mas as ações de pagamento só ficam disponíveis dentro da janela permitida.')),
        section('Janela de pagamento', p('O pagamento pode ser liberado a partir de 5 dias antes do vencimento. Antes disso, a fatura aparece como futura e as ações de confirmação ficam ocultas.')),
        section('Estados de uma fatura', table(['Estado', 'Ações esperadas'], [
          ['Futura', 'Aguardar a janela de pagamento.'],
          ['Pendente e dentro da janela', 'Pagar ou cancelar o mês, conforme a tela.'],
          ['Paga', 'Histórico; não deve aceitar pagamento duplicado.'],
          ['Cancelada', 'Mês isento; o sistema segue para a fatura seguinte.'],
          ['Vencida', 'Entra em carência ou atraso conforme o plano.'],
          ['Prorrogada', 'Recebe prazo adicional registrado no histórico.']
        ])),
        section('Por que uma ação não aparece', ul([
          'A fatura ainda está fora da janela de 5 dias.',
          'A fatura já está paga ou cancelada.',
          'A assinatura está desativada.',
          'O mês selecionado não é uma fatura válida do Zap.',
          'A interface está com dados antigos; atualize ou reabra o app.'
        ])),
        section('Histórico e auditoria', p('Pagamento, cancelamento e prorrogação geram eventos no log do Zap. Assinaturas de pagamento e outros dados sensíveis não devem aparecer no conteúdo do log.'))
      ],
      related: ['assinaturas', 'pagamento', 'cancelamento-prorrogacao', 'problemas-assinatura']
    },
    {
      id: 'pagamento',
      category: 'billing',
      title: 'Confirmar pagamento de uma fatura',
      summary: 'Use a janela de pagamento, registre a confirmação e evite duplicidade.',
      keywords: ['pagar', 'pagamento', 'assinatura', 'comprovante', 'confirmar', 'Pix'],
      sections: [
        section('Antes de confirmar', ul([
          'Confira se o Zap e o mês estão corretos.',
          'Confira o valor e a moeda da fatura.',
          'Confirme que o pagamento foi realmente recebido.',
          'Não use a confirmação para liberar um pagamento que ainda não aconteceu.'
        ])),
        section('Passo a passo', ol([
          'Abra Gerenciar Assinaturas.',
          'Localize a fatura pendente dentro da janela de pagamento.',
          'Clique na ação de pagamento.',
          'Preencha a assinatura ou confirmação solicitada pela tela.',
          'Revise o mês e o valor.',
          'Confirme e aguarde a resposta do sistema.',
          'Verifique se a fatura ficou paga e se o Zap foi liberado.'
        ])),
        section('Pagamento duplicado', p('A confirmação é idempotente: repetir a mesma operação não deve gerar outra cobrança ou outro evento financeiro. Se a fatura já estiver paga, o sistema informa que o pagamento já existe.')),
        section('Depois do pagamento', p('Confira o status da assinatura, o card da fatura e o log do Zap. Se o acesso continuar bloqueado, aguarde a atualização de cache ou consulte o artigo Problemas com assinatura.')),
        section('Segurança', p('O app registra que o pagamento foi confirmado, mas não deve guardar a assinatura de pagamento no log. Nunca compartilhe assinaturas, comprovantes com dados pessoais ou senhas em canais públicos.'))
      ],
      related: ['faturas', 'assinaturas', 'cancelamento-prorrogacao', 'problemas-assinatura']
    },
    {
      id: 'cancelamento-prorrogacao',
      category: 'billing',
      title: 'Cancelar um mês e prorrogar fatura',
      summary: 'Use isenção mensal e prazo adicional sem apagar o histórico financeiro.',
      keywords: ['cancelar', 'isenção', 'prorrogar', 'carência', 'dias', 'fatura'],
      sections: [
        section('Cancelar pagamento de um mês', p('Cancelar uma fatura pendente marca aquele mês como isento. O sistema não gera atraso pela fatura cancelada e segue para o mês seguinte. O histórico da ação permanece registrado.')),
        section('Como cancelar', ol([
          'Abra a fatura pendente desejada.',
          'Clique em Cancelar pagamento.',
          'Confirme o mês e, se solicitado, informe o motivo.',
          'Aguarde a confirmação.',
          'Verifique se a fatura aparece como cancelada e o mês seguinte como próximo.'
        ]), note('warning', 'Não é cancelar a assinatura', 'Cancelar o pagamento de um mês não desativa o plano. Para desligar a assinatura, use a configuração da assinatura.')),
        section('Prorrogar', p('A prorrogação adiciona dias ao prazo da fatura e registra a nova data. Ela é útil para acordos pontuais. O sistema usa uma chave de solicitação para evitar aplicar a mesma prorrogação duas vezes.')),
        section('Boas práticas', ul([
          'Informe o motivo de isenções e prorrogações para auditoria.',
          'Não cancele uma fatura já paga.',
          'Não use prorrogação para esconder atrasos recorrentes.',
          'Confira o status do Zap depois da ação.',
          'Lembre-se de que cada alteração aparece no log.'
        ]))
      ],
      related: ['faturas', 'assinaturas', 'pagamento', 'log-zaps']
    },
    {
      id: 'mensagem-automatica',
      category: 'automation',
      title: 'Mensagem automática e campanhas',
      summary: 'Enfileire envios, acompanhe progresso e use anexos e repetições com controle.',
      keywords: ['campanha', 'AUTOMSG', 'mensagem automática', 'fila', 'repeat', 'anexo'],
      sections: [
        section('O que é', p('A mensagem automática permite preparar envios para contatos ou números, com fila, intervalo, repetição e anexos. Ela é diferente da resposta da IA: é uma ação de campanha ou disparo planejado.')),
        section('Antes de disparar', ul([
          'Confira se o Zap está conectado e liberado.',
          'Revise a lista de destinatários.',
          'Leia a mensagem completa.',
          'Confira anexos e links.',
          'Evite spam e disparos em massa.',
          'Teste primeiro com um número próprio ou autorizado.'
        ]), note('warning', 'Risco de bloqueio', 'Campanhas agressivas podem fazer o WhatsApp bloquear o número. Use intervalos, conteúdo relevante e volume compatível com atendimento real.')),
        section('Acompanhar a fila', p('A tela mostra itens pendentes, em andamento, concluídos e com falha. Uma falha pode ser temporária ou permanente. O sistema pode tentar novamente antes de marcar o item como falho.')),
        section('Repetição e anexos', p('A repetição permite reenviar uma ação conforme a configuração. Anexos são enviados junto da mensagem. Sempre verifique se o arquivo existe, se o tamanho é adequado e se o destinatário deve recebê-lo.')),
        section('Parar e revisar', p('Use a opção de parar quando precisar interromper a campanha. Depois, confira o estado da fila e o histórico da conta. Não reinicie uma campanha sem verificar itens já enviados para evitar duplicidade.')),
        section('Histórico por conta', p('O histórico da mensagem automática é separado por Zap/conta. Isso permite acompanhar o que foi enviado sem misturar conversas de assistentes diferentes.'))
      ],
      related: ['agente-ia', 'conversas', 'contatos', 'limites-cuidados', 'log-zaps']
    },
    {
      id: 'agente-ia',
      category: 'automation',
      title: 'Agente IA do painel',
      summary: 'Use o assistente administrativo para consultar e executar tarefas nos Zaps com segurança.',
      keywords: ['agente', 'assistente', 'ferramenta', 'add_zap', 'send_message', 'bloquear', 'estatísticas'],
      sections: [
        section('O que o agente faz', p('O agente do dashboard ajuda a executar tarefas administrativas em linguagem natural. Ele pode consultar informações e usar ferramentas como criar Zap, enviar mensagem, bloquear contato, gerar pareamento e consultar estatísticas, conforme a configuração atual.')),
        section('Exemplos de pedidos', ul([
          'Crie um Zap chamado Clínica Exemplo com o telefone informado.',
          'Envie uma mensagem de teste para o contato no Zap indicado.',
          'Bloqueie este contato no Zap de atendimento.',
          'Quais são as estatísticas de respostas de hoje?',
          'Gere um novo código de pareamento para este Zap.'
        ])),
        section('Como usar com segurança', ol([
          'Informe claramente o Zap e o contato.',
          'Revise pedidos que alteram configuração ou enviam mensagem.',
          'Confira o resultado e o log do Zap.',
          'Não peça para executar ações destrutivas sem necessidade.',
          'Se o agente não tiver certeza, prefira usar a tela específica.'
        ])),
        section('Limitações', p('O agente depende de provedor, modelo, permissões e dados disponíveis. Ele não substitui auditoria nem teste real. Uma resposta “concluído” deve ser verificada na tela correspondente.')),
        section('Segurança', ul([
          'Não inclua senhas ou chaves de API nos pedidos.',
          'Não peça para ignorar regras de cobrança ou autorização.',
          'Não use o agente para disparar spam.',
          'Mantenha provedor e modelo do agente sob controle.'
        ]))
      ],
      related: ['mensagem-automatica', 'dashboard-estatisticas', 'provedores', 'criar-editar-zap', 'log-zaps']
    },
    {
      id: 'servidor-vps',
      category: 'server',
      title: 'Servidor VPS, status e energia',
      summary: 'Entenda o painel remoto, o serviço 24 horas, os logs do servidor e as sessões.',
      keywords: ['VPS', 'servidor', '24h', 'energia', 'ligar', 'desligar', 'terminal', 'status'],
      featured: true,
      sections: [
        section('Modo somente VPS', p('O app do PC é um cliente remoto. A VPS executa o backend, o WhatsApp, a IA, o áudio e as tarefas. Fechar o painel não interrompe a operação.')),
        section('Tela do servidor', ul([
          'Status: mostra se o serviço está no ar e informações dos Zaps.',
          'Energia: liga ou desliga o ciclo do bot na VPS.',
          'Logs do terminal: mostram eventos operacionais do servidor, separados do log do Zap.',
          'Sessões: permitem gerenciar conexões dos Zaps.',
          'Códigos de pareamento e QR: ajudam a acompanhar conexões quando aplicável.',
          'Configuração e reinício: devem ser usados com cuidado.'
        ])),
        section('Ligar e desligar', p('Desligar o bot interrompe o processamento na VPS, mas não significa necessariamente desligar a máquina. Use essa opção quando quiser pausar a operação. Ligue novamente e confirme o status antes de testar.')),
        section('Log do servidor não é log do Zap', p('O terminal do servidor registra eventos operacionais e diagnósticos. O log do Zap registra interações e mudanças daquele assistente. Para investigar uma conversa, use o log do Zap; para queda de serviço, use status e logs do servidor.')),
        section('Sessões e dados', p('Sessões do WhatsApp são específicas da VPS. Não copie sessões ou arquivos de autenticação do PC para a VPS. Em uma instalação nova, cadastre e conecte os Zaps novamente.')),
        section('Comandos operacionais seguros', p('O campo de comandos do servidor aceita atalhos para consultar e controlar a operação. Digite ajuda para ver a lista. Os comandos de leitura mais úteis são status, que resume serviço, tempo ligado e Zaps conectados; zaps, que lista os status; e ping, que testa o terminal. O comando sincronizar solicita a atualização das configurações.'), note('warning', 'Comandos que mudam a operação', 'ligar e desligar controlam o ciclo do bot. conectar e desconectar afetam um Zap específico. O comando exec executa um comando shell diretamente na VPS: use apenas se você sabe o efeito e tem autorização; comandos destrutivos podem apagar dados ou interromper o serviço.')),
        section('Sinais de problema', ul([
          'Painel não conecta à VPS.',
          'Health indisponível.',
          'Todos os Zaps ficam desconectados ao mesmo tempo.',
          'Logs mostram falta de permissão ou disco cheio.',
          'Memória constantemente alta ou swap diário.'
        ]))
      ],
      related: ['backup-seguranca', 'status-reconexao', 'problemas-app', 'problemas-conexao', 'limites-cuidados']
    },
    {
      id: 'backup-seguranca',
      category: 'server',
      title: 'Backup, restauração e atualização',
      summary: 'Proteja dados da VPS, teste a restauração e saiba o que fazer antes de atualizar.',
      keywords: ['backup', 'restaurar', 'criptografia', 'senha', 'atualização', 'deploy'],
      sections: [
        section('Backup automático', p('O backup documentado roda diariamente às 03:00, com criptografia. A operação pode pausar o serviço durante a cópia. Verifique regularmente se os backups foram gerados e se há espaço em disco.')),
        section('Frase de restauração', p('A frase que descriptografa o backup fica na configuração da VPS. Guarde uma cópia fora da VPS, em um gerenciador de senhas. Sem ela, o backup criptografado não pode ser restaurado.'), note('danger', 'Guarde fora da VPS', 'Não deixe a única cópia da frase de restauração dentro da mesma máquina ou no mesmo repositório do backup.')),
        section('Teste de restauração', ol([
          'Crie ou localize um backup recente.',
          'Use o script de verificação para decifrar e extrair.',
          'Confira a integridade dos arquivos.',
          'Teste a restauração em um ambiente separado.',
          'Valide Zaps, provedores, assinaturas e sessões conforme o procedimento.',
          'Registre a data e o resultado do teste.'
        ])),
        section('Antes de atualizar', ul([
          'Faça backup.',
          'Escolha um horário de menor movimento.',
          'Atualize o código e as dependências.',
          'Reinicie o serviço.',
          'Teste login, texto, áudio, log, assinatura e WebSocket.',
          'Mantenha um caminho de reversão se a atualização falhar.'
        ])),
        section('O que não copiar entre máquinas', ul([
          'Arquivo de ambiente com segredos.',
          'Hash de autenticação do painel.',
          'Sessões do WhatsApp.',
          'Cache do Chromium.',
          'Logs de conversas para repositórios Git.'
        ]))
      ],
      related: ['servidor-vps', 'privacidade-lgpd', 'log-zaps', 'problemas-app']
    },
    {
      id: 'privacidade-lgpd',
      category: 'server',
      title: 'Privacidade, dados e LGPD',
      summary: 'Cuide de conversas, chaves, treinamentos, logs e backups como dados sensíveis.',
      keywords: ['LGPD', 'privacidade', 'dados pessoais', 'retenção', 'segurança', 'logs'],
      sections: [
        section('Dados tratados', p('O sistema pode processar nomes, telefones, mensagens, áudios, imagens, treinamentos, registros de pagamento e dados de uso. Nem todo dado é necessário para o atendimento; recolha apenas o que tiver finalidade definida.')),
        section('Boas práticas', ul([
          'Restrinja quem pode acessar o painel e a VPS.',
          'Use senhas fortes e diferentes para painel, SSH e provedores.',
          'Revogue chaves expostas.',
          'Defina prazo de retenção de conversas e logs.',
          'Mantenha backups criptografados e com acesso restrito.',
          'Não publique dados de clientes em prints ou issues.',
          'Tenha um processo para solicitações de acesso, correção e exclusão.'
        ])),
        section('Logs e repositórios', p('O log dos Zaps contém conversas reais e por isso não deve ser versionado no repositório Git de dados ou enviado a backups públicos. O arquivo persistente é ignorado pelo Git e recebe permissão restrita quando o sistema operacional permite.')),
        section('Áudios e mídias', p('Áudios e imagens podem conter dados pessoais. O sistema libera o base64 depois da transcrição para reduzir retenção em memória, mas isso não elimina a necessidade de política de retenção no disco e nos backups.')),
        section('Pagamentos', p('Assinaturas de pagamento, comprovantes e dados financeiros não devem aparecer no log do Zap. Guarde apenas o necessário para auditoria e siga as regras aplicáveis ao seu negócio.')),
        section('Responsabilidade', p('Esta Ajuda orienta o uso técnico, mas não substitui revisão jurídica. Contratos, consentimento, avisos de privacidade e procedimentos de atendimento a titulares devem ser adequados à operação.'))
      ],
      related: ['backup-seguranca', 'chaves-api', 'log-zaps', 'audio-transcricao']
    },
    {
      id: 'log-zaps',
      category: 'logs',
      title: 'Log do Zap: eventos, interações e auditoria',
      summary: 'Leia a timeline, encontre recebidas, respostas, envios e mudanças sem duplicidade.',
      keywords: ['log', 'evento', 'interação', 'auditoria', '×N', 'duplicado', 'histórico'],
      featured: true,
      sections: [
        section('O que aparece no log', ul([
          'Mensagens recebidas, com contato, número, tipo e conteúdo.',
          'Resposta completa gerada pela IA.',
          'Mensagens enviadas pela IA, pelo dono ou por campanha.',
          'Tentativas, avisos e erros relevantes.',
          'Mudanças de configuração do Zap.',
          'Alterações de assinatura, fatura, treinamento e provedor.',
          'Status de conexão e eventos operacionais.'
        ])),
        section('Ordem correta', p('A recebida é registrada antes da IA. Depois aparece a resposta gerada e, por fim, o envio. Se a IA responder e a mesma recebida voltar a aparecer sem nova mensagem do contato, isso é um eco indevido e deve ser investigado.')),
        section('Agrupamento ×N', p('Mensagens idênticas consecutivas aparecem em uma única entrada com contador. Por exemplo, 100 recebidas iguais seguidas aparecem como uma linha com ×100. Os eventos individuais continuam preservados no histórico interno para auditoria.')),
        section('Deduplicação', p('Reentregas do WhatsApp e chamadas repetidas usam identificadores para evitar duplicar o mesmo evento. Mensagens diferentes com o mesmo texto continuam sendo eventos distintos e podem ser agrupadas apenas se forem consecutivas.')),
        section('Copiar log', p('Use Copiar Log para levar a visualização agrupada para a área de transferência. A cópia inclui horário, categoria, contato, conteúdo e contador. Trate o conteúdo como dado sensível.')),
        section('Persistência e privacidade', p('O histórico é salvo na VPS e carregado ao abrir o log. Ele não é um terminal para executar comandos. Chaves de API, assinaturas de pagamento e base64 de mídia não devem ser registrados.')),
        section('Como investigar um problema', ol([
          'Anote o horário aproximado.',
          'Abra o log do Zap afetado.',
          'Procure a última recebida antes do sintoma.',
          'Confira se houve resposta da IA e envio.',
          'Veja avisos ou erros entre esses eventos.',
          'Use o log do servidor se o problema for queda geral.'
        ]))
      ],
      related: ['conversas', 'criar-editar-zap', 'assinaturas', 'servidor-vps', 'privacidade-lgpd']
    },
    {
      id: 'problemas-conexao',
      category: 'troubleshooting',
      title: 'Problemas de conexão do Zap',
      summary: 'Checklist para código que não aparece, Zap desconectado e falhas de autenticação.',
      keywords: ['não conecta', 'código não aparece', 'QR', 'desconectado', 'pareamento', 'erro'],
      sections: [
        section('Código ou QR não aparece', ol([
          'Confira o telefone cadastrado com DDI e DDD.',
          'Confira se a assinatura permite conexão.',
          'Verifique se a VPS e o backend estão no ar.',
          'Aguarde a janela de conexão terminar de iniciar.',
          'Gere um novo código se o anterior expirou.',
          'Consulte o log do servidor se o problema afetar todos os Zaps.'
        ])),
        section('Zap fica desconectado', ul([
          'Confira internet do telefone e da VPS.',
          'Verifique se o aparelho foi removido do WhatsApp.',
          'Não abra outra instância do mesmo número.',
          'Use Conectar novamente.',
          'Se houver falha de autenticação, refaça o pareamento.',
          'Depois de reconectar, faça um teste real.'
        ])),
        section('Erro de página ou protocolo', p('O sistema pode tentar recuperar a página do WhatsApp. Se o erro se repetir, reinicie a conexão em horário controlado e preserve os logs para análise. Evite ficar clicando em Conectar várias vezes.')),
        section('Todos os Zaps caíram', p('Isso indica problema na VPS, no backend ou na rede, não em um único telefone. Verifique o status do servidor, o health, os logs e os recursos da máquina.')),
        section('Dados para suporte', ul([
          'Nome e ID do Zap.',
          'Horário do problema.',
          'Status exibido.',
          'Mensagem de erro.',
          'Trecho do log do Zap e do servidor.',
          'Se foi troca de telefone, chip ou aparelho.'
        ]))
      ],
      related: ['conectar-whatsapp', 'status-reconexao', 'servidor-vps', 'problemas-app']
    },
    {
      id: 'problemas-ia',
      category: 'troubleshooting',
      title: 'Problemas com a IA e provedores',
      summary: 'Diagnóstico para nenhum modelo, chave inválida, resposta vazia e fallback.',
      keywords: ['IA não responde', 'modelo', 'chave inválida', '401', 'resposta vazia', 'erro IA'],
      sections: [
        section('A IA não responde', ol([
          'Confira se a mensagem foi recebida no log.',
          'Verifique se o Zap está ativado e dentro do horário.',
          'Confira se o contato não está bloqueado.',
          'Confira se a assinatura está regular.',
          'Teste o provedor e o modelo.',
          'Confira seleção de provedor/chave/modelo no Zap.',
          'Procure erros no log entre recebida e envio.'
        ])),
        section('Erros de provedor', table(['Erro', 'Provável causa e ação'], [
          ['401 / 403', 'Chave ou permissão; corrija ou rotacione.'],
          ['404', 'Modelo ou URL; confira o identificador.'],
          ['429', 'Cota ou limite; aguarde ou troque de chave/modelo.'],
          ['500 / 502 / 503', 'Falha do provedor; tente novamente ou use fallback.'],
          ['Timeout', 'Rede, URL ou lentidão; teste provedor e VPS.']
        ])),
        section('Resposta vazia ou inválida', p('O sistema pode descartar texto vazio, cortado ou com artefatos e tentar outro modelo. Se todos falharem, uma mensagem técnica pode ser enviada. Revise modelo, provedor, tamanho do contexto e verificador.')),
        section('Resposta errada', ul([
          'Confira personalidade e área.',
          'Procure contradições nos treinamentos.',
          'Atualize preços e regras.',
          'Teste com a pergunta exata que falhou.',
          'Não aumente o prompt sem necessidade; torne as instruções mais claras.'
        ])),
        section('Custo alto', p('Revise quantos provedores e modelos estão habilitados, uso de fallback, tamanho dos treinamentos e volume de mensagens. Compare o consumo com as estatísticas e com o painel do provedor.'))
      ],
      related: ['provedores', 'chaves-api', 'modelos', 'testar-provedor', 'boas-praticas-ia']
    },
    {
      id: 'problemas-audio',
      category: 'troubleshooting',
      title: 'Problemas com áudio e transcrição',
      summary: 'O que fazer quando o áudio não baixa, fica na fila ou chega vazio à IA.',
      keywords: ['áudio não funciona', 'transcrição', 'fila', 'whisper', 'STT', 'download'],
      sections: [
        section('Áudio não chegou à IA', ol([
          'Confira se a mensagem de áudio aparece na conversa e no log.',
          'Verifique se o download falhou ou a mídia expirou.',
          'Peça para o cliente reenviar o áudio.',
          'Se persistir, ofereça a opção de responder por texto.'
        ])),
        section('Áudio parou na fila', ul([
          'Verifique o serviço assistente-zap-stt na VPS.',
          'Confira memória, CPU e espaço em disco.',
          'Veja se muitas tarefas estão RETRYING.',
          'Aguarde a fila processar; não crie vários workers manualmente.',
          'Se o motor estiver indisponível, o atendimento por texto deve continuar.'
        ])),
        section('Transcrição vazia ou errada', p('Silêncio, ruído e música podem ser descartados. O modelo tiny pode errar em sotaque, nomes e ambientes barulhentos. Peça para repetir em local silencioso ou enviar texto.')),
        section('Falha definitiva', p('Áudios corrompidos ou permanentemente indisponíveis podem ir para a fila de falhas definitivas. Isso protege o serviço, mas não recupera o conteúdo automaticamente. Solicite novo envio quando necessário.')),
        section('Fallback externo', p('Se habilitado, ele pode tentar provedores externos quando o motor local não está disponível. Isso pode gerar custo. Desative se não houver controle de consumo.'))
      ],
      related: ['audio-transcricao', 'servidor-vps', 'conversas', 'log-zaps']
    },
    {
      id: 'problemas-assinatura',
      category: 'troubleshooting',
      title: 'Problemas com assinatura e fatura',
      summary: 'Resolva status inconsistente, fatura sem ação e Zap bloqueado por pagamento.',
      keywords: ['assinatura', 'fatura', 'não aparece', 'bloqueado', 'atraso', 'carência', 'pagamento'],
      sections: [
        section('Zap bloqueado por pagamento', ol([
          'Confira o mês e o status da fatura.',
          'Se está em carência, aguarde ou prorrogue.',
          'Se venceu e a carência terminou, confirme o pagamento.',
          'Depois de pagar, atualize a tela e confira o acesso.',
          'Se o pagamento já foi confirmado, verifique duplicidade e logs.'
        ])),
        section('Fatura sem card ou ação', ul([
          'A fatura pode estar futura e fora da janela de 5 dias.',
          'O Zap pode estar sem assinatura ativa.',
          'O mês pode já estar pago ou cancelado.',
          'Os dados da tela podem estar antigos; reabra o app.',
          'Confira se a fatura pertence ao Zap selecionado.'
        ])),
        section('Status em atraso sem fatura', p('Revise a configuração do plano, a data de criação e o livro de faturas. Não apague o Zap para tentar corrigir. Use o log e o suporte técnico com o período afetado.')),
        section('Pagamento confirmado mas acesso não voltou', p('Aguarde a atualização de cache, confira se a fatura está paga e se não há outra fatura vencida. Se persistir, reinicie a sessão do painel e verifique os eventos no log.')),
        section('Cancelamento e próximo mês', p('Uma fatura cancelada isenta aquele mês e não deve causar atraso. O mês seguinte continua no ciclo normal. Cancelar o mês não desativa a assinatura.'))
      ],
      related: ['assinaturas', 'faturas', 'pagamento', 'cancelamento-prorrogacao']
    },
    {
      id: 'problemas-app',
      category: 'troubleshooting',
      title: 'Problemas no app, login e desempenho',
      summary: 'Solucione sessão expirada, código antigo, lentidão e falhas de conexão com a VPS.',
      keywords: ['app lento', 'login', 'senha', 'token', 'travando', 'código antigo', 'WebSocket'],
      sections: [
        section('Login recusado', ul([
          'Confira a URL HTTPS da VPS.',
          'Use a senha administrativa do painel, não a senha SSH.',
          'Se a senha foi alterada na VPS, o serviço precisa ser reiniciado.',
          'O token de login tem validade padrão de 7 dias; entre novamente quando expirar.',
          'Não use HTTP puro para enviar a senha.'
        ])),
        section('App mostra código ou tela antiga', p('Instâncias antigas mantêm o código carregado na memória. Feche completamente o app e abra novamente depois de uma atualização. Não basta minimizar ou trocar de tela.')),
        section('App lento ou travando', ul([
          'Feche instâncias duplicadas do mesmo app.',
          'Evite abrir o log com milhares de eventos sem necessidade.',
          'Atualize o app e a VPS.',
          'Verifique memória e CPU da VPS.',
          'No PC de desenvolvimento, use as flags de gráfico desativado se houver crash de GPU.',
          'Teste uma janela por vez antes de aumentar a carga.'
        ])),
        section('Dados não atualizam', ul([
          'Confira a conexão WebSocket com a VPS.',
          'Atualize ou reabra a tela.',
          'Verifique se o token não expirou.',
          'Compare o horário do evento no log.',
          'Se apenas um Zap estiver afetado, investigue o Zap; se todos, investigue a VPS.'
        ])),
        section('Tela branca ou quadrados ao rolar', p('Pode ser problema de gráfico, cache ou instância antiga. Reabra o app com o código atualizado. Se persistir, reinicie o computador e verifique drivers/aceleração de hardware.'))
      ],
      related: ['servidor-vps', 'status-reconexao', 'backup-seguranca', 'primeiros-passos']
    },
    {
      id: 'glossario',
      category: 'reference',
      title: 'Glossário do sistema',
      summary: 'Significado dos termos técnicos e comerciais usados no app e nesta Ajuda.',
      keywords: ['termo', 'sigla', 'JID', 'LID', 'STT', 'DLQ', 'API', 'fallback'],
      sections: [
        section('Termos principais', table(['Termo', 'Significado'], [
          ['Zap', 'Assistente de WhatsApp com conexão, IA e configurações próprias.'],
          ['Backend', 'Serviço que executa as operações na VPS.'],
          ['VPS', 'Servidor remoto que mantém o sistema funcionando 24 horas.'],
          ['WebSocket', 'Canal de atualizações em tempo real entre VPS e painel.'],
          ['Provedor', 'Serviço que oferece modelos e acesso à IA.'],
          ['Modelo', 'Versão específica de IA usada para gerar respostas.'],
          ['Chave de API', 'Credencial que autoriza chamadas ao provedor.'],
          ['Fallback', 'Tentativa de uma opção alternativa quando a principal falha.'],
          ['Personalidade', 'Conjunto de instruções de estilo e comportamento.'],
          ['Treinamento', 'Informações do negócio fornecidas à IA.'],
          ['JID', 'Identificador de conversa ou contato no WhatsApp.'],
          ['LID', 'Identificador alternativo de contato usado pelo WhatsApp.'],
          ['Autochat', 'Uso do próprio número do Zap como entrada para a IA.'],
          ['STT', 'Conversão de fala em texto.'],
          ['whisper.cpp', 'Motor local de transcrição usado na VPS.'],
          ['DLQ', 'Fila de tarefas que falharam de forma definitiva.'],
          ['Carência', 'Prazo de tolerância após o vencimento.'],
          ['Fatura', 'Cobrança mensal de um período.'],
          ['Idempotente', 'Operação que pode ser repetida sem duplicar o efeito.'],
          ['Log do Zap', 'Timeline de eventos e interações de um assistente.'],
          ['×N', 'Quantidade de eventos idênticos consecutivos agrupados.']
        ])),
        section('Siglas de status', table(['Sigla ou termo', 'Significado'], [
          ['Ready / pronto', 'Conexão WhatsApp operacional.'],
          ['Authenticated', 'Autenticado, ainda sincronizando.'],
          ['Disconnected', 'Sem conexão ativa.'],
          ['Auth failure', 'Falha de autenticação; novo pareamento pode ser necessário.'],
          ['RETRYING', 'Tarefa aguardando nova tentativa.'],
          ['DLQ', 'Falha definitiva que precisa de análise ou novo envio.']
        ]))
      ],
      related: ['visao-geral', 'audio-transcricao', 'assinaturas', 'log-zaps']
    }
  ];

  function normalizeText(value) {
    return String(value == null ? '' : value)
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
  }

  function blockText(block) {
    if (!block || typeof block !== 'object') return '';
    if (block.type === 'table') {
      return [...(block.headers || []), ...(block.rows || []).flat()].join(' ');
    }
    if (block.type === 'list' || block.type === 'steps') return (block.items || []).join(' ');
    return [block.title, block.text].filter(Boolean).join(' ');
  }

  function articleText(article) {
    return (article.sections || []).map(item => [item.title, ...(item.blocks || []).map(blockText)].join(' ')).join(' ');
  }

  function search(query, categoryId) {
    const terms = normalizeText(query).split(/\s+/).filter(Boolean);
    if (!terms.length) return categoryId ? articles.filter(article => article.category === categoryId) : articles.slice();
    return articles
      .filter(article => !categoryId || article.category === categoryId)
      .map(article => {
        const title = normalizeText(article.title);
        const summary = normalizeText(article.summary);
        const keywords = normalizeText((article.keywords || []).join(' '));
        const body = normalizeText(articleText(article));
        let score = 0;
        let matched = false;
        for (const term of terms) {
          if (title.includes(term)) {
            score += title === term ? 30 : 18;
            matched = true;
          }
          if (keywords.includes(term)) { score += 10; matched = true; }
          if (summary.includes(term)) { score += 6; matched = true; }
          if (body.includes(term)) { score += 2; matched = true; }
        }
        if (!matched) return null;
        return { article, score };
      })
      .filter(Boolean)
      .sort((a, b) => b.score - a.score || a.article.title.localeCompare(b.article.title, 'pt-BR'))
      .map(item => item.article);
  }

  function readingTime(article) {
    const words = articleText(article).trim().split(/\s+/).filter(Boolean).length;
    return Math.max(2, Math.ceil(words / 180));
  }

  const articleById = new Map(articles.map(article => [article.id, article]));
  const categoryById = new Map(categories.map(category => [category.id, category]));

  return {
    categories,
    articles,
    normalizeText,
    articleText,
    search,
    readingTime,
    getArticle: (id) => articleById.get(String(id)) || null,
    getCategory: (id) => categoryById.get(String(id)) || null,
    listByCategory: (id) => articles.filter(article => article.category === String(id))
  };
});
