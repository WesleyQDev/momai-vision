# MomAI Vision

MomAI Vision collega la webcam e le telecamere di sicurezza all'assistente. Vede cosa sta succedendo, descrive la scena e ti avvisa quando trova movimento o una persona.

## Cosa puoi fare

- Chiedere una descrizione di ciò che vede la telecamera.
- Ricevere avvisi quando qualcuno compare nell'area monitorata.
- Creare monitoraggi automatici, come avvisarti quando qualcuno compare o si muove all'ingresso.
- Guardare le telecamere in diretta e rivedere le foto catturate.
- Mettere in pausa e riprendere il monitoraggio quando vuoi.

## Esempi

- "Cosa stai vedendo adesso?"
- "Scatta una foto con la telecamera del garage."
- "Avvisami quando qualcuno arriva all'ingresso."
- "Avvisami se c'è movimento alla porta sul retro."
- "Metti in pausa il monitoraggio del garage."

## Come usare

1. Apri MomAI e fai clic sull'icona Telecamere.
2. Scegli la webcam o inserisci l'indirizzo della telecamera di sicurezza.
3. Attiva le telecamere che vuoi seguire.
4. Chiedi foto, descrizioni o monitoraggio nella chat.

## Privacy

L'elaborazione delle immagini avviene sul tuo computer. Le foto vengono salvate localmente e la descrizione usa il modello di visione locale di MomAI. Le immagini non vengono inviate ai server di MomAI. Le foto vengono conservate per 7 giorni per impostazione predefinita (puoi impostare da 1 a 90 giorni), fino a 200; gli avvisi vengono conservati per 90 giorni, fino a 200. Gli elementi più vecchi vengono eliminati automaticamente. Quando si sposta una telecamera PTZ a passi, un fotogramma ridotto può essere allegato al modello di visione attivo per far vedere il risultato all'assistente; non viene salvato nella galleria né mostrato in chat.

## Permessi

- **Telecamera:** per accedere alla webcam.
- **Rete:** per accedere alle telecamere IP sulla rete locale.
- **Processo e shell:** per eseguire strumenti locali su questo computer (come FFmpeg) che leggono i flussi delle telecamere.
- **File system (lettura e scrittura):** per salvare foto e avvisi in locale e rileggerli in seguito.

Nota: le telecamere IP che usano RTSP richiedono FFmpeg installato su questo computer. Senza, quelle telecamere non possono connettersi (webcam e telecamere MJPEG non sono interessate).
