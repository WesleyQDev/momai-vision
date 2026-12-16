# MomAI Vision

MomAI Vision connecte votre webcam et vos caméras de sécurité à l'assistant. Il voit ce qui se passe, décrit la scène et vous alerte lorsqu'il détecte un mouvement ou une personne.

## Ce que vous pouvez faire

- Demander une description de ce que voit la caméra.
- Recevoir une alerte quand quelqu'un apparaît dans la zone surveillée.
- Configurer une surveillance automatique, par exemple pour être alerté quand quelqu'un apparaît ou bouge à l'entrée.
- Suivre les caméras en direct et consulter les photos capturées.
- Mettre la surveillance en pause et la reprendre quand vous voulez.

## Exemples

- « Que vois-tu en ce moment ? »
- « Prends une photo avec la caméra du garage. »
- « Préviens-moi quand quelqu'un arrive à l'entrée. »
- « Préviens-moi s'il y a du mouvement à la porte de derrière. »
- « Mets la surveillance du garage en pause. »

## Utilisation

1. Ouvrez MomAI et cliquez sur l'icône Caméras.
2. Choisissez la webcam ou saisissez l'adresse de la caméra de sécurité.
3. Activez les caméras que vous voulez suivre.
4. Demandez des photos, des descriptions ou une surveillance dans le chat.

## Confidentialité

Le traitement des images se fait sur votre ordinateur. Les photos sont enregistrées localement et la description utilise le modèle de vision local de MomAI. Les images ne sont pas envoyées aux serveurs de MomAI. Les photos sont conservées 7 jours par défaut (vous pouvez définir de 1 à 90 jours), jusqu'à 200 ; les alertes sont conservées 90 jours, jusqu'à 200. Les éléments plus anciens sont supprimés automatiquement. Lors d'un déplacement pas à pas d'une caméra PTZ, une image réduite peut être jointe au modèle de vision actif pour que l'assistant voie le résultat ; elle n'est ni enregistrée dans la galerie ni affichée dans le chat.

## Autorisations

- **Caméra :** pour accéder à la webcam.
- **Réseau :** pour accéder aux caméras IP sur votre réseau local.
- **Processus et shell :** pour exécuter des outils locaux sur cet ordinateur (comme FFmpeg) qui lisent les flux des caméras.
- **Système de fichiers (lecture et écriture) :** pour enregistrer localement les photos et les alertes et les relire ensuite.

Remarque : les caméras IP qui utilisent RTSP nécessitent FFmpeg installé sur cet ordinateur. Sans lui, ces caméras ne peuvent pas se connecter (les webcams et les caméras MJPEG ne sont pas concernées).
