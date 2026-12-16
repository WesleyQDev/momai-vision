# MomAI Vision

MomAI Vision connects your webcam and security cameras to the assistant. It sees what is happening, describes the scene, and alerts you when it finds motion or a person.

## What you can do

- Ask for a description of what the camera sees.
- Get alerts when someone appears in the monitored area.
- Set up automatic monitoring, such as alerting you when someone appears or moves at the entrance.
- Watch the cameras live and review captured photos.
- Pause and resume monitoring whenever you want.

## Examples

- "What are you seeing right now?"
- "Take a photo from the garage camera."
- "Tell me when someone arrives at the entrance."
- "Let me know if there is motion at the back door."
- "Pause garage monitoring."

## How to use

1. Open MomAI and click the Cameras icon.
2. Choose the webcam or enter the security camera address.
3. Turn on the cameras you want to follow.
4. Ask for photos, descriptions, or monitoring in chat.

## Privacy

Image processing happens on your computer. Photos are saved locally, and descriptions use MomAI's local vision model. Images are not sent to MomAI servers. Photos are kept for 7 days by default (you can set 1–90 days), up to 200; alerts are kept for 90 days, up to 200. Older items are deleted automatically. When moving a PTZ camera in steps, a reduced frame may be attached to the active vision model so the assistant can see the result; it is not saved to the gallery or shown in the chat.

## Permissions

- **Camera:** to access the webcam.
- **Network:** to access IP cameras on your local network.
- **Process and shell:** to run local tools on this computer (such as FFmpeg) that read the camera streams.
- **File system (read and write):** to save photos and alerts locally and read them back later.

Note: IP cameras that use RTSP need FFmpeg installed on this computer. Without it, those cameras cannot connect (webcam and MJPEG cameras are unaffected).
