---
'@bugsee/browser': minor
'@bugsee/protocol': minor
---

New opt-in `captureWebRtc: true` launch option (browser and Electron renderer; off by default): connection and ICE state breadcrumbs, `icecandidateerror` breadcrumbs (error code, text and the ICE server without any IP address), and the `webrtc_rtt_ms`, `webrtc_packet_loss_pct`, `webrtc_jitter_ms` and `webrtc_outgoing_bitrate_bps` traces from `getStats()`. ICE candidates, addresses and SDP are never read.
