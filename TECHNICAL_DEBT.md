# MomAI Vision: auditoria de dívidas técnicas

Data: 2026-12-16
Extensão: `C:\Users\wesle\dev\00 - Momai Extensions\momai-vision`
Base analisada: branch `feat/redesign-monitor-and-add-camera` no commit `130e0fd`, com alterações locais não commitadas em `manifest.json`, `src/page.tsx`, `src/page.alerts.test.tsx` e `src/page.gallery.test.tsx`.
Verificações de base: `pnpm typecheck` passou sem erros; `pnpm test` passou com 58 arquivos e 411 testes (com avisos de `act(...)`, `HTMLCanvasElement.getContext` e logs `[vision-diag]`).

Método: 5 subagentes de auditoria somente leitura (UI/arquitetura, runtime/motores, manifesto/contratos, testes/CI/docs, segurança/credenciais), consolidados e deduplicados abaixo. Nenhum arquivo de código foi alterado durante a auditoria.

Legenda:

- Severidade: Alta, Média, Baixa.
- Esforço: P (pequeno), M (médio), G (grande).
- Tipo: complexo (exige decisão/refatoração cuidadosa) ou simples (mecânico/local).
- Status: Thread N (endereçada nesta rodada) ou Backlog (documentada para rodada futura).

## Resumo

| Categoria | Alta | Média | Baixa | Total |
| --- | --- | --- | --- | --- |
| Segurança e credenciais (SEC) | 4 | 7 | 7 | 18 |
| Runtime e confiabilidade (RT) | 4 | 11 | 6 | 21 |
| Contratos, manifesto e SDK (CT) | 2 | 6 | 1 | 9 |
| Frontend, UI e i18n (UI) | 4 | 11 | 3 | 18 |
| Testes, CI, build e docs (QA/DOC) | 1 | 8 | 4 | 13 |
| Total | 15 | 43 | 21 | 79 |

Principais riscos: credenciais de câmera em texto puro no `localStorage` e no prefill do renderer; SSRF via XAddr ONVIF e bypass IPv6/redirect; permissões `allow` em tools físicas/destrutivas; engine CV e FFmpeg sem supervisão de processo; MotionGate lendo RGBA como RGB; manifesto com schemas vazios e drift de contrato; ZIP de release sem os bundles dos widgets.

## Plano de threads

| Thread | Modelo principal | Escopo | Dívidas |
| --- | --- | --- | --- |
| 1 | DeepSeek V4.1 Flash 1214 high | Runtime: engine, FFmpeg, motion, frame velho, mjpeg-worker, logs, snapshots | RT-01, RT-02, RT-03, RT-05, RT-06, RT-07, RT-12, RT-20, SEC-05, SEC-08, SEC-10 (parcial), CT-03 (código) |
| 2 | DeepSeek V4.1 Flash 1214 high | Rede/ONVIF/SSRF/PTZ/descoberta/RTSP auth | SEC-02, SEC-03, SEC-04, SEC-09 (ONVIF/runtime), SEC-11, SEC-13, SEC-15, SEC-16, RT-10, RT-11, RT-18 |
| 3 | DeepSeek V4.1 Flash 1214 high | Manifesto: permissões, schemas uiOnly, eventos/action, storage, teste de contrato | SEC-01, CT-02, CT-03 (manifesto), CT-04, CT-08, CT-09, QA-02 |
| 4 | DeepSeek V4.1 Flash 1214 high | Credenciais: localStorage, prefill de senha, fallback AES | SEC-06 (parcial), SEC-07, SEC-17 |
| 5 | Muse Ember 1.1 max | Docs, CI, release ZIP e testes | QA-01, QA-03, QA-04, QA-07 (parcial), QA-08 (parcial), QA-10, DOC-01, DOC-02, DOC-03 |
| 6 | Muse Ember 1.1 max | UI simples, i18n, acessibilidade PTZ e widgets | UI-09, UI-10 (parcial), UI-14, UI-17 (parcial), SEC-09 (widget) |

Os subagentes das threads mantêm o padrão configurado (Ember 1.1 max).

## Segurança e credenciais (SEC)

### SEC-01: Permissões `allow` em tools físicas e destrutivas do modelo
- **Severidade:** Alta. **Categoria:** autorização/prompt injection. **Esforço:** P. **Tipo:** complexo. **Status:** Thread 3.
- **Evidência:** diff local de `manifest.json` adiciona `permission: "allow"` a `control_ptz` (~329), `capture_snapshot` (~387), `update_monitoring` (~430), `pause_monitoring` (~564), `resume_monitoring` (~582), `stop_monitoring` (~600) e `show_overlay` (~634). Sem declaração, o host falha fechado para `ask` (`docs/extensions/tools.md:94-95`). `stop_monitoring {all:true}` apaga todos os monitores (`src/runtime.ts:4238-4252`).
- **Impacto:** prompt injection (inclusive texto visto pela câmera) pode mover PTZ, capturar fotos e apagar/reconfigurar monitoramentos sem confirmação humana.
- **Recomendação:** `allow` apenas para leitura/overlay e tools `uiOnly`; `ask` para `control_ptz`, `capture_snapshot`, `update_monitoring`, `pause_monitoring`, `resume_monitoring` e `stop_monitoring`. Avaliar confirmação adicional para `all:true`.

### SEC-02: SSRF via XAddr ONVIF e endpoint persistido sem validação
- **Severidade:** Alta. **Categoria:** SSRF/credenciais. **Esforço:** M. **Tipo:** complexo. **Status:** Thread 2.
- **Evidência:** `src/vision/onvif-ptz.ts:429-447` extrai `ptzUrl`/`mediaUrl` do XML; linhas 642/673 usam como endpoint e 653/683 postam SOAP para URL arbitrária sem `validateCameraUrl`. `src/runtime.ts:5458-5468` persiste `serviceUrl` em `ptz_endpoints` e 5552-5555 recarrega sem validar. Warmup de `syncIpCameras` sonda todas as câmeras IP no boot (`runtime.ts:425-428`).
- **Impacto:** câmera maliciosa ou MITM na LAN redireciona comandos PTZ/digest WS-Security para metadata/loopback/host interno, com persistência entre restarts.
- **Recomendação:** aceitar XAddr somente no mesmo host da câmera configurada, validar esquema/IP com o validador de URL e revalidar `ptz_endpoints` ao carregar e ao salvar.

### SEC-03: Bypass IPv6 mapeado, `fe80::/10` incompleto e `localhost.`
- **Severidade:** Média. **Categoria:** SSRF/validação. **Esforço:** P. **Tipo:** simples. **Status:** Thread 2.
- **Evidência:** `src/vision/camera-url.ts:54-62` bloqueia só `::1`, `::`, prefixo `fe80:` e `fd00:ec2::254`; `::ffff:127.0.0.1` normaliza para `[::ffff:7f00:1]` e passa; `fe90::1` também passa; `localhost.` com ponto final passa em `:89`. O stream usa só validação síncrona (`runtime.ts:748-754,789-790`).
- **Impacto:** URLs `rtsp://[::ffff:7f00:1]`, `http://[::ffff:a9fe:a9fe]` ou `localhost.` alcançam loopback/metadata.
- **Recomendação:** parsear IPv6 de verdade, bloquear `::ffff:0:0/96`, `fe80::/10`, `fc00::/7`, loopback mapeado e normalizar host removendo ponto final e `*.localhost`; atualizar testes.

### SEC-04: Redirect e DNS rebinding contornam a validação SSRF
- **Severidade:** Média. **Categoria:** SSRF/TOCTOU. **Esforço:** M. **Tipo:** complexo. **Status:** Thread 2.
- **Evidência:** `assertCameraUrlSafe` com DNS só roda no `toolConfigure` (`runtime.ts:4907`) e tolera falha de DNS (`camera-url.ts:136-138`). Na conexão só há validação síncrona (`runtime.ts:749,789`) e `fetch` de MJPEG/snapshot (`runtime.ts:808-812,831-835`) segue redirects sem revalidar.
- **Impacto:** redirect 30x ou hostname que resolve limpo no cadastro e malicioso depois contorna o bloqueio de metadata/loopback.
- **Recomendação:** `redirect: 'manual'` com revalidação de cada `Location` (ou proibir cross-host), validar destino na abertura do stream e não depender só do `configure`.

### SEC-05: Stderr do FFmpeg sem redação em log e `lastError`
- **Severidade:** Média. **Categoria:** vazamento de segredos. **Esforço:** P. **Tipo:** simples. **Status:** Thread 1.
- **Evidência:** `src/runtime.ts:1324,1327,1336-1337,1363,1392-1393,1414-1415` logam e guardam stderr cru em `lastError`, exposto por `list_cameras` (`3566`) e `get_status` (`4298-4305`).
- **Impacto:** senha de RTSP pode aparecer em log persistente e no contexto do LLM.
- **Recomendação:** aplicar redação (`redactCameraUrl` e regex `://[^@\s]*@`) em toda linha de stderr, buffers e antes de persistir/retornar `lastError`.

### SEC-06: Chave AES de fallback co-localizada, `scryptSync` repetido e downgrade silencioso
- **Severidade:** Média. **Categoria:** armazenamento de segredos. **Esforço:** G. **Tipo:** complexo. **Status:** Thread 4 (cache e aviso), Backlog (exigir vault do SO).
- **Evidência:** `src/credentials.ts:44-47,55-66` grava marcador da chave AES em `camera_credentials_key` no mesmo storage dos ciphertexts; `scryptSync` roda a cada encrypt/decrypt (`:59,66,81,110`); quando o vault do host falha ou expira em 8s (`worker.ts:50-66`), o fallback AES é usado sem aviso (`credentials.ts:75-89`). Falha de decrypt vira auth limpa sem log (`runtime.ts:386-388`).
- **Impacto:** dump do storage decripta todas as senhas de câmera offline; bloqueio síncrono do event loop e diagnóstico invisível.
- **Recomendação:** cachear chave derivada em memória e logar fallback/falha uma vez; tratar vault do SO como obrigatório para novas gravações (ou provedor do host) em mudança dedicada com migração.

### SEC-07: `get_camera_credentials` devolve senha em claro ao renderer
- **Severidade:** Média. **Categoria:** exposição de segredos. **Esforço:** M. **Tipo:** complexo. **Status:** Thread 4.
- **Evidência:** `src/runtime.ts:4844-4852` retorna `{username,password}` descriptografados e, sem `url`, devolve a primeira credencial (`Object.keys(map)[0]`). `EditCameraModal.tsx:280-292` e `AddCameraModal.tsx:539-545,594-604` preenchem o campo de senha.
- **Impacto:** qualquer XSS/bundle comprometido da página vaza senhas de câmera; a senha trafega worker, host, webview e DOM sem necessidade.
- **Recomendação:** retornar apenas `username` e `hasCredential`/`hasPassword`; campo de senha vazio significa "manter atual" (o `toolConfigure` já preserva credencial quando a senha vem vazia, `runtime.ts:4942-4950`); exigir `url` ou negar quando ausente.

### SEC-08: Path traversal em `deleteSnapshotFiles`
- **Severidade:** Média. **Categoria:** path traversal. **Esforço:** P. **Tipo:** simples. **Status:** Thread 1.
- **Evidência:** `readSnapshotFile` valida id com regex (`runtime.ts:2040-2041`), mas `deleteSnapshotFiles` (`runtime.ts:2024-2034`) faz `path.join(snapshotsDir, id + '.jpg')` sem validar; `toolDeleteSnapshot` (`runtime.ts:4428-4433`) passa o id cru e o backfill legado pode trazer ids não sanitizados (`snapshots-store.ts:74-83`).
- **Impacto:** id `../../algo` apaga arquivo `.jpg` arbitrário alcançável pelo worker.
- **Recomendação:** aplicar allowlist de id e verificar `resolve` dentro de `snapshotsDir` em `deleteSnapshotFiles` para todos os chamadores.

### SEC-09: Corpos de resposta sem teto de tamanho
- **Severidade:** Baixa. **Categoria:** DoS/OOM. **Esforço:** P. **Tipo:** simples. **Status:** Thread 2 (ONVIF/snapshot), Thread 6 (widget).
- **Evidência:** ONVIF concatena corpo sem teto (`onvif-ptz.ts:520-528`); snapshot JPEG usa `res.arrayBuffer()` sem limite (`runtime.ts:820,837`); widget concatena `pending` sem teto (`useLiveWidget.ts:354-357`).
- **Impacto:** câmera maliciosa/lenta derruba worker persistente ou webview por memória.
- **Recomendação:** limite de bytes com abort nos três caminhos (ex.: 10MB ONVIF, 5MB snapshot/widget).

### SEC-10: Credenciais no argv do FFmpeg e PowerShell via string com wildcard
- **Severidade:** Baixa. **Categoria:** exposição local/injeção. **Esforço:** P/M. **Tipo:** simples/complexo. **Status:** Thread 1 (execFile e escape), Backlog (argv).
- **Evidência:** URL autenticada em argv do ffmpeg (`runtime.ts:1219-1220`; `rtsp-auth.ts:81-84`); kill de órfãos usa `exec("powershell ... -EncodedCommand ...")` (`runtime.ts:956-958,4658-4660`) e host entra em `-like '*...*'` sem escapar `* ? [ ]`.
- **Impacto:** senha visível a processos locais; host malicioso amplia match de processos ffmpeg a matar.
- **Recomendação:** `execFile('powershell', [...])` e escape de wildcards do `-like`; avaliar mecanismo sem segredo em argv.

### SEC-11: ONVIF sempre em HTTP claro mesmo com câmera HTTPS
- **Severidade:** Baixa. **Categoria:** downgrade de transporte. **Esforço:** M. **Tipo:** complexo. **Status:** Thread 2.
- **Evidência:** candidatos montados sempre com `http://` (`onvif-ptz.ts:464,638,700`) embora `sendOnvifSoap` suporte HTTPS (`:485-486`).
- **Impacto:** digest WS-Security e comandos PTZ viajam em claro na LAN.
- **Recomendação:** preservar HTTPS quando câmera/XAddr usam HTTPS e preferir candidatos HTTPS antes dos HTTP.

### SEC-12: `show_overlay` aceita imagem externa arbitrária
- **Severidade:** Baixa. **Categoria:** SSRF/privacidade no renderer. **Esforço:** P. **Tipo:** simples. **Status:** Backlog.
- **Evidência:** `isValidImage` aceita `http://`, `https://` e `/` (`runtime.ts:5234-5243`); `panel.tsx:78-86` usa em `<img src>`.
- **Impacto:** URL externa vira GET do renderer (tracking, sondagem interna).
- **Recomendação:** aceitar apenas `data:image/jpeg|png;base64` internos ou caminho `/media/camera/snapshot/<id>` validado.

### SEC-13: WS-Discovery confia em UDP não autenticado
- **Severidade:** Baixa. **Categoria:** entrada não confiável. **Esforço:** M. **Tipo:** complexo. **Status:** Thread 2.
- **Evidência:** `discovery.ts:55-121` faz parse por regex de qualquer resposta UDP; `XAddrs` sem teto (`:70`), nome de scopes (`:82`), IP do hostname do XAddr em vez do remetente (`:91-99`).
- **Impacto:** dispositivo malicioso na LAN forja respostas que induzem o usuário a adicionar câmera atacante.
- **Recomendação:** limitar `xaddrs`/scopes, validar IP/URL derivados com o validador de câmera e sinalizar origem.

### SEC-14: `execute()` do worker não distingue origem/`uiOnly`
- **Severidade:** Baixa. **Categoria:** defense in depth. **Esforço:** P. **Tipo:** simples. **Status:** Backlog.
- **Evidência:** `runtime.ts:5673-5694` despacha qualquer tool, inclusive `get_camera_credentials`, `configure` e deletes, sem checar `uiOnly`/origem; `worker.ts:209-224` aceita qualquer `execute`.
- **Impacto:** explorável só se o roteamento do host falhar; hoje o host filtra `uiOnly`, mas falta segunda camada.
- **Recomendação:** marcar tools internas no worker e recusar sem origem confiável de UI.

### SEC-15: PTZ `step` sem confirmação de parada nem lock por câmera
- **Severidade:** Baixa. **Categoria:** segurança física/robustez. **Esforço:** M. **Tipo:** complexo. **Status:** Thread 2.
- **Evidência:** `onvif-ptz.ts:766-801` move sem `Timeout`, dorme `durationMs`, envia stop em modo fast-ack que resolve no `finish`/`ECONNRESET` (`:532-546`), retorna `ok:true` mesmo com `stopped:false`. Não há lock por host em `toolControlPtz` (`runtime.ts:5446-5455`).
- **Impacto:** stop perdido deixa motor em movimento e chamadas paralelas entrelaçam move/stop.
- **Recomendação:** serializar PTZ por câmera, confirmar stop via `GetStatus`/repetição e retornar `ok:false` quando não confirmado.

### SEC-16: Parsing de auth RTSP frágil e eco de erros/args
- **Severidade:** Baixa. **Categoria:** robustez/logs. **Esforço:** P. **Tipo:** simples. **Status:** Thread 2.
- **Evidência:** `rtsp-auth.ts:44-48` trunca senha com `@` não codificado; `:65-66` usa `trim()` em senha e assume `admin` (`:77-79`). Logs de `start_monitoring` (`runtime.ts:3788,3832,3841`) serializam args que podem conter URL legada; erros ONVIF (`onvif-ptz.ts:411,771,847`) devolvem trecho da resposta ao modelo.
- **Impacto:** falha de auth e possível vazamento em configurações legadas; superfície de prompt injection via texto de erro da câmera.
- **Recomendação:** parsear userinfo respeitando codificação, não aplicar `trim()` em senha, redigir/truncar args e respostas de erro.

### SEC-17: Senhas de câmera em texto puro no `localStorage`
- **Severidade:** Alta. **Categoria:** armazenamento de segredos. **Esforço:** M. **Tipo:** complexo. **Status:** Thread 4.
- **Evidência:** `AddCameraModal.tsx:87-96` grava `password` em `momai-vision:camera-credentials-map`; `:647-668` grava `password` em `momai-vision:camera-defaults`; usado em `:674-687,702-715,723-736,788-796,865-873`. Teste `page.cameras.test.tsx:629-639` afirma `pass123` no `localStorage`.
- **Impacto:** qualquer acesso ao storage da origem lê credenciais RTSP/IP em claro, anulando o vault do backend.
- **Recomendação:** remover `password` das duas chaves, limpar chaves legadas na abertura, manter apenas username/preferências não secretas e usar `hasPassword` do backend.

## Runtime e confiabilidade (RT)

### RT-01: Engine CV sem supervisão efetiva em timeout e shutdown
- **Severidade:** Alta. **Categoria:** concorrência/processos. **Esforço:** M. **Tipo:** complexo. **Status:** Thread 1.
- **Evidência:** `runtime.ts:1700-1719` (timeout de 60s só rejeita promise, não mata o filho); `:1894-1905` (`stopEngine` só envia shutdown, não zera `engine`); `engine.ts:228-233` (watchdog de 30s em `Promise.race` no mesmo processo bloqueado pelo WASM síncrono).
- **Impacto:** filho travado continua sendo reutilizado e toda detecção seguinte enfileira em engine morto até reiniciar o worker.
- **Recomendação:** em timeout e shutdown, encerrar filho com escalonamento (SIGTERM/SIGKILL), zerar estado e aguardar `exit` antes de respawnar.

### RT-02: FFmpeg respawnado sem confirmar saída do processo anterior
- **Severidade:** Alta. **Categoria:** vazamento de processos/concorrência. **Esforço:** M. **Tipo:** complexo. **Status:** Thread 1.
- **Evidência:** `runtime.ts:1220` spawn; kills sem espera em `:1200,1235,1256,1385,1403,1426,1443`; `switchProfile` `:1192-1208` mata e respawna após 400ms fixos (`rtsp.ts:170`); `toolReloadCamera` `:4562-4567` para e inicia sem delay.
- **Impacto:** disputa pela sessão RTSP e churn/instabilidade em câmeras baratas.
- **Recomendação:** centralizar ciclo de vida com promise de saída por sessão e só spawnar após `exit` (com timeout e kill escalonado), removendo delays fixos.

### RT-03: `start` concorrente no mjpeg-worker cria loops duplicados
- **Severidade:** Alta. **Categoria:** concorrência. **Esforço:** M. **Tipo:** simples. **Status:** Thread 1.
- **Evidência:** `mjpeg-worker.ts:232-237` seta `isRunning=false`, aborta e chama `run()`; `run()` (`:139-145`) volta `isRunning=true` antes do primeiro `await`; loop antigo acorda do abort, vê `isRunning=true`, não quebra, dorme no backoff (`:221-228`) e volta a buscar frames compartilhando `ac`, `lastFrame`, `currentFrame`.
- **Impacto:** dois loops de fetch no mesmo worker, frames intercalados e erros espúrios.
- **Recomendação:** token de geração por sessão checado em cada iteração, catch e backoff; só geração atual emite frames.

### RT-04: Credenciais/config multi-worker sem lock nem invalidação
- **Severidade:** Alta. **Categoria:** consistência. **Esforço:** G. **Tipo:** complexo. **Status:** Backlog.
- **Evidência:** `rtsp-cooldown.ts:4-8` documenta múltiplos workers; `runtime.ts:296-301` cacheia `credentialMap` sem TTL/reload; `credentials.ts:142-147` salva mapa inteiro; `runtime.ts:4952-4957` remove credenciais usando mapa em memória; `updateConfig` (`runtime.ts:267-287`) tem lock só no processo.
- **Impacto:** lost update e perda silenciosa de credenciais/config entre workers.
- **Recomendação:** reler/mesclar storage imediatamente antes de salvar (com versão/etag se disponível) ou TTL curto para credenciais.

### RT-05: Timeouts que não cancelam e chamadas ao host sem deadline
- **Severidade:** Média. **Categoria:** timeouts. **Esforço:** M. **Tipo:** complexo. **Status:** Thread 1.
- **Evidência:** `withTimeout` (`runtime.ts:172-186`) não aborta a promise; usado em fetches `:808-812,831-835`. `hostFetch` (`:145-155`) não tem timeout default; chamadores sem proteção em automações `:3903,4002,4111,4164,4218,4243`, fallback `:1548,1558` e stop-watch `:2999,3015`; `worker.ts:209-232` sem deadline.
- **Impacto:** sockets/requests empilhados e tools penduradas quando host/câmera trava.
- **Recomendação:** compor `AbortController` no `withTimeout`/`hostFetch`, deadline default único e aplicar também nas automações.

### RT-06: MotionGate lê frame RGBA como RGB
- **Severidade:** Média. **Categoria:** correção/performance. **Esforço:** P. **Tipo:** simples. **Status:** Thread 1.
- **Evidência:** `runtime.ts:2431-2437` devolve `raw.data` do jpeg-js rotulado como `rgb`, mas jpeg-js entrega RGBA (stride 4); `vision/motion.ts:62` indexa com `* 3`. O teste `vision/motion.test.ts:4-8` monta RGB falso e mascara o bug. Varredura ainda percorre todos os pixels por tick (`motion.ts:56-68`).
- **Impacto:** grid de movimento desalinhado/diluído pelo alpha e thresholds descalibrados; CPU desperdiçada.
- **Recomendação:** corrigir formato/stride (ou decodificar RGB de verdade), considerar amostragem e ajustar teste para RGBA.

### RT-07: Frame velho consumido como frame atual
- **Severidade:** Média. **Categoria:** correção. **Esforço:** P. **Tipo:** simples. **Status:** Thread 1.
- **Evidência:** `getCameraFrame` (`runtime.ts:1531-1538`) devolve `entry.latest` sem olhar `latestTs`; `tickCamera` (`:2692-2702`) roda motion/YOLO em frame de qualquer idade; `capturePtzFrame` (`:5404-5426`) aceita primeiro frame não nulo após 250ms, que pode ser anterior ao movimento (`:5477-5491`).
- **Impacto:** presença/ausência sobre imagem congelada e feedback PTZ mostrando cena errada.
- **Recomendação:** exigir `latestTs` posterior ao início do tick/fim do step antes de consumir, reutilizando o campo existente.

### RT-08: `syncIpCameras` sem single-flight e decrypt sequencial
- **Severidade:** Média. **Categoria:** concorrência/performance. **Esforço:** M. **Tipo:** complexo. **Status:** Backlog.
- **Evidência:** `runtime.ts:396-420` zera `ipCameras` e faz `await authenticateCameraUrl` por câmera; chamado em `:461` e em paralelo com `refreshWebcams()` em `:3529-3531`, sem guarda de reentrância.
- **Impacto:** syncs sobrepostos duplicam entradas transitoriamente e repetem N decrypts IPC.
- **Recomendação:** single-flight com promise em voo e cache curto de credenciais resolvidas.

### RT-09: Fila de detecção e mutex sem deadline próprio
- **Severidade:** Média. **Categoria:** concorrência/timeouts. **Esforço:** M. **Tipo:** complexo. **Status:** Backlog.
- **Evidência:** `vision/detect-queue.ts:54-66` sem timeout; `acquireEngine` (`runtime.ts:1879-1884`) encadeia promises sem limite; `tickCamera` aguarda `engineDetectSerial` direto (`:2733`).
- **Impacto:** engine doente faz tick esperar a soma dos timeouts à frente na fila.
- **Recomendação:** deadline no caminho do ticker com resultado vazio explícito e log quando estourar.

### RT-10: Probe ONVIF cacheia fallback não verificado e sem orçamento total
- **Severidade:** Média. **Categoria:** rede/robustez. **Esforço:** M. **Tipo:** simples. **Status:** Thread 2.
- **Evidência:** `onvif-ptz.ts:453-470` testa 6 portas x 3 caminhos; primário 2s (`:638-639`) e 17 URLs com 1,5s cada em série (`:668-695`); falhando tudo, `:698-704` grava fallback chutado no cache servido sempre (`:631-632`). Prewarm em `runtime.ts:424-428` dispara para toda câmera IP no boot.
- **Impacto:** câmera fora do ar fica com PTZ quebrado até reiniciar worker e um comando pode bloquear dezenas de segundos.
- **Recomendação:** não cachear fallback não respondido (ou TTL curto), orçamento total de probe e deduplicação de probes concorrentes por host.

### RT-11: `sendOnvifSoap` sem teto/deadline total e sucesso falso no fast-ack
- **Severidade:** Média. **Categoria:** rede/robustez. **Esforço:** M. **Tipo:** simples. **Status:** Thread 2.
- **Evidência:** corpo sem limite (`onvif-ptz.ts:520-528`); timeout só de socket inativo (`:548-551`); fast-ack resolve sucesso no `finish` (`:532-537`) e response não checa status (`:513-518`); `ECONNRESET` vira sucesso (`:539-545`); chamadores aceitam (`:785-787,838-842`).
- **Impacto:** câmera hostil segura promise/memória e PTZ reporta sucesso para comando rejeitado.
- **Recomendação:** deadline total com abort, cap de corpo, handler de erro da resposta e distinguir "enviado" de "confirmado".

### RT-12: Promises flutuantes sem catch e erro de tick engolido
- **Severidade:** Média. **Categoria:** erros/observabilidade. **Esforço:** P. **Tipo:** simples. **Status:** Thread 1.
- **Evidência:** `void saveMonitors()` sem catch em `runtime.ts:3185,3392,3430,4557` (promise rejeita em timeout de storage, `worker-storage.ts:79-82`); ticker engole erro em `:2450-2454`; 46 `.catch(() => {})` no runtime.
- **Impacto:** unhandled rejection pode derrubar worker e falhas de monitor somem sem log.
- **Recomendação:** catch com log throttled nos sites `void` e logar erro de tick com amostragem.

### RT-13: Prune de snapshots e alertas custa O(N) IPC a cada gravação
- **Severidade:** Média. **Categoria:** performance. **Esforço:** M. **Tipo:** complexo. **Status:** Backlog.
- **Evidência:** `saveSnapshot` chama prune sempre (`runtime.ts:1993-2007`); `pruneSnapshots` lista até 1000 e remove uma a uma (`snapshots-store.ts:115-134`); `trimAlerts` idem (`:191-199`) a cada alerta (`runtime.ts:2850-2855`); `loadIndex` pede 1000 (`runtime.ts:1989-1991`).
- **Impacto:** cada alerta/snapshot paga listagens e remoções sequenciais no caminho quente.
- **Recomendação:** prune amostrado por tempo/contagem e remoção em lote quando o bridge permitir.

### RT-14: `get_status` tem efeitos colaterais e lógica divergente
- **Severidade:** Média. **Categoria:** acoplamento. **Esforço:** M. **Tipo:** complexo. **Status:** Backlog.
- **Evidência:** `toolGetStatus` (`runtime.ts:4336-4407`) inicia watch/stream/ticker dentro do `map` (`:4361-4366`), refaz matching (`:4342-4358`) e monta triggers diferentes da sincronização (`:4374` contra `:2571-2577`), com `createdAt=Date.now()` a cada poll (`:4377`, também `:2595`).
- **Impacto:** leitura de status liga câmeras, caminhos divergem e `since` muda a cada poll.
- **Recomendação:** função única de matching/montagem usada pelos dois caminhos e status sem side effects.

### RT-15: Maps e caches por câmera sem limpeza
- **Severidade:** Baixa. **Categoria:** vazamento de memória. **Esforço:** M. **Tipo:** simples. **Status:** Backlog.
- **Evidência:** `detectionSlots` (`runtime.ts:1761`), `cameraMetrics` (`:1829`), `lastPumpSeenAt` (`:2303`), `lastPumpBoxes` (`:4683`), `webcamLastSeen`/`webcamLastOnlineCheck` (`:2993,3293`), `lastAlertDataByCamera` (`:2250`, segura payload com imagem em `:2904-2919`) e `lastCaptureAt` (`frame-cache.ts:18`) só crescem; remoção em `toolConfigure` (`:5023-5024`) só limpa streams; `ptzEndpointCache` (`onvif-ptz.ts:595`) e `ptzStatusUnsupportedUntil` (`:50`) sem expiração.
- **Impacto:** crescimento lento em worker longevo e churn de IP/DHCP.
- **Recomendação:** rotina de limpeza por câmera nos fluxos de remoção/reload e TTL nos caches ONVIF.

### RT-16: Duplicação estrutural e monólito no runtime
- **Severidade:** Baixa. **Categoria:** arquitetura. **Esforço:** G. **Tipo:** complexo. **Status:** Backlog.
- **Evidência:** parser SOI/EOI repetido em `runtime.ts:867-890,1176-1303,1493-1510` apesar de `extractJpegFrame` (`mjpeg-parse.ts:43-71`); remap de IDs refeito em `runtime.ts:3151-3180,3386-3391,3411-3426`; matching fuzzy distinto em `:568-571,2513-2515,4352-4354` e exato em `:5340-5351`.
- **Impacto:** correções multiplicadas e comportamento inconsistente entre tools.
- **Recomendação:** extrair parser único, helper de remap e matcher; fatiar streams/engine/monitor de `runtime.ts` gradualmente.

### RT-17: Código morto ou inalcançável
- **Severidade:** Baixa. **Categoria:** dead code. **Esforço:** P. **Tipo:** simples. **Status:** Backlog.
- **Evidência:** fallback RTSP em `runtime.ts:910-917` inalcançável (retorno em `:758-764`) e ramo `rtsp://` de `parseCameraUrl` (`:614-631`); sem chamador produtivo: `saveAlerts` (`snapshots-store.ts:173`), `captureWidgetFrame` (`visionWidgets.ts:19`), `clearPtzCache`/`getAllPtzCachedEndpoints` (`onvif-ptz.ts:603-620`), alias `isRtspServerBusyError` (`rtsp.ts:356`).
- **Impacto:** manutenção enganosa; leitores acreditam em proteção inexistente.
- **Recomendação:** remover ramos/exports mortos ou religar com teste se o fallback for desejado.

### RT-18: Discovery com MessageID constante e varredura ARP sem teto
- **Severidade:** Baixa. **Categoria:** rede/recursos. **Esforço:** P. **Tipo:** simples. **Status:** Thread 2.
- **Evidência:** probes constantes geradas uma vez em `discovery.ts:21-45` e reutilizadas em `:263-272`; fallback usa `Promise.all` sobre todos os IPs do ARP (`:296-321`), cada um com até 3 probes TCP e subprocesso `arp` (`:302`).
- **Impacto:** MessageID repetido pode ser deduplicado por dispositivos e rede grande dispara centenas de sockets/processos.
- **Recomendação:** UUID por descoberta e limite de concorrência no fallback.

### RT-19: Validação fraca nas fronteiras de tools/config
- **Severidade:** Baixa. **Categoria:** validação/tipagem. **Esforço:** M. **Tipo:** simples. **Status:** Backlog.
- **Evidência:** dispatch genérico com `any` (`runtime.ts:5506`) e cast em `:5694`; `toolConfigure` valida só URL e persiste `name`, zones e schedules como vieram (`:4881-4933`); `name` numérico quebra `c.name.trim()` em `:568-571`; `detectionZones`/`schedule` sem clamp em `:3876,4064,4930`; ID `mon-${Date.now()}` (`:3870`) pode colidir (snapshot em `:1997` usa sufixo aleatório).
- **Impacto:** config malformada persistente quebrando lookups e regras inválidas silenciosas.
- **Recomendação:** coerção/validação na borda do `configure` e sufixo aleatório no ID de monitor.

### RT-20: Listener e cache de warmup após falha
- **Severidade:** Baixa. **Categoria:** vazamento/robustez. **Esforço:** P. **Tipo:** simples. **Status:** Thread 1.
- **Evidência:** `warmupEngine` remove `onMsg` só ao receber resposta (`runtime.ts:1733-1735`), vazando no timeout (`:1728-1730`); `startWarmup` guarda promise resolvida mesmo em erro porque o handler de rejeição (`:5592-5599`) converte para sucesso e nunca zera `warmupDone`.
- **Impacto:** listeners acumulados e warmup nunca reexecutado enquanto o filho viver.
- **Recomendação:** remover listener em `finally` e zerar `warmupDone` quando o warmup falhar.

### RT-21: Cooldown mínimo/padrão divergente por caminho
- **Severidade:** Média. **Categoria:** documentação/runtime. **Esforço:** M. **Tipo:** complexo. **Status:** Backlog (docs alinhadas na Thread 5).
- **Evidência:** UI `min=1,max=86400`, padrão 60 (`page.tsx:6032-6033,5446,5503`); manual runtime clamp 10-3600, padrão 300 (`runtime.ts:3854-3877,4069`); automação clamp 5-3600 (`triggers.ts:213`, teste `triggers.test.ts:198`); outro caminho grava `Math.max(1,...)` sem teto (`runtime.ts:3972`).
- **Impacto:** valor digitado é cortado para limites diferentes conforme o fluxo, sem feedback.
- **Recomendação:** centralizar constantes por tipo de monitor em um módulo único usado por UI, runtime e docs; retornar valor efetivo após clamp.

## Contratos, manifesto e SDK (CT)

### CT-01: Snapshots gravados direto no filesystem fora de `sessionFiles`
- **Severidade:** Alta. **Categoria:** armazenamento/contrato. **Esforço:** G. **Tipo:** complexo. **Status:** Backlog.
- **Evidência:** `manifest.json:857-884` só declara `collections`, sem `storage.sessionFiles`; `worker.ts:141` e `worker-storage.ts:143` expõem `sessionFiles` sem uso no runtime (`MomaiBridge` em `runtime.ts:115-137` não declara). Snapshots vão por `saveFile` no diretório da extensão (`runtime.ts:1999`; `worker.ts:162-176`) e leitura/remoção usa `node:fs/promises` com path derivado de `process.argv[3]` (`runtime.ts:2014-2049`); comentário admite vazamento no layout dev.
- **Impacto:** host não aplica quota/retenção/migração nos JPEGs; escrita no pacote instalado é frágil e órfãos não são reconciliados.
- **Recomendação:** declarar `storage.sessionFiles`, migrar leitura/escrita/remoção de snapshots para `momai.sessionFiles` e reconciliar órfãos no boot.

### CT-02: Schemas vazios nas 14 tools `uiOnly` e drift manifesto/runtime
- **Severidade:** Alta. **Categoria:** contratos/SDK. **Esforço:** M. **Tipo:** complexo. **Status:** Thread 3.
- **Evidência:** diff local adiciona 14 tools com `"properties": {}` (`manifest.json:686-824`), mas 12 leem args reais (`configure`, `frame_pump`, `delete_alert`, `discover_cameras`, `get_frame`, `start_monitoring` etc.). `get_ptz_presets` existe no runtime (`runtime.ts:5496-5503,5532`) sem entrada no manifesto; `control_ptz` não declara ação `warmup` usada pela UI (`page.tsx:6245`, `PtzControlCard.tsx:332`) e runtime aceita aliases `camera`/`name` (`runtime.ts:5439`); `list_cameras` sem `parameters` apesar de ler `all`/`includeDiscovered` (`runtime.ts:3522`); `start_monitoring` mantém parsing por texto livre/aliases (`runtime.ts:3740,3748-3817`), contra a regra de contrato sem aliasing.
- **Impacto:** validação de schema do host fica nula em tools sensíveis; `pnpm check:extensions` tende a acusar drift; `get_ptz_presets` fica inalcançável pela via declarada.
- **Recomendação:** hidratar schemas a partir das assinaturas do runtime (campos, tipos, `required`), declarar `get_ptz_presets` (uiOnly) ou remover, incluir `warmup` no enum de `control_ptz`, declarar parâmetros reais de `list_cameras` e remover aliases/free-text não declarados.

### CT-03: Retenção declarada (30d/90d) não corresponde ao código (7d/contagem)
- **Severidade:** Média. **Categoria:** privacidade/contrato. **Esforço:** M. **Tipo:** simples. **Status:** Thread 1 (prune de alertas em 90d), Thread 3 (manifesto), Thread 5 (docs).
- **Evidência:** `manifest.json:868-882` declara snapshots 30d e alerts 90d. Runtime usa padrão 7 dias, clamp 1-90, máximo 200 (`runtime.ts:1923,1995-1996`), com prune só ao salvar snapshot; alertas só são aparados por contagem em 200 (`runtime.ts:2850-2855`; `snapshots-store.ts:192-199`). `SKILL.md:126` cita "7 dias / máximo 200 / 100MB", mas não existe limite de 100MB no código.
- **Impacto:** promessa de retenção inconsistente para usuário e loja; alertas antigos podem persistir indefinidamente; snapshots somem antes do declarado.
- **Recomendação:** política única (snapshots padrão 7d configurável 1-90, alertas 90d/200), poda de alertas por idade, poda na inicialização quando possível, remoção da menção a 100MB e alinhamento de manifesto/SKILL/UI.

### CT-04: Permissões subdeclaradas para `process`/`shell`/`filesystem`
- **Severidade:** Média. **Categoria:** permissões/segurança. **Esforço:** P. **Tipo:** simples. **Status:** Thread 3 (manifesto), Thread 5 (docs).
- **Evidência:** `manifest.json:120-123` declara só `camera` e `network`; runtime faz `spawn` de ffmpeg e engine (`runtime.ts:1220,1608`), `exec` de PowerShell (`:953-960`) e filesystem direto (`:2026-2044`; `worker.ts:89-116,162-176`). `momai-desktop` declara `filesystem:read/write`, `process`, `shell` e `network`.
- **Impacto:** declaração de capacidades não reflete o comportamento real; endurecimento futuro do sandbox quebra sem aviso.
- **Recomendação:** declarar permissões efetivas (`process`, `shell`, `filesystem:read`, `filesystem:write`) e alinhar READMEs; ou remover caminhos que exigem capacidades não declaradas.

### CT-05: `errorCode` de storage se perde no bridge e em catches
- **Severidade:** Média. **Categoria:** contratos/erros. **Esforço:** M. **Tipo:** simples. **Status:** Backlog.
- **Evidência:** bridge converte `errorCode` em `err.code` (`worker-storage.ts:42-46,70`), diferente de `SDKResponse.errorCode` (`sdk-shim.d.ts:6-11`); `execute` devolve só `{ok:false,error}` (`runtime.ts:5703-5705`); falhas de storage engolidas em `credentials.ts:61,65`, `snapshots-store.ts:57,72`, `runtime.ts:2852-2855`.
- **Impacto:** `quota_exceeded`, `permission_denied` e `not_found` ficam indistinguíveis para UI, LLM e suporte.
- **Recomendação:** padronizar `errorCode` na borda do bridge, propagar código nas respostas de tool e logar falhas de persistência com código.

### CT-06: Acoplamento cruzado com outras extensões e Hub via HTTP direto
- **Severidade:** Média. **Categoria:** arquitetura/zero-leak. **Esforço:** G. **Tipo:** complexo. **Status:** Backlog.
- **Evidência:** `page.tsx:5346-5358` chama `list_contacts`/`list_devices` em extensão arbitrária para seletores; `monitoring-format.ts:180-224` fixa rótulos de tools de outras extensões (WhatsApp, casa inteligente etc.); `SKILL.md:49-57` instrui assistente a usar `create_automation` e cita `system.notify`; runtime faz CRUD direto em `/automations` via `hostFetch` (`runtime.ts:3903,4002,4111,4218`) porque `MomaiBridge` do worker não expõe `api` (`runtime.ts:115-137`).
- **Impacto:** viola zero-referência cruzada e host genérico; renomear tool alheia quebra a Vision silenciosamente; depende de contrato HTTP não declarado no manifesto.
- **Recomendação:** derivar rótulos/opções de capabilities do host em runtime, remover referências a tools alheias do SKILL e centralizar automações na API pública do worker.

### CT-07: Drift do `sdk-shim.d.ts`, bypass de `sdk.api` e fallback 8000
- **Severidade:** Média. **Categoria:** SDK/contratos. **Esforço:** M. **Tipo:** simples. **Status:** Backlog (porta 8050/widgets parcial na Thread 6).
- **Evidência:** shim declara superfícies sem uso (`llm`, `oauth`, `process`, `system`, `browser`, `theme`, `scheduler`, `notifications`, `config`, `sdk-shim.d.ts:34-88`) e não declara `window.api.openOverlay` usado com `as any` (`panel.tsx:219,231`) nem `ttlMs` em `storage.set` (usado via bridge em `rtsp-cooldown.ts:82`). UI faz `fetch` direto com fallback `http://127.0.0.1:8000` (`page.tsx:449,853,2234,3606,3890`; `panel.tsx:162`), porta divergente do padrão 8050 (`runtime.ts:106-107`), e busca endpoints fora de `sdk.api` (`page.tsx:855,6459`).
- **Impacto:** tipos mentem, fallback morto mascara erro de configuração e há dois contratos paralelos (shim UI versus bridge worker).
- **Recomendação:** enxugar shim para a superfície usada, tipar `openOverlay`/`storage.set` com opções, rotear chamadas por `sdk.api`/helpers e remover fallback 8000.

### CT-08: `eventTypes.vision_alert` e action `show_overlay` defasados
- **Severidade:** Média. **Categoria:** contratos/eventos. **Esforço:** P. **Tipo:** simples. **Status:** Thread 3.
- **Evidência:** payload emitido inclui `cameraId`, `canonicalCameraId`, `camera`, `triggeredByDetail`, `monitorId`, `monitorLabel`, `confidence`, `boxes`, `snapshotId` (`runtime.ts:2834-2847,2936-2946`), mas `manifest.json:186-294` declara só 7 campos e omite `cameraId` usado em `AUTOMATION.md:30`/`SKILL.md:54`. Action `show_overlay` (`manifest.json:828-851`) declara só `cameraId/description/imageDataUri`, enquanto tool homônima aceita `cameraName`, `boxes`, `includeBoxes`, `showBoxes`, `tts` (`manifest.json:651-681`).
- **Impacto:** filtros de automação e UI gerada pelo manifesto não enxergam campos reais; action não aceita parâmetros documentados.
- **Recomendação:** completar fields do evento com o payload real e alinhar `inputSchema` da action ao da tool.

### CT-09: Rotas declaradas sem uso real e rota morta de snapshot no panel
- **Severidade:** Média. **Categoria:** contratos/rotas. **Esforço:** P. **Tipo:** simples. **Status:** Thread 6 (panel), Backlog (rotas do manifesto).
- **Evidência:** rotas `POST /frame`, `/configure`, `/ptz` (`manifest.json:309-325`) não são usadas pela UI, que usa `/extensions/momai-vision/command` (`page.tsx:750-752`); comentários do runtime ainda descrevem rotas como caminho da página (`runtime.ts:4694,4855`). Panel busca `GET /extensions/momai-vision/snapshot/${id}` (`panel.tsx:191`), rota inexistente no manifesto e sem endpoint, com falha engolida (`:197`).
- **Impacto:** imagem embutida do card do panel nunca carrega; mantenedores seguem caminho morto.
- **Recomendação:** painel deve usar `sdk.media.url` como a página (`page.tsx:613`); remover ou justificar rotas declaradas no manifesto.

### CT-10: Inventário de storage desatualizado e limites silenciosos de leitura
- **Severidade:** Baixa. **Categoria:** storage/hygiene. **Esforço:** P. **Tipo:** simples. **Status:** Thread 3 (manifesto), Backlog (paginação/backfill).
- **Evidência:** `manifest.json:860-865` lista `cameras.json` sem uso no código; chaves reais ausentes incluem `ptz_endpoints` (`runtime.ts:5462,5552`), `camera_credentials`/`camera_credentials_key` (`credentials.ts:44-45`) e `rtsp_cooldown` (`rtsp-cooldown.ts:13`). Leituras de collection usam teto fixo 1000 (`snapshots-store.ts:96,105,119,174,193`) e backfill legado só roda com collection vazia (`:60-85`).
- **Impacto:** inventário de dados incompleto para o usuário e limpeza pode não tocar linhas acima de 1000.
- **Recomendação:** atualizar `locations` com chaves reais, remover `cameras.json`, paginar/limpar além de 1000 e concluir backfill com collection não vazia.

## Frontend, UI e i18n (UI)

### UI-01: `page.tsx` monólito e `VisionPage` como god component
- **Severidade:** Alta. **Categoria:** arquitetura/separacão de responsabilidades. **Esforço:** G. **Tipo:** complexo. **Status:** Backlog.
- **Evidência:** `src/page.tsx` tem 8.636 linhas/358KB; concentra geometria de PTZ (`:94-201`), clipboard/share (`:470-697`), transporte `command` (`:746-772`), leitor MJPEG (`:880`), utilitários de imagem (`:1059`) e 10 componentes. `VisionPage` (`:6105-8635`, ~2.530 linhas) tem ~30 `useState` (`:6108-6207`) e embute poll de ~200 linhas (`:6477-6680`) com mapeamento `any` (`:6556-6650`) e escrita em `localStorage`.
- **Impacto:** custo alto de leitura/review, conflitos de merge, bundle carrega modais/parsers raramente usados.
- **Recomendação:** extrair por domínio mantendo reexports para testes: `lib/commands.ts`, `features/camera-live`, `features/dashboard`, `features/modals`.

### UI-02: Duplicação divergente entre `CameraCard` e `ExpandedCameraModal`
- **Severidade:** Alta. **Categoria:** duplicação/arquitetura. **Esforço:** G. **Tipo:** complexo. **Status:** Backlog.
- **Evidência:** handlers de zona idênticos (`page.tsx:2005-2035` vs `:3802-3832`), estado de frame em cache (`:1990-1992` vs `:3750-3753` + efeito `:3757-3791`), `streamUrl` (`:2232-2237` vs `:3887-3893`), timers (`:3011-3022` vs `:4264-4275`) e loop de detecção divergente: `CameraCard` (`:2805-3009`, recursivo com cleanup) contra modal (`:3899-4006`, `setInterval` em `:4001`, sem `cancelled`/retomada por visibilidade e cleanup `:4002-4005` não impede `run()` em andamento de chamar `onDetections`).
- **Impacto:** correção precisa ser feita duas vezes e o modal já está atrasado.
- **Recomendação:** criar `useLiveCameraPreview`, `useDetectionPump` e `useZoneDraft` compartilhados; card e modal viram layout/toolbar.

### UI-03: Persistência dual em `localStorage` fora do SDK
- **Severidade:** Alta. **Categoria:** arquitetura/estado. **Esforço:** G. **Tipo:** complexo. **Status:** Backlog.
- **Evidência:** `sdk-shim.d.ts:20-25` declara `storage`, mas a UI não usa `sdk.storage` (zero ocorrências no escopo). `VisionPage` inicializa `cameras`/`monitors`/`config` via `JSON.parse` com catch silencioso (`page.tsx:6108-6137`) e há dezenas de `localStorage.setItem` (`poll` `:6493-6668`; handlers `:6926-7879`). Runtime persiste `config`/`monitors` via `bridge.storage` (`runtime.ts:252,283,5148`), criando duas fontes de verdade; widgets acoplam pela chave `momai-vision:camera-names` (`widgetStream.ts:47,87`).
- **Impacto:** estado obsoleto/corrompido some sem log, quota de `localStorage` entra no caminho e page/widget divergem.
- **Recomendação:** hook único `useVisionPersistence` com fonte no backend e migração única das chaves atuais.

### UI-04: `memo` do `CameraCard` derrotado e re-render em cascata
- **Severidade:** Alta. **Categoria:** performance de render. **Esforço:** M. **Tipo:** complexo. **Status:** Backlog.
- **Evidência:** `CameraCard` é `memo` (`page.tsx:1910`), mas o pai passa closures inline novas (`:7962,7964,7966,7967,7968,7991`); `applyDetections` cria novo objeto/array a cada pump (`:6155-6174`) e `poll` faz vários `setState` por ciclo (`:6488-6674`).
- **Impacto:** com N câmeras a main thread reconcilia cards/abas sem mudança, competindo com decode de vídeo.
- **Recomendação:** callbacks estáveis por id, detecções em store com subscription por câmera e `poll` com um único `setState` de config.

### UI-05: Portais inconsistentes com `overlayRoot` e z-index conflitante
- **Severidade:** Média. **Categoria:** SDK/UI. **Esforço:** M. **Tipo:** complexo. **Status:** Backlog.
- **Evidência:** `sdk-shim.d.ts:57-64` exige portal em `sdk.ui.overlayRoot()`; modais obedecem (`page.tsx:4876,4975,5705,6098`; `AddCameraModal.tsx:1665`; `EditCameraModal.tsx:920`), mas `ContextMenu.tsx:110-112` e `CustomSelect.tsx:138,216` portalizam em `document.body`. PTZ na página é inline `absolute` (`page.tsx:8613-8622`) dependendo de heurística (`PtzControlCard.tsx:37-100`) e no widget vira portal com fallback body (`live.tsx:69-84,344-354`). z-index `9999` em três lugares (`ContextMenu.tsx:93`, `PtzControlCard.tsx:500`, toast `page.tsx:8626`) contra `100` no select.
- **Impacto:** clipping, empilhamento imprevisível e comportamento diferente entre page, panel e widget.
- **Recomendação:** componente único `ExtensionPortal` (`overlayRoot ?? body`) e escala de z-index documentada.

### UI-06: Hooks com deps suprimidas, stale closures e timers sem cleanup
- **Severidade:** Média. **Categoria:** hooks. **Esforço:** M. **Tipo:** complexo. **Status:** Backlog.
- **Evidência:** `poll` é `useCallback(..., [])` (`page.tsx:6680`) mas usa `cameras` (`:6543`) e `t` (`:6573`); mesmo padrão em `handleCopyImage` (`:6321`, usa `t` em `:6310-6318`). Quatro `eslint-disable react-hooks/exhaustive-deps` (`:2229,2790,3008`, `AddCameraModal.tsx:617`). Timers de snapshot/toast sem ref/cleanup (`:3013,3018,4266,4271,6311,6320,6325,6687`), com corrida no toast; efeito de pump do modal (`:3899`) referencia `videoRef`/`isWebcam` declarados só em `:4008-4009`; cleanup do PTZ (`PtzControlCard.tsx:479-492`) tem `sendCommand` nas deps, logo identidade nova envia `stop` no meio do uso.
- **Impacto:** locale errado após troca de idioma, timers após unmount, fragilidade a pais com funções inline.
- **Recomendação:** padrão latest-ref nos handlers, `useTimeout`/`useToast` com cleanup e separar cleanup de unmount do efeito de parada do PTZ.

### UI-07: `useI18n` por instância multiplica listeners e dicionários
- **Severidade:** Média. **Categoria:** i18n/performance. **Esforço:** M. **Tipo:** complexo. **Status:** Backlog.
- **Evidência:** `useI18n.ts:10-15` importa estaticamente os 6 JSON (~147KB) e cada instância assina SDK + 2 listeners de `window` (`:66-101`); 22 call sites no escopo; cada card monta três instâncias (`page.tsx:1985,1105,1432`) com 3 subscriptions; `build.mjs:93-130` gera bundles sem chunk comum, duplicando dicionários por entry.
- **Impacto:** dezenas de listeners por tela, re-render de todos os cards ao trocar locale e parse de idiomas nunca exibidos.
- **Recomendação:** `I18nProvider` singleton por entry (mantendo API) e carregamento sob demanda de locale.

### UI-08: Acessibilidade incompleta em modais, menus e clicáveis
- **Severidade:** Média. **Categoria:** acessibilidade. **Esforço:** M. **Tipo:** complexo. **Status:** Backlog.
- **Evidência:** `ExpandedPrintModal` (`page.tsx:4808-4829`) e `ExpandedAlertModal` (`:4907-4947`) sem `role="dialog"`, `aria-modal`, Escape ou `aria-label` no fechar; nenhum modal tem focus trap/foco inicial/retorno; galeria usa `<figure onClick>` (`:8214-8219`), thumb usa `<div onClick>` (`:8077-8082`), widget expande só por double-click em `div`/`canvas` (`live.tsx:276-284`); `ContextMenu.tsx:54-84,153` sem navegação por setas; `CustomSelect.tsx:91-96` sem `aria-haspopup`/`aria-expanded` e fecha em qualquer scroll (`:71-76`).
- **Impacto:** teclado/leitor de tela não alcançam ou operam esses elementos; foco vaza do modal.
- **Recomendação:** primitivas acessíveis de Modal/Menu/Select (focus trap, roving tabindex, retorno de foco) e trocar clicáveis por `<button>`.

### UI-09: PTZ só por ponteiro, rótulos fixos em português e cleanup frágil
- **Severidade:** Média. **Categoria:** acessibilidade/i18n. **Esforço:** M. **Tipo:** simples. **Status:** Thread 6.
- **Evidência:** D-pad usa só `onPointerDown/Up/Cancel` (`PtzControlCard.tsx:565-642`), sem `onClick`/`onKeyDown`; Enter/Espaço não movem câmera; arrasto do card só por ponteiro (`:276-328`); `title`/`aria-label` literais "Cima","Baixo","Esquerda","Direita" (`:572,592,612,632`) apesar de receber `t`; cleanup `:479-492` com `sendCommand` nas deps envia stop extra.
- **Impacto:** PTZ inutilizável por teclado e rótulos em português em outros idiomas.
- **Recomendação:** suporte a teclado/click com step curto, labels via chaves nos 6 locales e cleanup estável.

### UI-10: Vazamentos do português/inglês fora do i18n
- **Severidade:** Média. **Categoria:** i18n. **Esforço:** M. **Tipo:** simples. **Status:** Thread 6 (panel/widgets/PTZ), Backlog (page/AddModal).
- **Evidência:** `panel.tsx:127` usa `ptLabel`, `:138-144` formata data fixa em `pt-BR` ignorando locale da página (`page.tsx:436`); erro de timeout em PT (`:756`, duplicado em `AddCameraModal.tsx:62`); textos de share em PT (`page.tsx:617,658-664`); `alt="Snapshot"` (`panel.tsx:94`) e `alt="Last detection"` (`last-detection.tsx:18`); `useLiveWidget.ts:206,227,236` fixa "Nenhuma câmera ativa."; panel usa `t('common.confirm')` para copiar descrição (`panel.tsx:438`).
- **Impacto:** UI multilíngue mistura idiomas e o label do menu não descreve a ação.
- **Recomendação:** novas chaves nos 6 locales (hoje 6 x 546 chaves em paridade), `Intl.DateTimeFormat(locale)` no panel e reuso de `localizedClassLabel` (`page.tsx:1154`).

### UI-11: Tokens de tema ignorados e CSS inline duplicado
- **Severidade:** Média. **Categoria:** tema/manutenção. **Esforço:** M. **Tipo:** simples. **Status:** Backlog (token do PTZ pode ser ajustado na Thread 6).
- **Evidência:** ~33 classes de paleta crua em `page.tsx` (`:1837,1897,3444,3513,3561,3653,3668,4282,4286,4622,4724`, bloco `ActionEditor` `:5109-5422`) e `bg-emerald-500` em `PtzControlCard.tsx:526`; `<style>` inline repetido: `MODAL_CSS` (`AddCameraModal.tsx:126-~370`) vs `EDIT_MODAL_CSS` (`EditCameraModal.tsx:57-218`), `SECTION_CSS` reinjetado a cada render (`MonitoringSection.tsx:19-62,250`), `VISION_EYE_BLINK_CSS` em cada card (`page.tsx:372-381,3186`).
- **Impacto:** troca de accent/tema não afeta esses pontos e ajustes precisam ser feitos em duplicata.
- **Recomendação:** mapear foco/status para tokens semânticos (`--accent`, `--error`, `--warning`, `--success`), extrair CSS de formulário compartilhado e injetar blink uma vez na raiz.

### UI-12: Formulário de câmera IP duplicado entre Add e Edit
- **Severidade:** Média. **Categoria:** duplicação/componentes. **Esforço:** G. **Tipo:** complexo. **Status:** Backlog.
- **Evidência:** ambos replicam estado/campos (`AddCameraModal.tsx:389-419`; `EditCameraModal.tsx:227` em diante), validação (`AddCameraModal.tsx:120-124` vs `EditCameraModal.tsx:51-55`) e tópicos de ajuda (`AddCameraModal.tsx:918-926`). Add tem ~1.294 linhas de componente e Edit ~704.
- **Impacto:** correção de campo/validação em um modal não chega ao outro.
- **Recomendação:** extrair `useIpCameraForm` + `IpCameraFields` compartilhados.

### UI-13: Bridge do host via `(window as any)` e transporte duplicado
- **Severidade:** Média. **Categoria:** SDK/tipos. **Esforço:** M. **Tipo:** simples. **Status:** Backlog.
- **Evidência:** UI usa membros não declarados via cast: `api.openOverlay` (`panel.tsx:219,231`), `api.writeImageToClipboard`/`invoke` (`page.tsx:551-558`), `isWindowMaximized`/`onWindowStateChanged` (`useWindowMaximized.ts:13-20`); par `getApiBaseUrl`/`getSessionToken` copiado em `page.tsx:853-854,2234-2235,3606-3607,3890-3891` e `panel.tsx:162-163`; `command` existe duas vezes (`page.tsx:746-772`, `AddCameraModal.tsx:52-75`); `fetch` cru ao host (`page.tsx:850-868,6449-6468`) e token na query string (`page.tsx:2236`, `widgetStream.ts:30`); ~33 `any` em `page.tsx`, ~17 em `panel.tsx`.
- **Impacto:** drift de contrato invisível ao compilador e resoluções divergentes de base/token.
- **Recomendação:** interface `HostBridge` tipada e `lib/hostApi.ts` único reutilizando o padrão de `widgetStream.ts:21`.

### UI-14: Widgets com serviços duplicados, código morto e corrida de watchdog
- **Severidade:** Média. **Categoria:** widgets/hooks. **Esforço:** M. **Tipo:** simples. **Status:** Thread 6.
- **Evidência:** `postCommand` duplicado (`widgetStream.ts:6-10`, `visionWidgets.ts:13-17`); `fetchWidgetCameraName`/`fetchWidgetCameraStatus` repetem alias/fuzzy (`widgetStream.ts:41-72,81-128`, `useLiveWidget.ts:151-156` usa `includes` dos dois lados); `captureWidgetFrame` (`visionWidgets.ts:19-33`) sem uso produtivo; watchdog de 4s (`useLiveWidget.ts:342-345`) não é limpo quando `catch` chama `startPolling` antes dos 4s (`:376-380`), disparando segundo loop permanente; fallback de porta 8000 (`widgetStream.ts:24`) diverge do default 8050 (`runtime.ts:107`).
- **Impacto:** requisições duplicadas, nome de câmera errado por match parcial e consumo dobrado de `get_frame`.
- **Recomendação:** serviço único tipado, remover/adotar `captureWidgetFrame`, limpar watchdog em `startPolling`, matching exato normalizado e porta 8050.

### UI-15: `console.*` de diagnóstico e catches vazios
- **Severidade:** Baixa. **Categoria:** observabilidade. **Esforço:** P. **Tipo:** simples. **Status:** Backlog.
- **Evidência:** `console.debug/warn` de clipboard/share (`page.tsx:561,572,586,640,690`), logs `[vision-diag]` a cada 30s (`:2932-2969`), `console.error` de zona (`:6935,6959`); catches vazios em `panel.tsx:169,197,444`, `useLiveWidget.ts:47,93`, `useI18n.ts:75` e escritas de `localStorage` no poll.
- **Impacto:** ruído no console e falhas reais sem rastro.
- **Recomendação:** logger único desligado por padrão (`sdk.dev.log`) e catches com fallback nomeado/telemetria mínima.

### UI-16: Micro duplicações e alias morto
- **Severidade:** Baixa. **Categoria:** dead code. **Esforço:** P. **Tipo:** simples. **Status:** Backlog.
- **Evidência:** `VisionIcon` implementada duas vezes e idêntica (`page.tsx:358-367`, `panel.tsx:146-155`); alias redundante `handleDetections = applyDetections` (`page.tsx:6176`); handlers definidos depois de early returns em `widgets/live.tsx:205-241`.
- **Impacto:** baixo; risco de editar só uma cópia ao trocar ícone.
- **Recomendação:** mover `VisionIcon` para componente compartilhado, remover alias e subir handlers.

### UI-17: i18n sem rede de segurança, chaves mortas e dicionários em todo bundle
- **Severidade:** Baixa. **Categoria:** i18n/manutenção. **Esforço:** M. **Tipo:** simples/complexo. **Status:** Thread 6 (teste de paridade), Backlog (lazy loading/limpeza de chaves).
- **Evidência:** 6 arquivos com 546 chaves cada e paridade atual, mas sem teste de locales ou de `useI18n` (fallback silencioso devolve chave crua em `useI18n.ts:107`); nome/descrição duplicados em `manifest.json:25-110` e `locales/*.json`; ~114 chaves sem referência literal (ex.: `alerts.emptyTitle`/`alerts.emptyDesc` substituídas por `alerts.emptyFeed` em `page.tsx:8052`); 6 JSONs importados estaticamente em `useI18n.ts` (page.js 914KB, panel.js 442KB).
- **Impacto:** drift futuro silencioso, custo de tradução morto e peso extra por entry.
- **Recomendação:** teste de paridade de chaves/placeholders, teste de `normalizeLocale`/fallback, auditoria/remoção de chaves mortas e carregamento somente do locale ativo.

## Testes, CI, build e documentação (QA/DOC)

### QA-01: ZIP de release omite os bundles dos widgets declarados
- **Severidade:** Alta. **Categoria:** build/release. **Esforço:** P. **Tipo:** simples. **Status:** Thread 5.
- **Evidência:** `scripts/release-zip.mjs:134-148` inclui só `manifest.json`, `SKILL.md`, `package.json`, `runtime.js`, `cv/**`, `models/**` e `dist/{page,panel,mjpeg-worker}.js`. `manifest.json` declara widgets em `dist/widget-live.js` (`:134`) e `dist/widget-last-detection.js` (`:162`), gerados por `build.mjs:113-130` (193KB e 142KB), mas ausentes do ZIP.
- **Impacto:** instalação pelo ZIP quebra os widgets da galeria ao vivo e de última detecção.
- **Recomendação:** derivar lista de arquivos do próprio `manifest.json` (ui.page, ui.panel, widgets[].entry, backgroundScript), incluir todos e falhar pós-zip se algum entry declarado faltar.

### QA-02: Ausência de teste de contrato manifest/runtime/docs
- **Severidade:** Alta. **Categoria:** testes/contrato. **Esforço:** M. **Tipo:** complexo. **Status:** Thread 3.
- **Evidência:** `src/widgets.test.ts:4-19` só confere widgets; não há teste comparando tools do manifesto com handlers do runtime, campos de `vision_alert` com payload emitido, nem existência de readmes/ícones/entries; por isso CT-02/CT-08 passam no CI.
- **Impacto:** drift de contrato e tool órfã (`get_ptz_presets`) passam despercebidos.
- **Recomendação:** criar teste de contrato confrontando manifesto, runtime e referências de arquivos.

### QA-03: Testes de integração dependem de build prévio sem pré-condição clara
- **Severidade:** Média. **Categoria:** testes/CI. **Esforço:** P. **Tipo:** simples. **Status:** Thread 5.
- **Evidência:** `package.json:10` define só `vitest run`; `engine.integration.test.ts:2-3,12` exige `dist/cv/engine.cjs` e sem o arquivo o `beforeAll` falha após timeout de 90s (`:55-66`); `runtime.sandbox.test.ts:7-8,190-196` copia `dist/runtime.js`, engine, wasm e modelo de 38MB. CI mascara porque roda build antes (`.github/workflows/ci.yml:32-36`).
- **Impacto:** clone limpo falha de forma lenta e pouco clara e induz a desabilitar suítes.
- **Recomendação:** separar/condicionar suítes de integração com mensagem clara de pré-requisito ou build explícito no script.

### QA-04: Testes de integração superficiais
- **Severidade:** Média. **Categoria:** testes. **Esforço:** M. **Tipo:** simples/complexo. **Status:** Thread 5.
- **Evidência:** `engine.integration.test.ts:82-95` só afirma que `boxes` é array; frame sintético em gradiente (`:14-30`) passa com zero detecções e assert de `ms` é condicional. `runtime.orphan-ip-remap.test.ts` tem 12 linhas e promete testar fallback para única câmera IP, mas só faz `expect(findCamera('')).toBeUndefined()` sem configurar câmera; imports `vi`/`beforeEach` mortos.
- **Impacto:** falsa confiança em engine YOLO e remap de câmera órfã.
- **Recomendação:** usar fixture real ou asserção significativa no engine e implementar de fato o cenário de fallback no orphan-ip-remap (ou remover/renomear).

### QA-05: Arquivos gigantes sem cobertura medida nem thresholds
- **Severidade:** Média. **Categoria:** testes. **Esforço:** G. **Tipo:** complexo. **Status:** Backlog.
- **Evidência:** 58 arquivos de teste, 8.985 linhas, 411 `it`, 1.250 `expect`; `page.tsx` (8.636 linhas) e `runtime.ts` (5.724 linhas) sem teste direto único; `vitest.config.ts:10-15` sem `coverage`/thresholds e `package.json` sem dependência/script; sem teste direto: `monitoring-format.ts` (305), `mjpeg-worker.ts` (258), `worker.ts` (254), `ContextMenu.tsx` (273), `CustomSelect.tsx` (221), `vision/labels.ts` (152), `vision/parser-worker.ts` (143), `vision/camera-helpers.ts` (129), `hooks/useI18n.ts` (121).
- **Impacto:** CI verde não distingue área bem testada de monólito pouco coberto.
- **Recomendação:** adicionar `@vitest/coverage-v8`, publicar coverage no CI com thresholds progressivos por módulo puro e testes de caracterização antes de decompor monólitos.

### QA-06: Testes frágeis (sleeps reais, classes CSS, mocks permissivos)
- **Severidade:** Média. **Categoria:** testes. **Esforço:** M. **Tipo:** complexo. **Status:** Backlog.
- **Evidência:** sleeps reais em `page.expanded-redesign.test.tsx:217`, `runtime.sandbox.test.ts:178-185,657,781`, `widgets/useLiveWidget.test.tsx:84,184,221`; 32 asserts de `className` de estilo (ex.: `AddCameraModal.test.tsx:53-60,133-153`, `page.expanded-layout.test.tsx:115-134`); mock SDK singleton com defaults sempre sucesso (`sdk-test.ts:10-13,65-66`), mascarando renomeação de tool; 100 `vi.fn(` e 61 `any`/`as any` nos testes.
- **Impacto:** flakiness sob carga e falsos verdes quando contrato de tool muda.
- **Recomendação:** trocar sleeps por `waitFor`/fake timers, reduzir asserts de classe a tokens críticos e tornar o fake de backend estrito para tool desconhecida.

### QA-07: CI sem lint, coverage, smoke de release, validação de manifest ou timeout
- **Severidade:** Média. **Categoria:** CI. **Esforço:** M. **Tipo:** complexo. **Status:** Thread 5 (timeout/release smoke), Backlog (lint/coverage/validação).
- **Evidência:** `.github/workflows/ci.yml:1-36` tem um job ubuntu/node22/pnpm9 só com typecheck, build e test; sem lint (não há ESLint nem script; 4 `eslint-disable` órfãos em `page.tsx:2229,2790,3008`, `AddCameraModal.tsx:617`), sem coverage, sem upload de artefato, sem `release:zip`/validação de manifesto, sem `timeout-minutes`/`concurrency`.
- **Impacto:** regras de hooks não aplicadas e artefato de release nunca exercitado no CI; falhas de QA-01/QA-02 passam.
- **Recomendação:** adicionar timeout/concurrency, step de smoke do release e validação de manifest; depois avaliar ESLint/coverage.

### QA-08: Matriz de dependências e Node inconsistente, acoplamento manual do ORT
- **Severidade:** Média. **Categoria:** dependências. **Esforço:** M. **Tipo:** complexo. **Status:** Thread 5 (engines/.nvmrc alinhamento simples), Backlog (migração de deps/check de wasm).
- **Evidência:** `package.json:15-29` mistura `vitest ^2.1.1` (lock 2.1.9), `esbuild ^0.24.0` (lock 0.24.2), `typescript ^5.5.4` (lock 5.9.3), `@types/node ^26.1.2`, `jsdom ^30.0.1` (exige node `^22.13.0 || >=24`) e `onnxruntime-web` fixo 1.27.0; build mira `node20` (`build.mjs:74,86`), CI usa node 22 (`.github/workflows/ci.yml:23`); sem `engines`, `packageManager`, `.nvmrc`; runtime deps (`jpeg-js`, `onnxruntime-web`) em `devDependencies`; `@testing-library/dom` direto sem import; wasm em `assets/cv` sem checagem de versão contra o pacote.
- **Impacto:** contribuidor em node 20 pode não rodar suíte, bump do ORT sem atualizar wasm quebra engine silenciosamente e não há versão esperada documentada.
- **Recomendação:** unificar node LTS/`engines`/`packageManager`/`.nvmrc`, atualizar/registrar versões, mover deps embarcadas ou documentar e checar hash/versão do wasm.

### QA-09: Binários grandes versionados sem LFS nem checksum
- **Severidade:** Baixa. **Categoria:** build/release. **Esforço:** M. **Tipo:** complexo. **Status:** Backlog.
- **Evidência:** `git ls-files` tem 142 arquivos e 52,85MB, dominados por `assets/models/yolo11s.onnx` (38.051.719 bytes) e `assets/cv/ort-wasm-simd-threaded.wasm` (13.479.798 bytes); `app.png` 2MB; sem `.gitattributes`/LFS/checksum; `.gitignore` cobre `dist/`, `runtime.js`, `snapshots/`, mas workspace local tem 284 arquivos em `snapshots/` (44,6MB) e 30 JPGs em `dist/snapshots/` (7,8MB).
- **Impacto:** clones/histórico pesados e troca de binário em `assets/` entra no release sem detecção.
- **Recomendação:** manter binários com manifesto SHA-256 conferido no build/release ou mover para LFS/download com checksum; documentar origem do modelo e limpar snapshots locais.

### QA-10: Benchmark não executável e release-zip com checagens tardias/não reprodutíveis
- **Severidade:** Baixa. **Categoria:** build/release. **Esforço:** P. **Tipo:** simples. **Status:** Thread 5.
- **Evidência:** `scripts/perf/bench-embed-image.mts:7-11` instrui rodar via monorepo com `tsx`, mas `package.json` não tem `tsx` nem script; sem integração CI. `scripts/release-zip.mjs:129` usa versão de env/`package.json` sem conferir `manifest.json`; checagem do id ocorre depois de escrever ZIP e `.sha256` (`:150-162`); timestamps DOS usam hora atual (`:38-49`), então releases do mesmo código geram hashes diferentes; `collectFiles` usa `require` definido só na linha 119 (`:104-119`).
- **Impacto:** benchmark apodrece; release com versão divergente só é detectado manualmente; builds não reprodutíveis dificultam auditoria.
- **Recomendação:** remover/mover bench ou adicionar `tsx`+script; validar id/versão antes de escrever; usar timestamps fixos (`SOURCE_DATE_EPOCH` ou versão) e mover `require` para o topo.

### DOC-01: READMEs prometem alerta de "portão aberto" não suportado
- **Severidade:** Baixa. **Categoria:** documentação. **Esforço:** P. **Tipo:** simples. **Status:** Thread 5.
- **Evidência:** os 6 READMEs usam na linha 9 exemplos como "warning you if the gate stays open" (`README.md:9`) e "avisar se o portão ficou aberto" (`README.pt-BR.md:9`); `SKILL.md:108` diz que "porta aberta" não é classe COCO e que para isso se usa presença/ausência de pessoa ou movimento.
- **Impacto:** usuário espera detecção de estado que o produto não entrega por objeto.
- **Recomendação:** trocar o exemplo nos 6 READMEs por alerta de pessoa/movimento na entrada ou qualificar a aproximação.

### DOC-02: Permissões, retenção e dependência de FFmpeg mal documentadas
- **Severidade:** Média. **Categoria:** documentação/permissões. **Esforço:** P. **Tipo:** simples. **Status:** Thread 5.
- **Evidência:** `manifest.json`/READMEs declaram só `camera`/`network` (`manifest.json:120-123`, `README.md:34-35`), mas runtime spawna `ffmpeg` do PATH (`runtime.ts:1220`), spawna engine (`:1608`), executa PowerShell (`:957,4659`) e grava snapshots em disco (`:1999`); erro de spawn pressupõe ffmpeg instalado (`runtime.ts:1344`), mas `ffmpeg` não aparece em README/SKILL/ZIP/checagem de build. `SKILL.md:126` cita 100MB inexistente; READMEs não descrevem retenção real (7d configurável/200 snapshots, alertas 90d/200).
- **Impacto:** máquina sem ffmpeg falha com erro opaco e revisão de loja não enxerga superfície real (processo, shell, filesystem).
- **Recomendação:** documentar permissões reais após Thread 3, pré-requisito do ffmpeg com erro visível na UI de câmera IP e política de retenção real nos 6 READMEs/SKILL.

### DOC-03: Limites de cooldown divergentes entre UI, runtime, automação e docs
- **Severidade:** Média. **Categoria:** documentação/runtime. **Esforço:** M. **Tipo:** simples. **Status:** Thread 5 (docs alinhadas), Backlog (código RT-21).
- **Evidência:** UI `min=1,max=86400`, padrão 60 (`page.tsx:6032-6033,5446,5503`); manual runtime 10-3600, padrão 300 (`runtime.ts:3854-3877,4069`); automação 5-3600 (`triggers.ts:213`, teste `triggers.test.ts:198`); outro caminho `Math.max(1,...)` sem teto (`runtime.ts:3972`). `SKILL.md:74` (padrão 300, desde 10s), `AUTOMATION.md:70` (auto mínimo 5s, manual 10-3600s) e `manifest.json:527` (10-3600) descrevem cada um como único.
- **Impacto:** valor digitado é cortado silenciosamente para limites diferentes conforme o fluxo.
- **Recomendação:** centralizar constantes por tipo de monitor (código) e alinhar SKILL/AUTOMATION/manifest/UI à mesma regra.

## Observações finais

- Pontos positivos verificados: 6 locales/READMEs completos e em paridade de chaves (546), ícones locais sem URL remota, migração de credenciais remove segredos de URLs legadas (`runtime.ts:309-379`), redação de URL em logs de conexão, `spawn` de ffmpeg/engine sem shell, ONVIF sem parser XML (sem XXE) com `escapeXml`, limites de leitura de assets no worker (`worker.ts:147-176`), backoffs RTSP/auth, alertas persistidos sem `imageDataUri` (`runtime.ts:2878-2881`), `prune` de snapshots com clamps, sem `dangerouslySetInnerHTML`/`innerHTML`/`eval` no código de produto, e diff de `page.tsx` (pointer-events/testids) consistente.
- Alterações locais não commitadas analisadas: `manifest.json` (direção correta ao declarar tools de UI, mas com schemas vazios e permissões amplas demais, ver SEC-01/CT-02); `src/page.tsx` (+6 linhas de `pointer-events-auto`/data-testid nos modais expandidos, correto); `src/page.alerts.test.tsx`/`src/page.gallery.test.tsx` (testes novos correspondentes, corretos).

## Resultado da remediação (merge em 2026-12-16)

Branch de integração: `feat/redesign-monitor-and-add-camera`. Foram criadas 6 threads em worktrees separados, com 4 usando DeepSeek V4.1 Flash 1214 high e 2 usando Muse Ember 1.1 max; os subagentes permaneceram no padrão Ember 1.1 max.

| Thread | Modelo | Branch | Commit | Principais IDs |
| --- | --- | --- | --- | --- |
| 1 Runtime core | DeepSeek V4.1 Flash 1214 high | `tech-debt/runtime-core` | `b80aae4` | RT-01, RT-02, RT-03, RT-05, RT-06, RT-07, RT-12, RT-20, SEC-05, SEC-08, SEC-10 (parcial), CT-03 (código) |
| 2 Rede/ONVIF | DeepSeek V4.1 Flash 1214 high | `tech-debt/network-onvif` | `0cadc48` | SEC-02, SEC-03, SEC-04, SEC-09 (ONVIF/runtime), SEC-11, SEC-13, SEC-15, SEC-16, RT-10, RT-11, RT-18 |
| 3 Manifesto | DeepSeek V4.1 Flash 1214 high | `tech-debt/manifest-contract` | `f573e70` | SEC-01, CT-02, CT-03 (manifesto), CT-04, CT-08, CT-10 (manifesto), QA-02 |
| 4 Credenciais | DeepSeek V4.1 Flash 1214 high | `tech-debt/credentials-storage` | `30b26cd` | SEC-06 (cache/aviso), SEC-07, SEC-17 |
| 5 Release/CI/docs | Muse Ember 1.1 max | `tech-debt/release-docs-ci` | `fa8fc8c` | QA-01, QA-03, QA-04, QA-07 (parcial), QA-08 (parcial), QA-10, DOC-01, DOC-02, DOC-03 (docs) |
| 6 UI/i18n/widgets | Muse Ember 1.1 max | `tech-debt/ui-i18n-widgets` | `83c8c32` | UI-09, UI-10 (parcial), UI-14, UI-17 (parcial), SEC-09 (widget), UI-11 (parcial) |

Merge: todos os branches foram integrados na branch atual; o único conflito foi em `src/runtime.ts` (Thread 1 x Thread 2) e foi resolvido combinando `fetchCameraUrlSafe` com `AbortController`/timeout por candidato e por poll. O WIP local de `manifest.json` foi superseded pelo manifesto da Thread 3 (todas as 25 tools originais foram preservadas e `get_ptz_presets` foi adicionada). As alterações locais de `src/page.tsx`, `src/page.alerts.test.tsx` e `src/page.gallery.test.tsx` foram preservadas sem alteração. Foi adicionado o commit `272ad71` apenas para alinhar `src/runtime.sandbox.test.ts` ao novo contrato de credenciais.

Validação final observada:
- `pnpm typecheck`: passou.
- `pnpm build`: passou.
- `pnpm test`: 62 arquivos, 499 testes passando (baseline: 58 arquivos, 411 testes).
- `pnpm release:zip`: ZIP de 14 entradas (51,7 MB) contendo `dist/page.js`, `dist/panel.js`, `dist/widget-live.js`, `dist/widget-last-detection.js`, `dist/mjpeg-worker.js` e `dist/runtime.js`.
- Observação: `dist/` e `release/` são ignorados pelo git e foram atualizados localmente apenas para validação.

Impacto geral: endurecimento de segurança (SSRF/ONVIF/redirect, credenciais fora do localStorage e sem prefill de senha, permissões `ask` em tools físicas/destrutivas, schemas completos), confiabilidade de runtime (supervisão de engine e FFmpeg, MotionGate RGBA, frame fresco, abort real em timeout, loops únicos no mjpeg-worker, retenção de alertas em 90 dias), correção de contrato (manifesto/runtime/eventos/action, teste de contrato, locales em paridade), release corrigido (widgets inclusos no ZIP, timestamps reproduzíveis, smoke no CI) e UI mais acessível/i18n (PTZ por teclado, panel/widgets localizados, watchdog único). Os itens marcados como Backlog no arquivo permanecem como dívida conhecida para próximas rodadas.
