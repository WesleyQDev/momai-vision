# MomAI Vision

MomAI Vision conecta la webcam y las cámaras de seguridad al asistente. Ve lo que está pasando, describe la escena y te avisa cuando encuentra movimiento o una persona.

## Qué puedes hacer

- Pedir una descripción de lo que ve la cámara.
- Recibir avisos cuando alguien aparece en el área vigilada.
- Crear monitoreos automáticos, como avisarte cuando alguien aparezca o se mueva en la entrada.
- Ver las cámaras en vivo y revisar las fotos capturadas.
- Pausar y reanudar el monitoreo cuando quieras.

## Ejemplos

- "¿Qué estás viendo ahora?"
- "Haz una foto con la cámara del garaje."
- "Avísame cuando alguien llegue a la entrada."
- "Avísame si hay movimiento en la puerta trasera."
- "Pausa el monitoreo del garaje."

## Cómo usar

1. Abre MomAI y haz clic en el icono de Cámaras.
2. Elige la webcam o escribe la dirección de la cámara de seguridad.
3. Activa las cámaras que quieres seguir.
4. Pide fotos, descripciones o monitoreo en el chat.

## Privacidad

El procesamiento de las imágenes ocurre en tu computador. Las fotos se guardan localmente y la descripción usa el modelo de visión local de MomAI. Las imágenes no se envían a servidores de MomAI. Las fotos se conservan 7 días por defecto (puedes configurar de 1 a 90 días), hasta 200; las alertas se conservan 90 días, hasta 200. Los elementos más antiguos se eliminan automáticamente. Al mover una cámara PTZ por pasos, se puede adjuntar un fotograma reducido al modelo de visión activo para que el asistente vea el resultado; no se guarda en la galería ni se muestra en el chat.

## Permisos

- **Cámara:** para acceder a la webcam.
- **Red:** para acceder a las cámaras IP en tu red local.
- **Proceso y shell:** para ejecutar herramientas locales en este computador (como FFmpeg) que leen los streams de las cámaras.
- **Sistema de archivos (lectura y escritura):** para guardar fotos y alertas localmente y leerlas después.

Nota: las cámaras IP que usan RTSP necesitan FFmpeg instalado en este computador. Sin él, esas cámaras no se conectan (las webcams y las cámaras MJPEG no se ven afectadas).
