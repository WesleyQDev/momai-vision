# MomAI Vision

A MomAI Vision conecta a webcam e as câmeras de segurança ao assistente. Ele vê o que está acontecendo, descreve a cena e avisa quando encontra movimento ou uma pessoa.

## O que você pode fazer

- Pedir uma descrição do que a câmera está vendo.
- Receber alertas quando alguém aparecer na área monitorada.
- Criar monitoramentos automáticos, como avisar quando alguém aparecer ou se mover na entrada.
- Acompanhar as câmeras ao vivo e ver as fotos capturadas.
- Pausar e retomar o monitoramento quando quiser.

## Exemplos

- "O que você está vendo agora?"
- "Tire uma foto da câmera da garagem."
- "Me avise quando alguém chegar na entrada."
- "Avise se houver movimento na porta dos fundos."
- "Pause o monitoramento da garagem."

## Como usar

1. Abra o MomAI e clique no ícone de Câmeras.
2. Escolha a webcam ou informe o endereço da câmera de segurança.
3. Ative as câmeras que quer acompanhar.
4. Peça fotos, descrições ou monitoramento no chat.

## Privacidade

O processamento das imagens acontece no seu computador. As fotos ficam salvas localmente e a descrição usa o modelo de visão local do MomAI. As imagens não são enviadas para servidores da MomAI. As fotos ficam por 7 dias por padrão (você pode definir de 1 a 90 dias), no máximo 200; os alertas ficam por 90 dias, no máximo 200. Itens mais antigos são apagados automaticamente. Ao mover uma câmera PTZ em passos, um frame reduzido pode ser anexado ao modelo de visão ativo para o assistente ver o resultado; ele não é salvo na galeria nem exibido no chat.

## Permissões

- **Câmera:** para acessar a webcam.
- **Rede:** para acessar as câmeras IP na sua rede local.
- **Processo e shell:** para executar ferramentas locais neste computador (como o FFmpeg) que leem os streams das câmeras.
- **Sistema de arquivos (leitura e escrita):** para salvar fotos e alertas localmente e lê-los depois.

Observação: câmeras IP que usam RTSP precisam do FFmpeg instalado neste computador. Sem ele, essas câmeras não conectam (webcams e câmeras MJPEG não são afetadas).
