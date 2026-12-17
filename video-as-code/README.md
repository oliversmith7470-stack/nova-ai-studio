# NOVA MOTION Video-as-Code

Free/open render adapters integrated into NOVA MOTION staging (2026-12-17).

- HyperFrames (Apache-2.0): HTML motion graphics to deterministic MP4
- Manim Community (MIT): math/science explainer animation
- MoviePy (MIT): clip compositing/editing glue on FFmpeg
- FFmpeg: assembly/captions/final MP4 (invoke system binary, do not bundle)
- Remotion: source-available, free for individuals/teams of 3 or fewer/nonprofits; company licence above that (template licence-gated)
- GitHub Actions: manual workflow_dispatch render, contents:read, MP4 artifact

Honest limit: video-as-code is motion graphics/explainer/assembly. It does not generate photoreal humans; that needs a capable generative model or filmed/3D assets. Paid generation OFF ($0).

Local proof: `python3 scripts/video-as-code-render.py --out rendered-video.mp4`
Live staging: https://nova-v2-staging.oliversmith7470.workers.dev (Video-as-Code section)
