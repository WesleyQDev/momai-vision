# MomAI Vision

MomAI Vision verbindet Ihre Webcam und Ihre Überwachungskameras mit dem Assistenten. Er sieht, was passiert, beschreibt die Szene und meldet Bewegung oder eine Person.

## Was Sie damit machen können

- Eine Beschreibung anfordern, was die Kamera gerade sieht.
- Einen Hinweis erhalten, wenn jemand im überwachten Bereich erscheint.
- Automatische Überwachung einrichten, zum Beispiel um benachrichtigt zu werden, wenn jemand am Eingang erscheint oder sich bewegt.
- Die Kameras live verfolgen und aufgenommene Fotos ansehen.
- Die Überwachung jederzeit pausieren und fortsetzen.

## Beispiele

- "Was siehst du gerade?"
- "Mach ein Foto mit der Garagenkamera."
- "Sag mir Bescheid, wenn jemand am Eingang ankommt."
- "Melde dich, wenn sich an der Hintertür etwas bewegt."
- "Pausiere die Überwachung der Garage."

## Verwendung

1. Öffnen Sie MomAI und klicken Sie auf das Kamerasymbol.
2. Wählen Sie die Webcam oder tragen Sie die Adresse der Überwachungskamera ein.
3. Aktivieren Sie die Kameras, die Sie verfolgen möchten.
4. Fragen Sie im Chat nach Fotos, Beschreibungen oder Überwachung.

## Datenschutz

Die Bildverarbeitung findet auf Ihrem Computer statt. Fotos werden lokal gespeichert, und die Beschreibung nutzt das lokale Bildmodell von MomAI. Bilder werden nicht an MomAI-Server gesendet. Fotos werden standardmäßig 7 Tage aufbewahrt (einstellbar auf 1–90 Tage), bis zu 200; Hinweise werden 90 Tage aufbewahrt, bis zu 200. Ältere Einträge werden automatisch gelöscht. Beim schrittweisen Bewegen einer PTZ-Kamera kann ein verkleinertes Bild an das aktive Bildmodell angehängt werden, damit der Assistent das Ergebnis sieht; es wird nicht in der Galerie gespeichert und nicht im Chat angezeigt.

## Berechtigungen

- **Kamera:** für den Zugriff auf die Webcam.
- **Netzwerk:** für den Zugriff auf IP-Kameras in Ihrem lokalen Netzwerk.
- **Prozess und Shell:** um lokale Tools auf diesem Computer auszuführen (wie FFmpeg), die die Kamerastreams lesen.
- **Dateisystem (Lesen und Schreiben):** um Fotos und Hinweise lokal zu speichern und später zu lesen.

Hinweis: IP-Kameras, die RTSP verwenden, benötigen FFmpeg auf diesem Computer. Ohne FFmpeg können diese Kameras keine Verbindung aufbauen (Webcams und MJPEG-Kameras sind nicht betroffen).
