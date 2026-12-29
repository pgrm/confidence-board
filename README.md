# Confidence Board

## Summary

Offline-first, zero-server companion PWA for science & confidence tabletop games (e.g., *Elements of Truth*). Replaces player mats, numbered confidence tokens (1–10), and mini whiteboards so you only pack the physical question cards.

## How It Works

| Transport | Setup | Best For |
| :--- | :--- | :--- |
| **Local Wi-Fi WebRTC** | 1-time 2-step QR SDP handshake (`W1:`) | Airbnb Wi-Fi or phone hotspot (instant sync, zero server) |
| **QR-RPC Backup** | Zero pairing — scan salted `E1:` QR codes | Airplanes, trains, or isolated hotel Wi-Fi (works 100% offline) |
| **Pass-and-Play Seats** | Shared seats on Player phone (locked at Round 1) or Host phone (editable anytime) | Friends with dead batteries or uncached browsers |

- **Zero card content stored:** Question Reader reads physical cards aloud and also plays.
- **Anti-peek privacy:** Host board masks choices until Reveal; QR codes use salted XOR+base64url (`E1:`) so identical bets look distinct and normal phone cameras cannot read picks.
- **Friendship Override:** Auto-scores `True/False`, `More or Less`, `Multiple Choice A–D`, and 2-phase `Number Line` rounds, with a clearly badged manual override toggle (*"Keeping a friendship might be more important than sticking to the rules"*).
- **Extensible signaling:** Offline `QrSignalingProvider` implements `SignalingProvider` so a lightweight server relay can plug in later without touching the game engine.

## Commands

```bash
npm install
npm run dev      # local dev server
npm test         # vitest unit tests (engine, parser, scoring, QR codec)
npm run build    # type-check + static PWA bundle in dist/
npm run preview  # preview built PWA
```

## Offline Caching & Deployment

Push to `main` to build and deploy `dist/` via `.github/workflows/deploy.yml` (GitHub Pages HTTPS). Open the URL once on each phone before your trip so the Service Worker precaches the app and offline `jsQR` scanner.
